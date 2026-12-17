import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, TALENT_EVIDENCE_LATE_COLUMN_MIGRATIONS, resolveAtsDocumentsMigrations } from '@aramo/common';
import { Client } from 'pg';
import { PrismaService } from '@aramo/submittal-eligibility';
import { CommunicationsRepository, CommunicationsPrismaService } from '@aramo/communications';
import { EngagementPolicyService } from '@aramo/engagement';
import {
  DocumentsRepository,
  DocumentIdempotencyService,
  PrismaService as DocumentsPrismaService,
  RIGHT_TO_REPRESENT_DOCUMENT_TYPE,
} from '@aramo/ats-documents';
// CSP PR-3 — the REAL client-submittal-policy service over the same policy_store DB.
import { ClientSubmittalPolicyService, checksumDefinition } from '@aramo/client-submittal-policy';

// COMM-C3 — the engagement gate is composed into the orchestrator; imported here
// to construct the real gate against the same test DB (dormant unless a policy is
// published for the tenant — the amendment default).
import { EngagementPolicyGatewayAdapter } from '../engagement/engagement-policy-gateway.adapter.js';
import { VoiceEvidenceReaderAdapter } from '../engagement/voice-evidence.adapter.js';
import { EngagementGateService } from '../engagement/engagement-gate.service.js';
// DOC-5 (R-5-7, PL-1) — the document-readiness gate is composed into the
// orchestrator. Constructed here against the SAME test DB (documents schema
// applied below) + the REAL client-submittal-policy service. CONDITIONAL on the
// effective policy: with NO rtr_present REQUIRED declared for a requisition it
// returns satisfied (ungated), so these proofs — the CSP cases govern
// work_authorization_present, never RTR — stay ungated on the RTR axis. This is
// the load-bearing proof that existing submits remain ungated with the REAL gate wired.
import { ClientSubmittalPolicyGatewayAdapter } from '../client-submittal-policy/client-submittal-policy-gateway.adapter.js';
import { RIGHT_TO_REPRESENT_TYPE_ID } from '../rtr/rtr-constants.js';

import { ensureRtrResolved, makeDocumentReadinessGate, nullCompanyIdResolver, publishRtrRequired } from './helpers/rtr-readiness-harness.js';
// CSP PR-3 — the REAL client-submittal-policy service over the same policy_store
// DB. Ungoverned tenants (no published client-submittal-policy) resolve null, so
// the decision step is a no-op and the pre-CSP proofs stay unchanged.

// Lane L8-B1 (v1.2) — the load-bearing atomicity + authority proofs for the
// "Submit Talent to Client" orchestrator (real Postgres 17, 7 schemas). These
// are the six non-negotiable Gate-5 proofs:
//   P1  happy path — submitted_to_client AUTHORITATIVE + Pipeline UNTOUCHED (mirror retired)
//   P2  concurrent submittal_limit=1 → exactly ONE commit / ONE consumption / ONE typed refusal
//   P3  forced failure AFTER submitted_to_client, mid-command →
//       ZERO durable rows across ALL participating schemas (strong atomicity)
//   P4  invalid link (null / identity-mismatch) → SUBMITTAL_PIPELINE_LINK_INVALID, no writes
//   P6  idempotent repeat → refused, slot consumed exactly once
// (P5 — the illegal-transition refusal + no-regression on the bare Pipeline — lives
//  lib-local in libs/pipeline where PipelineRepository + its client are natural.)
//
// The forced-failure (P3) is injected by wrapping @aramo/activity's
// insertActivityInTx: it throws ONLY when the runtime flag is set, so P1/P2 use
// the real helper. The wrap runs INSIDE the orchestrator's one transaction, AFTER
// the authoritative submitted_to_client write and the pipeline UPDATE — exactly the
// window the atomic guarantee must cover.

const failFlag = { fail: false };
// Lane 2 / L2-E — the Pipeline mirror (which used insertActivityInTx) is retired, so
// the atomicity injection re-points to `recordAtsUsage` (COMMERCE-OWNER-1 S5: the usage
// outbox write, formerly recordUsage into metering — the write that still
// runs mid-command, AFTER the authoritative submitted_to_client state + event write and
// BEFORE the policy-provenance write). A failure here must still roll back EVERYTHING.
vi.mock('@aramo/usage-outbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aramo/usage-outbox')>();
  return {
    ...actual,
    recordAtsUsage: (...args: Parameters<typeof actual.recordAtsUsage>) => {
      if (failFlag.fail) {
        throw new Error('INJECTED failure after authoritative write, mid-command');
      }
      return actual.recordAtsUsage(...args);
    },
  };
});

// Imported AFTER the mock declaration so the orchestrator binds the wrapped helper.
const { SubmitTalentToClientService } = await import('../submit-talent/submit-talent.service.js');

const ROOT = resolve(__dirname, '../../../..');
const mig = (p: string): string => resolve(ROOT, p);
const MIGRATIONS = [
  // COMMERCE-OWNER-1 S5 — the ATS usage outbox (formerly metering."UsageEvent").
  'libs/usage-outbox/prisma/migrations/20261216200000_ats_usage_outbox/migration.sql',
  'libs/requisition/prisma/migrations/20260602100000_init_requisition_model/migration.sql',
  // CSP PR-3 — the submit command now reads Requisition.bill_rate_amount (bill_rate_present fact).
  'libs/requisition/prisma/migrations/20260605123400_add_compensation_fields_to_requisition/migration.sql',
  // L1-C — the D6 submit gate reads requisition.status against the CANONICAL
  // RecruitingStatus enum ('open' / 'draft' / 'submittals_closed' / …). The init
  // migration above ships the superseded RequisitionStatus enum (active/full/…),
  // so the T1-d supersession migration is applied here to give the fixtures the
  // real lifecycle values. It is authored to run atop the requisition init alone
  // (its RequisitionLifecycleEvent alters are IF EXISTS) — see its header.
  'libs/requisition/prisma/migrations/20260803120000_recruiting_status_supersession/migration.sql',
  'libs/requisition/prisma/migrations/20260907120000_add_requisition_postal_code/migration.sql',
  'libs/activity/prisma/migrations/20260602140000_init_activity_model/migration.sql',
  'libs/activity/prisma/migrations/20260921160000_rn1_activity_note_extension/migration.sql',
  'libs/pipeline/prisma/migrations/20260602150000_init_pipeline_model/migration.sql',
  'libs/pipeline/prisma/migrations/20260807100000_e6_pipeline_live_episode_unique/migration.sql',
  'libs/pipeline/prisma/migrations/20260827120000_l2a_pipeline_version_column/migration.sql',
  // L2-B — append-only history trigger; nullable status_from + ended_at/ended_by_id; pipeline OutboxEvent.
  'libs/pipeline/prisma/migrations/20260828100000_l2b_pipeline_history_append_only/migration.sql',
  'libs/pipeline/prisma/migrations/20260828110000_l2b_pipeline_ended_at_nullable_status_from/migration.sql',
  'libs/pipeline/prisma/migrations/20260828120000_l2b_pipeline_outbox_event/migration.sql',
  'libs/pipeline/prisma/migrations/20260828130000_l2c_pipeline_qualified_completed_enum/migration.sql',
  'libs/pipeline/prisma/migrations/20260828140000_l2c_pipeline_live_episode_recreate/migration.sql',
  'libs/pipeline/prisma/migrations/20260828150000_l2c_pipeline_disposition/migration.sql',
  'libs/pipeline/prisma/migrations/20260828160000_l2d_pipeline_entry_provenance/migration.sql',
  'libs/pipeline/prisma/migrations/20260831120000_pipeline_canonicalize_status_enum/migration.sql',
  'libs/pipeline/prisma/migrations/20260925120000_pipeline_void_add_enum_value/migration.sql',
  'libs/pipeline/prisma/migrations/20260925120100_pipeline_void_live_index_recreate/migration.sql',
  // TALENT-INTEL-1 TI-1D-D — the working resume-selection table (Layer A).
  'libs/pipeline/prisma/migrations/20260920120000_talent_intel_1d_d_requisition_resume/migration.sql',
  // Resume Revision Lifecycle §9 — the submit guard resolves the selected edition's
  // lifecycle_status in-tx, so the TalentResumeEdition table must exist. init (schema
  // + base tables) → 1a (TalentResumeEdition/Default) → artifact_sha256 (§4 additive).
  'libs/talent-evidence/prisma/migrations/20260519170000_init_talent_evidence_model/migration.sql',
  'libs/talent-evidence/prisma/migrations/20260916120000_talent_intel_1a_resume_edition/migration.sql',
  'libs/talent-evidence/prisma/migrations/20261006120000_resume_revision_lifecycle_artifact_sha256/migration.sql',
  ...TALENT_EVIDENCE_LATE_COLUMN_MIGRATIONS,
  'libs/submittal/prisma/migrations/20260523120000_init_submittal_model/migration.sql',
  'libs/submittal/prisma/migrations/20260523200000_add_submittal_revoke/migration.sql',
  'libs/submittal/prisma/migrations/20260526140602_add_submittal_event_log/migration.sql',
  'libs/submittal/prisma/migrations/20260527000000_rename_submittal_state_canonical/migration.sql',
  'libs/submittal/prisma/migrations/20260531000000_add_outbox_event/migration.sql',
  'libs/submittal/prisma/migrations/20260706240000_tr2a_b3b_reconcile_rekey_exemption/migration.sql',
  'libs/submittal/prisma/migrations/20260812120000_t2p1_relocate_submittal_to_submittal_schema/migration.sql',
  'libs/submittal/prisma/migrations/20260822130000_l8b1_submittal_pipeline_link/migration.sql',
  // TALENT-INTEL-1 TI-1D-D — resume_edition_id snapshot col + trigger rewrite (Layer B).
  'libs/submittal/prisma/migrations/20260920130000_talent_intel_1d_d_submittal_resume_edition/migration.sql',
  'libs/submittal/prisma/migrations/20261002120000_sw2_submitted_to_client_provenance/migration.sql',
  'libs/client-talent-restriction/prisma/migrations/20260803163000_init_client_talent_restriction_model/migration.sql',
  'libs/submittal-eligibility/prisma/migrations/20260822120000_init_submittal_eligibility_model/migration.sql',
  // COMM-C3 — the engagement gate reads/writes policy_store (StoredPolicyVersion +
  // PolicyDecisionRecord) and reads communications evidence when governed.
  'libs/policy-store/prisma/migrations/20260730120000_init_policy_store/migration.sql',
  'libs/policy-store/prisma/migrations/20260730160000_add_policy_decision_record/migration.sql',
  'libs/communications/prisma/migrations/20260825120000_init_communications/migration.sql',
  'libs/communications/prisma/migrations/20260905130000_comm_c2b_provider_identity_email_tenant/migration.sql',
  'libs/communications/prisma/migrations/20260905140000_comm_c2b_meeting_channel/migration.sql',
  'libs/communications/prisma/migrations/20260921170000_comm_c4_email_content_capture/migration.sql',
  'libs/communications/prisma/migrations/20260928140000_email_template/migration.sql',
  'libs/communications/prisma/migrations/20260929120000_comm_interaction_template_provenance/migration.sql',
  'libs/communications/prisma/migrations/20261006160000_recruiting_journey_attested_response_evidence/migration.sql',
  'libs/communications/prisma/migrations/20261010120000_m365_sched_1_scheduling_persistence/migration.sql',
  'libs/communications/prisma/migrations/20261011120000_m365_sched_1_mutation_fence_and_fingerprint/migration.sql',
  'libs/communications/prisma/migrations/20261012120000_m365_sched_1_reconciliation_intent/migration.sql',
  // Talent Lifecycle R1–R5 v1.2 §7.4 (S4) — response_confirmed disposition + source_interaction_id.
  'libs/communications/prisma/migrations/20261021100000_s4_disposition_response_confirmed/migration.sql',
  'libs/communications/prisma/migrations/20261021100100_s4_interaction_source_interaction_id/migration.sql',
  // DOC-5 — the documents schema, so the REAL DocumentReadinessGate resolves the
  // same-document executed-RTR satisfaction against a real documents table. init +
  // DOC-2 (requirements) + the DOC-5 RTR SYSTEM-type seed. RTR applicability is a
  // client-submittal-policy fact (rtr_present REQUIRED); none of these proofs declare
  // it, so the RTR axis stays ungated (proof preserved).
  'libs/documents/prisma/migrations/20260921180000_init_documents_model/migration.sql',
  'libs/documents/prisma/migrations/20260922130000_doc2_templates_rendering_requirements/migration.sql',
  'libs/documents/prisma/migrations/20260923170000_doc5_seed_rtr_document_type/migration.sql',
]
  .map(mig)
  // Documents Amendment A3-1 — the gate reads the ATS's own document tables (ats_documents); they
  // and their consent prerequisites come from the ONE shared set.
  .concat(resolveAtsDocumentsMigrations(ROOT));

const TI1DD_EDITION = randomUUID();
const logger = { log: () => undefined, error: () => undefined, warn: () => undefined } as never;

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'L8-B1 Submit-Talent-to-Client orchestrator — atomicity + authority (real Postgres 17)',
  () => {
    let container: StartedPostgreSqlContainer;
    let sql: Client;
    let db: PrismaService;
    let commsPrisma: CommunicationsPrismaService;
    let docsPrisma: DocumentsPrismaService;
    let engagementPolicy: EngagementPolicyService;
    let clientSubmittalPolicy: ClientSubmittalPolicyService;
    let svc: InstanceType<typeof SubmitTalentToClientService>;

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      sql = new Client({ connectionString: url });
      await sql.connect();
      // pg's native multi-statement query is comment-safe (no splitDdl trap).
      for (const p of MIGRATIONS) await sql.query(readFileSync(p, 'utf8'));
      db = new PrismaService(url);
      await db.$connect();
      // COMM-C3 — construct the real engagement gate against the same DB. The
      // gateway adapter + provenance use raw SQL over policy_store on `db`; the
      // evidence reader uses a communications connection. Ungoverned tenants
      // (no published policy) are DORMANT, so the existing proofs are unchanged.
      commsPrisma = new CommunicationsPrismaService(url);
      await commsPrisma.$connect();
      engagementPolicy = new EngagementPolicyService(new EngagementPolicyGatewayAdapter(db as never));
      const gate = new EngagementGateService(
        engagementPolicy,
        new VoiceEvidenceReaderAdapter(new CommunicationsRepository(commsPrisma)),
        db as never,
      );
      // DOC-5 — the REAL readiness gate over the documents schema on the same DB.
      docsPrisma = new DocumentsPrismaService(url);
      await docsPrisma.$connect();
      clientSubmittalPolicy = new ClientSubmittalPolicyService(
        new ClientSubmittalPolicyGatewayAdapter(db as never),
      );
      const documentReadiness = makeDocumentReadinessGate({
        documents: new DocumentsRepository(docsPrisma, new DocumentIdempotencyService(docsPrisma)),
        policy: clientSubmittalPolicy,
        companyId: nullCompanyIdResolver,
      });
      // CSP PR-3 — the submit's governed path reads talent_record.TalentRecord.
      // work_authorization. The curated migration set omits the talent_record
      // schema (ungoverned tenants never touch it), so create the minimal shape the
      // query needs; the governed proofs below seed rows into it.
      await sql.query(`CREATE SCHEMA IF NOT EXISTS talent_record`);
      await sql.query(
        `CREATE TABLE talent_record."TalentRecord" (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, work_authorization text)`,
      );
      svc = new SubmitTalentToClientService(db, logger, gate, documentReadiness, clientSubmittalPolicy);
    }, 180_000);

    afterAll(async () => {
      await db?.$disconnect();
      await commsPrisma?.$disconnect();
      await docsPrisma?.$disconnect();
      await sql?.end();
      await container?.stop();
    });

    beforeEach(() => {
      failFlag.fail = false;
    });

    // ---- seed + count helpers (raw SQL, so any schema is reachable) ----------
    async function seedPipeline(t: string, id: string, talent: string, req: string, status = 'qualifying'): Promise<void> {
      await sql.query(
        `INSERT INTO pipeline."Pipeline" (id,tenant_id,talent_record_id,requisition_id,status)
         VALUES ($1,$2,$3,$4,$5::pipeline."PipelineStatus")`,
        [id, t, talent, req, status],
      );
    }
    async function seedSubmittal(t: string, id: string, talent: string, job: string, pipelineId: string | null, state = 'ready_for_review'): Promise<void> {
      await sql.query(
        `INSERT INTO submittal."TalentSubmittalRecord"
           (id,tenant_id,talent_id,job_id,evidence_package_id,pinned_examination_id,state,created_by,pipeline_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7::submittal."SubmittalState",$8,$9)`,
        [id, t, talent, job, randomUUID(), randomUUID(), state, randomUUID(), pipelineId],
      );
    }
    // L1-C — seed the requisition the submit gate now reads. A raw-SQL insert
    // (the spec runs against curated migrations, NOT the Nest app, so it cannot
    // use establishOpenRequisition). status defaults to 'open' — the only value
    // the gate admits — so the pre-L1-C fixtures pass the new gate unchanged.
    // TALENT-INTEL-1 TI-1D-D — seed the explicit working resume selection the
    // client-send now requires (append-only; the latest selected_at is current).
    async function seedRequisitionResume(t: string, talent: string, req: string, edition: string, selectedAt?: string): Promise<void> {
      if (selectedAt === undefined) {
        await sql.query(
          `INSERT INTO pipeline."TalentRequisitionResume"
             (id,tenant_id,talent_record_id,requisition_id,resume_edition_id,selected_by)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [randomUUID(), t, talent, req, edition, randomUUID()],
        );
      } else {
        // Explicit selected_at so a replacement selection deterministically wins the
        // MAX(selected_at) "current selection" race (used by the §9 archive-race proof).
        await sql.query(
          `INSERT INTO pipeline."TalentRequisitionResume"
             (id,tenant_id,talent_record_id,requisition_id,resume_edition_id,selected_by,selected_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)`,
          [randomUUID(), t, talent, req, edition, randomUUID(), selectedAt],
        );
      }
      // Resume Revision Lifecycle §9 — the submit guard resolves the selected
      // edition's lifecycle in-tx, so the edition must exist as ACTIVE. Upsert it
      // (tests run serially, each seeds right before its submit; the shared edition
      // id is re-pointed to the current test's tenant + ACTIVE).
      await seedResumeEdition(t, talent, edition, 'active');
    }
    async function seedResumeEdition(
      t: string,
      talent: string,
      edition: string,
      lifecycle: 'active' | 'archived' | 'retracted',
    ): Promise<void> {
      await sql.query(
        `INSERT INTO talent_evidence."TalentResumeEdition"
           (id,tenant_id,talent_id,talent_document_id,content_hash,created_at,created_by,lifecycle_status)
         VALUES ($1,$2,$3,$4,'seed-hash',now(),$5,$6::talent_evidence."TalentResumeEditionLifecycle")
         ON CONFLICT (id) DO UPDATE
           SET tenant_id = EXCLUDED.tenant_id,
               talent_id = EXCLUDED.talent_id,
               lifecycle_status = EXCLUDED.lifecycle_status`,
        [edition, t, talent, randomUUID(), randomUUID(), lifecycle],
      );
    }
    async function seedRequisition(t: string, req: string, status = 'open'): Promise<void> {
      await sql.query(
        `INSERT INTO requisition."Requisition" (id,tenant_id,title,company_id,status)
         VALUES ($1,$2,'L1-C fixture',$3,$4::requisition."RecruitingStatus")`,
        [req, t, randomUUID(), status],
      );
      // Talent Lifecycle R1–R5 Impl Directive v1.2 §4.1 — an absent RTR requirement is
      // UNRESOLVED and refuses submit; specs that are not ABOUT RTR get an explicit
      // NOT_REQUIRED (a spec that published its own RTR requirement first keeps it).
      await ensureRtrResolved(clientSubmittalPolicy, { tenant_id: t, requisition_id: req });
    }
    async function seedPolicy(t: string, req: string, limit: number | null): Promise<void> {
      await sql.query(
        `INSERT INTO submittal_policy."RequisitionSubmittalPolicy"
           (tenant_id,requisition_id,submittal_limit,submittal_authority,updated_at)
         VALUES ($1,$2,$3,'ARAMO',NOW())`,
        [t, req, limit],
      );
    }
    const one = async (q: string, v: unknown[]): Promise<string> =>
      (await sql.query<{ c: string }>(q, v)).rows[0]!.c;
    const submittalState = (id: string) =>
      one(`SELECT state::text || '|' || (confirmed_at IS NOT NULL)::text AS c FROM submittal."TalentSubmittalRecord" WHERE id=$1`, [id]);
    const pipelineStatus = (id: string) =>
      one(`SELECT status::text AS c FROM pipeline."Pipeline" WHERE id=$1`, [id]);
    const requisitionStatus = (id: string) =>
      one(`SELECT status::text AS c FROM requisition."Requisition" WHERE id=$1`, [id]);
    const count = (table: string, where: string, v: unknown[]) =>
      one(`SELECT count(*)::text AS c FROM ${table} WHERE ${where}`, v);

    // ---- SW-2 (R4-A/R4-B) — immutable submittal provenance + delivery-channel ----
    const ACTOR_SW2 = '00000000-0000-7000-8000-0000000000a2';
    async function seedRequisitionWithRate(
      t: string, req: string, amount: string, currency: string, period: string, status = 'open',
    ): Promise<void> {
      await sql.query(
        `INSERT INTO requisition."Requisition"
           (id,tenant_id,title,company_id,status,bill_rate_amount,bill_rate_currency,bill_rate_period)
         VALUES ($1,$2,'SW-2 fixture',$3,$4::requisition."RecruitingStatus",$5::numeric,$6,$7::requisition."RatePeriod")`,
        [req, t, randomUUID(), status, amount, currency, period],
      );
      await ensureRtrResolved(clientSubmittalPolicy, { tenant_id: t, requisition_id: req }); // v1.2 §4.1
    }
    const provenance = (id: string) =>
      sql.query<{
        submitted_at: Date | null;
        submitted_by_actor_id: string | null;
        delivery_channel: string | null;
        submitted_bill_rate: string | null;
        submitted_rate_currency: string | null;
        submitted_rate_period: string | null;
        external_reference: string | null;
        external_submitted_at: Date | null;
      }>(
        `SELECT submitted_at, submitted_by_actor_id, delivery_channel,
                submitted_bill_rate::text AS submitted_bill_rate, submitted_rate_currency,
                submitted_rate_period, external_reference, external_submitted_at
           FROM submittal."TalentSubmittalRecord" WHERE id=$1`,
        [id],
      ).then((r) => r.rows[0]!);

    it('SW-2: the send FREEZES submittal provenance (who/when/how + client-facing rate + external ref)', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID(), pipe = randomUUID(), sub = randomUUID();
      await seedRequisitionWithRate(t, req, '92.00', 'USD', 'HOURLY');
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);

      await svc.submitToClient({
        tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: ACTOR_SW2, handoff_performed: true, requestId: 'sw2-prov',
        delivery_channel: 'manual_vms', external_reference: 'FG-938273',
        external_submitted_at: '2026-10-01T15:42:00.000Z',
      });

      const p = await provenance(sub);
      expect(p.submitted_at).not.toBeNull();            // WHEN
      expect(p.submitted_by_actor_id).toBe(ACTOR_SW2);  // WHO
      expect(p.delivery_channel).toBe('manual_vms');    // HOW
      expect(p.submitted_bill_rate).toBe('92.00');      // frozen client-facing rate
      expect(p.submitted_rate_currency).toBe('USD');
      expect(p.submitted_rate_period).toBe('HOURLY');
      expect(p.external_reference).toBe('FG-938273');
      expect(p.external_submitted_at).not.toBeNull();
    });

    it('SW-2: delivery_channel=aramo_connector is refused in V1 (no outbound connector); no state change', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID(), pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open');
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);

      await expect(
        svc.submitToClient({
          tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: ACTOR_SW2, handoff_performed: true, requestId: 'sw2-ac',
          delivery_channel: 'aramo_connector',
        }),
      ).rejects.toMatchObject({ code: 'SUBMITTAL_DELIVERY_CHANNEL_INVALID', statusCode: 422 });
      expect(await submittalState(sub)).toBe('ready_for_review|false'); // unchanged
    });

    it('SW-2: a CLIENT_VMS requisition requires manual_vms (authority mismatch refused; manual_vms accepted)', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID(), pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open');
      await sql.query(
        `INSERT INTO submittal_policy."RequisitionSubmittalPolicy"
           (tenant_id,requisition_id,submittal_limit,submittal_authority,updated_at)
         VALUES ($1,$2,NULL,'CLIENT_VMS',NOW())`,
        [t, req],
      );
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);

      await expect(
        svc.submitToClient({
          tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: ACTOR_SW2, handoff_performed: true, requestId: 'sw2-vms-no',
          delivery_channel: 'manual_email',
        }),
      ).rejects.toMatchObject({ code: 'SUBMITTAL_DELIVERY_CHANNEL_INVALID' });

      // manual_vms is accepted under CLIENT_VMS authority.
      await svc.submitToClient({
        tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: ACTOR_SW2, handoff_performed: true, requestId: 'sw2-vms-ok',
        delivery_channel: 'manual_vms',
      });
      expect(await submittalState(sub)).toBe('submitted_to_client|true');
    });

    // ---- P1: happy path — authoritative fact + mirror --------------------------
    // Talent Lifecycle R1–R5 Impl Directive v1.2 §4.4/§4.9 — Concurrency B for CLIENT SUBMIT:
    // the policy publish is linearized against the submit by the per-tenant client-submittal-
    // policy advisory lock (shared in the submit tx, exclusive in publish). Two orders.
    async function waitUntilBlocked(): Promise<void> {
      for (let i = 0; i < 200; i++) {
        const r = await sql.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_locks WHERE NOT granted`);
        if (Number(r.rows[0]!.n) > 0) return;
        await new Promise((res) => setTimeout(res, 25));
      }
      throw new Error('timed out waiting for a blocked backend');
    }
    async function settledWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
      const marker = Symbol('pending');
      const r = await Promise.race([p.then(() => 'done', () => 'done'), new Promise((res) => setTimeout(() => res(marker), ms))]);
      return r !== marker;
    }
    const rtrDef = (disposition: 'REQUIRED' | 'NOT_REQUIRED') => ({
      requirements: [{ key: 'rtr_present', disposition, override_class: 'HARD_DENY', override_policy: 'DEFAULT' }],
    });

    it('S1-B(i) submit holds the shared policy lock → a publish (→ RTR REQUIRED) waits; the submit applies the OLD (not required) policy', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID(), pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open'); // ensureRtrResolved → REQUISITION-scope NOT_REQUIRED
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);
      const pauser = new Client({ connectionString: container.getConnectionUri() });
      await pauser.connect();
      try {
        // Pause the submit AFTER its shared lock + policy read: block its slot-consumption INSERT.
        await pauser.query('BEGIN');
        await pauser.query('LOCK TABLE submittal_policy."SubmittalConsumption" IN EXCLUSIVE MODE');
        const submit = svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 's1-b-i' });
        await waitUntilBlocked();
        const pub = clientSubmittalPolicy.publish({
          tenant_id: t, scope: 'REQUISITION', scope_ref: req, version: 'rtr-required-2',
          definition: rtrDef('REQUIRED'), published_by: randomUUID(),
        });
        expect(await settledWithin(pub, 1_000)).toBe(false); // blocked on the exclusive advisory lock
        await pauser.query('COMMIT');
        await expect(submit).resolves.toMatchObject({ state: 'submitted_to_client' });
        await pub;
      } finally {
        await pauser.end();
      }
    });

    it('S1-B(ii) a publish holding the exclusive lock commits first → the submit waits, then applies the NEW policy (refused: RTR not executed)', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID(), pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open');
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);
      const publisher = new Client({ connectionString: container.getConnectionUri() });
      await publisher.connect();
      try {
        await publisher.query('BEGIN');
        await publisher.query(`SELECT pg_advisory_xact_lock(hashtextextended('csp:' || $1::text, 0))`, [t]);
        const submit = svc
          .submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 's1-b-ii' })
          .then(() => 'NO_THROW', (e: { code?: string }) => e.code);
        await waitUntilBlocked(); // the submit waits on the shared lock
        const pkg = `client-submittal-policy:requisition:${req}`;
        await publisher.query(
          `UPDATE policy_store."StoredPolicyVersion" SET effective_to = clock_timestamp()
            WHERE tenant_id=$1 AND package_name=$2 AND effective_to IS NULL`,
          [t, pkg],
        );
        await publisher.query(
          `INSERT INTO policy_store."StoredPolicyVersion"
             (id, tenant_id, package_name, version, definition, checksum, effective_from, effective_to, published_by, published_at)
           VALUES (gen_random_uuid(), $1, $2, 'rtr-required-2', $3::jsonb, $4, clock_timestamp(), NULL, $5, now())`,
          [t, pkg, JSON.stringify(rtrDef('REQUIRED')), checksumDefinition(rtrDef('REQUIRED') as never), randomUUID()],
        );
        await publisher.query('COMMIT');
        expect(await submit).toBe('SUBMITTAL_RTR_NOT_EXECUTED');
        expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');
      } finally {
        await publisher.end();
      }
    });

    // Talent Lifecycle R1–R5 Impl Directive v1.2 §5.4 (LR-F A) — submit versus PUT_ON_HOLD.
    // The submit holds the requisition FOR SHARE until commit; a status writer (the real PATCH
    // and seam writers take FOR UPDATE then CAS-UPDATE — proven in requisition-transition spec)
    // conflicts with it. Two orders.
    it('S2-hold(i) an in-flight submit holds the requisition FOR SHARE → a hold waits; the submit commits on OPEN', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID(), pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open');
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);
      const pauser = new Client({ connectionString: container.getConnectionUri() });
      const writer = new Client({ connectionString: container.getConnectionUri() });
      await pauser.connect();
      await writer.connect();
      try {
        await pauser.query('BEGIN');
        await pauser.query('LOCK TABLE submittal_policy."SubmittalConsumption" IN EXCLUSIVE MODE'); // pause after the status read
        const submit = svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 's2-hold-i' });
        await waitUntilBlocked();
        await writer.query('BEGIN');
        await writer.query(`SET LOCAL lock_timeout = '1500ms'`);
        await expect(
          writer.query(`SELECT status FROM requisition."Requisition" WHERE id=$1 FOR UPDATE`, [req]),
        ).rejects.toMatchObject({ code: '55P03' }); // the hold cannot take the row while the submit holds it
        await writer.query('ROLLBACK');
        await pauser.query('COMMIT');
        await expect(submit).resolves.toMatchObject({ state: 'submitted_to_client' });
      } finally {
        await pauser.end();
        await writer.end();
      }
    });

    it('S2-hold(ii) a hold committed first → the submit sees on_hold under its lock and is refused 409 REQUISITION_NOT_OPEN', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID(), pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open');
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);
      const writer = new Client({ connectionString: container.getConnectionUri() });
      await writer.connect();
      try {
        await writer.query('BEGIN');
        await writer.query(`SELECT status FROM requisition."Requisition" WHERE id=$1 FOR UPDATE`, [req]);
        const submit = svc
          .submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 's2-hold-ii' })
          .then(() => 'NO_THROW', (e: { code?: string }) => e.code);
        await waitUntilBlocked(); // the submit waits on the requisition row
        await writer.query(`UPDATE requisition."Requisition" SET status='on_hold'::requisition."RecruitingStatus" WHERE id=$1`, [req]);
        await writer.query('COMMIT');
        expect(await submit).toBe('REQUISITION_NOT_OPEN');
        expect(await submittalState(sub)).toBe('ready_for_review|false');
        expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');
      } finally {
        await writer.end();
      }
    });

    it('S1 — no RTR policy at any layer → submit refused 409 SUBMITTAL_RTR_POLICY_UNRESOLVED (D-5), nothing consumed', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID(), pipe = randomUUID(), sub = randomUUID();
      // Raw requisition seed WITHOUT ensureRtrResolved — the requirement stays UNRESOLVED.
      await sql.query(
        `INSERT INTO requisition."Requisition" (id,tenant_id,title,company_id,status)
         VALUES ($1,$2,'S1 unresolved',$3,'open'::requisition."RecruitingStatus")`,
        [req, t, randomUUID()],
      );
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);
      await expect(
        svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 's1-unresolved' }),
      ).rejects.toMatchObject({ code: 'SUBMITTAL_RTR_POLICY_UNRESOLVED', statusCode: 409 });
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');
      expect(await submittalState(sub)).toBe('ready_for_review|false');
    });

    it('P1 happy path: submitted_to_client is AUTHORITATIVE and the Pipeline is UNTOUCHED (mirror retired)', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID();
      const pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open'); // L1-C proof 6 — open requisition → the submit SUCCEEDS.
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);

      // BEFORE
      expect(await submittalState(sub)).toBe('ready_for_review|false');
      expect(await pipelineStatus(pipe)).toBe('qualifying');
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');

      const res = await svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'p1' });
      // Lane 2 / L2-E (SB-5) — the result no longer carries a pipeline_status (the
      // mirror is retired). The submittal is the single authoritative fact.
      expect(res).toEqual({ submittal_id: sub, pipeline_id: pipe, state: 'submitted_to_client' });

      // AUTHORITATIVE fact: the submittal is submitted_to_client with confirmed_at set.
      expect(await submittalState(sub)).toBe('submitted_to_client|true');
      // TI-1D-D — the exact sent edition is frozen on the submittal.
      expect(await one(`SELECT resume_edition_id::text AS c FROM submittal."TalentSubmittalRecord" WHERE id=$1`, [sub])).toBe(TI1DD_EDITION);
      // L2-E — Pipeline is UNTOUCHED (D-2 episode stays LIVE): status rests at
      // qualifying, NO PipelineStatusHistory row, NO pipeline activity, NO
      // pipeline.state_transition metering event. The submit-to-client signal is
      // derived from the Submittal event history, not a Pipeline write.
      expect(await pipelineStatus(pipe)).toBe('qualifying');
      expect(await count('pipeline."PipelineStatusHistory"', 'pipeline_id=$1', [pipe])).toBe('0');
      expect(await count('activity."Activity"', 'subject_id=$1', [pipe])).toBe('0');
      expect(await count('ats_usage."UsageOutbox"', "tenant_id=$1 AND event_type='pipeline.state_transition'", [t])).toBe('0');
      // Durable authoritative side-effects, each exactly once.
      expect(await count('submittal."TalentSubmittalEvent"', 'submittal_id=$1', [sub])).toBe('1');
      expect(await count('submittal."OutboxEvent"', 'tenant_id=$1', [t])).toBe('1');
      expect(await count('ats_usage."UsageOutbox"', "tenant_id=$1 AND event_type='submittal.state_transition'", [t])).toBe('1');
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('1');
      expect(await count('submittal_policy."SubmittalPolicyEvent"', 'requisition_id=$1', [req])).toBe('1');
    });

    // ---- TI-1D-D: client-send requires an explicit resume selection ------------
    it('TI-1D-D: no requisition resume selection → SUBMITTAL_RESUME_SELECTION_REQUIRED, no writes', async () => {
      const t = randomUUID(), req = randomUUID();
      const pipe = randomUUID(), sub = randomUUID(), talent = randomUUID();
      await seedRequisition(t, req, 'open');
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      // Deliberately NO seedRequisitionResume — the default is never an authoritative fallback.
      await expect(
        svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'ti1dd-noselect' }),
      ).rejects.toMatchObject({ code: 'SUBMITTAL_RESUME_SELECTION_REQUIRED', statusCode: 422 });
      // The submittal stays ready_for_review, unsent; no side-effects.
      expect(await submittalState(sub)).toBe('ready_for_review|false');
      expect(await one(`SELECT resume_edition_id::text AS c FROM submittal."TalentSubmittalRecord" WHERE id=$1`, [sub])).toBe(null);
      expect(await count('submittal."TalentSubmittalEvent"', 'submittal_id=$1', [sub])).toBe('0');
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');
    });

    // ---- §9 archive-race: an archived selection cannot reach a client handoff ---
    it('§9 archive-race: archived selection → submit refused (SUBMITTAL_RESUME_SELECTION_INELIGIBLE); selecting an active revision unblocks it', async () => {
      const t = randomUUID(), req = randomUUID(), talent = randomUUID(), pipe = randomUUID(), sub = randomUUID();
      const edArchived = randomUUID(), edActive4 = randomUUID();
      await seedRequisition(t, req, 'open');
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      // 1–2) Revision selected while ACTIVE, then archived by the recruiter.
      await seedRequisitionResume(t, talent, req, edArchived, '2026-07-01T00:00:00.000Z'); // seeds active + selects
      await seedResumeEdition(t, talent, edArchived, 'archived'); // recruiter archives it
      // 3–5) submit attempted without replacement → the AUTHORITATIVE backend refuses;
      //      no freeze, no send, no side-effects (the UI banner is not the only guard).
      await expect(
        svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'rrl-arch' }),
      ).rejects.toMatchObject({ code: 'SUBMITTAL_RESUME_SELECTION_INELIGIBLE', statusCode: 422 });
      expect(await submittalState(sub)).toBe('ready_for_review|false');
      expect(await one(`SELECT resume_edition_id::text AS c FROM submittal."TalentSubmittalRecord" WHERE id=$1`, [sub])).toBe(null);
      expect(await count('submittal."TalentSubmittalEvent"', 'submittal_id=$1', [sub])).toBe('0');
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');
      // 6–7) recruiter selects an ACTIVE Revision 4 → readiness valid again → submit succeeds,
      //      freezing the ACTIVE replacement (never the archived one).
      await seedRequisitionResume(t, talent, req, edActive4, '2026-07-02T00:00:00.000Z');
      await svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'rrl-ok' });
      expect(await submittalState(sub)).toBe('submitted_to_client|true');
      expect(await one(`SELECT resume_edition_id::text AS c FROM submittal."TalentSubmittalRecord" WHERE id=$1`, [sub])).toBe(edActive4);
    });

    // ---- §7/§8 enterprise invariant: archive is safe for history ---------------
    it('§7/§8: an archived edition stays resolvable from a historical submittal, yet is ineligible for a NEW submit', async () => {
      const t = randomUUID(), talent = randomUUID();
      const req1 = randomUUID(), pipe1 = randomUUID(), sub1 = randomUUID();
      const req2 = randomUUID(), pipe2 = randomUUID(), sub2 = randomUUID();
      const edX = randomUUID();
      await seedRequisition(t, req1, 'open');
      await seedPipeline(t, pipe1, talent, req1);
      await seedSubmittal(t, sub1, talent, req1, pipe1);
      // Submit sub1 while edX is ACTIVE → the exact edition is FROZEN onto the submittal.
      await seedRequisitionResume(t, talent, req1, edX);
      await svc.submitToClient({ tenant_id: t, submittal_id: sub1, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'inv-submit' });
      expect(await submittalState(sub1)).toBe('submitted_to_client|true');
      expect(await one(`SELECT resume_edition_id::text AS c FROM submittal."TalentSubmittalRecord" WHERE id=$1`, [sub1])).toBe(edX);
      // A second requisition selects edX, then the recruiter archives edX.
      await seedRequisition(t, req2, 'open');
      await seedPipeline(t, pipe2, talent, req2);
      await seedSubmittal(t, sub2, talent, req2, pipe2);
      await seedRequisitionResume(t, talent, req2, edX);
      await seedResumeEdition(t, talent, edX, 'archived');
      // RESOLVABLE — the edition row still EXISTS (archived, never deleted: §8)…
      expect(await one(`SELECT lifecycle_status::text AS c FROM talent_evidence."TalentResumeEdition" WHERE id=$1`, [edX])).toBe('archived');
      // …and the historical submittal STILL resolves to edX (freeze is immutable: §7).
      expect(await one(`SELECT resume_edition_id::text AS c FROM submittal."TalentSubmittalRecord" WHERE id=$1`, [sub1])).toBe(edX);
      // INELIGIBLE — a NEW submit whose selection is the now-archived edX is refused.
      await expect(
        svc.submitToClient({ tenant_id: t, submittal_id: sub2, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'inv-refuse' }),
      ).rejects.toMatchObject({ code: 'SUBMITTAL_RESUME_SELECTION_INELIGIBLE', statusCode: 422 });
      expect(await submittalState(sub2)).toBe('ready_for_review|false');
    });

    // ---- P2: concurrent limit=1 -------------------------------------------------
    it('P2 concurrent limit=1: exactly one commit, one consumption, one typed refusal', async () => {
      const t = randomUUID(), req = randomUUID();
      const tA = randomUUID(), tB = randomUUID();
      const pA = randomUUID(), pB = randomUUID(), sA = randomUUID(), sB = randomUUID();
      await seedRequisition(t, req, 'open'); // L1-C — the gate admits open; the limit=1 race is unchanged.
      await seedPolicy(t, req, 1);
      await seedPipeline(t, pA, tA, req);
      await seedPipeline(t, pB, tB, req);
      await seedSubmittal(t, sA, tA, req, pA);
      await seedSubmittal(t, sB, tB, req, pB);
      await seedRequisitionResume(t, tA, req, TI1DD_EDITION);
      await seedRequisitionResume(t, tB, req, TI1DD_EDITION);

      const results = await Promise.allSettled([
        svc.submitToClient({ tenant_id: t, submittal_id: sA, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'p2a' }),
        svc.submitToClient({ tenant_id: t, submittal_id: sB, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'p2b' }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason?.code).toBe('SUBMITTAL_LIMIT_REACHED');

      // Exactly one durable commit across the board.
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('1');
      expect(await count('submittal."TalentSubmittalRecord"', "job_id=$1 AND state='submitted_to_client'", [req])).toBe('1');
      // Legacy-Pipeline-Canonicalization — submit-to-client writes NO Pipeline status; the
      // `submitted` mirror no longer exists (the value cannot be represented by
      // PipelineStatus), so there is no mirror-count invariant to assert.
    });

    // ---- P3: forced failure after authoritative write → zero durable rows -------
    it('P3 forced failure after submitted_to_client, mid-command → ZERO durable writes across all schemas', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID();
      const pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open'); // L1-C — the gate admits open; the forced-failure atomicity proof is unchanged.
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);

      failFlag.fail = true;
      await expect(
        svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'p3' }),
      ).rejects.toThrow(/INJECTED/);

      // EVERY participating schema shows zero effect — the whole tx rolled back.
      expect(await submittalState(sub)).toBe('ready_for_review|false'); // authoritative write reverted
      expect(await pipelineStatus(pipe)).toBe('qualifying');            // Pipeline untouched (no mirror)
      expect(await count('submittal."TalentSubmittalEvent"', 'submittal_id=$1', [sub])).toBe('0');
      expect(await count('submittal."OutboxEvent"', 'tenant_id=$1', [t])).toBe('0');
      expect(await count('pipeline."PipelineStatusHistory"', 'pipeline_id=$1', [pipe])).toBe('0');
      expect(await count('activity."Activity"', 'subject_id=$1', [pipe])).toBe('0');
      expect(await count('ats_usage."UsageOutbox"', 'tenant_id=$1', [t])).toBe('0');
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');
      expect(await count('submittal_policy."SubmittalPolicyEvent"', 'requisition_id=$1', [req])).toBe('0');
    });

    // ---- P4: invalid link (null + identity mismatch) ----------------------------
    it('P4a null pipeline_id → SUBMITTAL_PIPELINE_LINK_INVALID, no writes', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open'); // L1-C — the null-link refusal fires at step 3, BEFORE the gate; seeded for consistency.
      await seedSubmittal(t, sub, talent, req, null);
      await expect(
        svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'p4a' }),
      ).rejects.toMatchObject({ code: 'SUBMITTAL_PIPELINE_LINK_INVALID' });
      expect(await submittalState(sub)).toBe('ready_for_review|false');
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');
    });

    it('P4b requisition-identity mismatch → SUBMITTAL_PIPELINE_LINK_INVALID, no writes', async () => {
      const t = randomUUID(), talent = randomUUID();
      const reqSub = randomUUID(), reqPipe = randomUUID(); // pipeline points at a DIFFERENT requisition
      const pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, reqSub, 'open'); // L1-C — the identity-mismatch refusal fires at step 3, BEFORE the gate; seeded for consistency.
      await seedPipeline(t, pipe, talent, reqPipe);
      await seedSubmittal(t, sub, talent, reqSub, pipe);
      await expect(
        svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'p4b' }),
      ).rejects.toMatchObject({ code: 'SUBMITTAL_PIPELINE_LINK_INVALID' });
      expect(await submittalState(sub)).toBe('ready_for_review|false');
      expect(await pipelineStatus(pipe)).toBe('qualifying');
    });

    // ---- P6: idempotent repeat consumes once -----------------------------------
    it('P6 idempotent repeat: second submit refused, slot consumed exactly once', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID();
      const pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open'); // L1-C — the gate admits open; the idempotent-repeat refusal (step 2) is unchanged.
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);

      await svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'p6-1' });
      // Re-submit the now-submitted_to_client submittal — the state machine refuses it.
      await expect(
        svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'p6-2' }),
      ).rejects.toMatchObject({ code: 'SUBMITTAL_STATE_INVALID' });
      // Consumed exactly once — no double consumption.
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('1');
    });

    // ---- L1-C: the D6 SUBMIT gate — RecruitingStatus must be `open` -----------
    // Proofs 1-5: a client submittal against any NON-open requisition is refused
    // with REQUISITION_NOT_OPEN (409, details.status = the current status). The
    // pipeline link + submittal are valid, so the refusal is the status gate (3b),
    // not the link (3) or eligibility (4) gate — and NOTHING is mutated.
    for (const status of ['draft', 'on_hold', 'closed', 'canceled', 'submittals_closed'] as const) {
      it(`L1-C Rule 1: submit vs \`${status}\` requisition → REQUISITION_NOT_OPEN 409 (details.status=${status}), no writes`, async () => {
        const t = randomUUID(), talent = randomUUID(), req = randomUUID();
        const pipe = randomUUID(), sub = randomUUID();
        await seedRequisition(t, req, status);
        await seedPipeline(t, pipe, talent, req);
        await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);

        await expect(
          svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: `l1c-${status}` }),
        ).rejects.toMatchObject({ code: 'REQUISITION_NOT_OPEN', statusCode: 409, context: { details: { status } } });

        // No mutation anywhere: submittal + pipeline untouched, nothing consumed.
        expect(await submittalState(sub)).toBe('ready_for_review|false');
        expect(await pipelineStatus(pipe)).toBe('qualifying');
        expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');
      });
    }

    // Proof 7 (Rule 3, NON-VACUOUS): the submit gate only READS RecruitingStatus,
    // it never WRITES it. A refused submit leaves Requisition.status exactly as it
    // was — asserted BEFORE and AFTER against the concrete `submittals_closed`.
    it('L1-C Rule 3 (non-vacuous): a refused submit does NOT mutate Requisition.status (BEFORE=submittals_closed, AFTER=submittals_closed)', async () => {
      const t = randomUUID(), talent = randomUUID(), req = randomUUID();
      const pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'submittals_closed');
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);

      // BEFORE — the requisition is submittals_closed.
      expect(await requisitionStatus(req)).toBe('submittals_closed');

      await expect(
        svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: 'l1c-rule3' }),
      ).rejects.toMatchObject({ code: 'REQUISITION_NOT_OPEN' });

      // AFTER — unchanged. The gate is one-way (read-only); it wrote nothing.
      expect(await requisitionStatus(req)).toBe('submittals_closed');
    });

    // ───────────────── COMM-C3 engagement gate (directive §9) ─────────────────
    async function publishVoicePolicy(
      t: string,
      minStrength: 'RECRUITER_ATTESTED' | 'PROVIDER_VERIFIED',
      opts: { future?: boolean } = {},
    ): Promise<void> {
      await engagementPolicy.publish({
        tenant_id: t,
        version: 'v1',
        definition: {
          schema_version: 1,
          scope: 'TENANT',
          scope_ref: null,
          requirements: [
            { channel: 'voice', required: true, condition: 'two_way_conversation', minimum_strength: minStrength },
          ],
        },
        published_by: randomUUID(),
        ...(opts.future === true ? { effective_from: new Date(Date.now() + 10_000_000_000) } : {}),
      });
    }
    async function seedVoiceEvidence(
      t: string,
      talent: string,
      req: string,
      opts: { status?: string; disposition?: string },
    ): Promise<void> {
      const interaction = randomUUID();
      await sql.query(
        `INSERT INTO communications."CommunicationInteraction"
           (id,tenant_id,channel,direction,status,integration_connection_id,from_address,to_address,connected_at)
         VALUES ($1,$2,'voice','outbound',$3::communications."CommunicationInteractionStatus",$4,'+15715550100','+17035550111',now())`,
        [interaction, t, opts.status ?? 'initiated', randomUUID()],
      );
      await sql.query(
        `INSERT INTO communications."CommunicationAssociation" (id,tenant_id,interaction_id,subject_type,subject_id,relation_type)
         VALUES (gen_random_uuid(),$1,$2,'talent_record',$3,'subject')`,
        [t, interaction, talent],
      );
      await sql.query(
        `INSERT INTO communications."CommunicationAssociation" (id,tenant_id,interaction_id,subject_type,subject_id,relation_type)
         VALUES (gen_random_uuid(),$1,$2,'requisition',$3,'regarding')`,
        [t, interaction, req],
      );
      if (opts.disposition !== undefined) {
        await sql.query(
          `INSERT INTO communications."CommunicationDisposition" (id,tenant_id,interaction_id,disposition,dispositioned_by_id,dispositioned_at)
           VALUES (gen_random_uuid(),$1,$2,$3::communications."CommunicationDispositionOutcome",$4,now())`,
          [t, interaction, opts.disposition, randomUUID()],
        );
      }
    }
    async function setupSubmit(t: string): Promise<{ talent: string; req: string; sub: string }> {
      const talent = randomUUID(), req = randomUUID(), pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open');
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);
      return { talent, req, sub };
    }
    const submit = (t: string, sub: string, tag: string) =>
      svc.submitToClient({ tenant_id: t, submittal_id: sub, event_id: randomUUID(), actor_id: randomUUID(), handoff_performed: true, delivery_channel: 'manual_vms', requestId: tag });

    it('C3 dormant: a never-governed tenant submits under the existing gates (no engagement enforcement)', async () => {
      const t = randomUUID();
      const { sub } = await setupSubmit(t);
      const res = await submit(t, sub, 'c3-dormant');
      expect(res.state).toBe('submitted_to_client');
    });

    it('C3-1: governed tenant with NO effective policy → fail-closed POLICY_MISSING', async () => {
      const t = randomUUID();
      await publishVoicePolicy(t, 'RECRUITER_ATTESTED', { future: true }); // published → governed; not yet effective
      const { sub } = await setupSubmit(t);
      await expect(submit(t, sub, 'c3-1')).rejects.toMatchObject({
        code: 'CLIENT_SUBMITTAL_ENGAGEMENT_POLICY_MISSING',
        statusCode: 409,
      });
    });

    it('C3-2: voice-required, NO voice evidence → blocked ENGAGEMENT_INCOMPLETE', async () => {
      const t = randomUUID();
      await publishVoicePolicy(t, 'RECRUITER_ATTESTED');
      const { sub } = await setupSubmit(t);
      await expect(submit(t, sub, 'c3-2')).rejects.toMatchObject({
        code: 'CLIENT_SUBMITTAL_ENGAGEMENT_INCOMPLETE',
        statusCode: 409,
      });
    });

    it('C3-3: voice-required, recruiter-attested evidence, policy allows it → eligible', async () => {
      const t = randomUUID();
      await publishVoicePolicy(t, 'RECRUITER_ATTESTED');
      const { talent, req, sub } = await setupSubmit(t);
      await seedVoiceEvidence(t, talent, req, { status: 'initiated', disposition: 'connected' });
      const res = await submit(t, sub, 'c3-3');
      expect(res.state).toBe('submitted_to_client');
      // Provenance: an ALLOW engagement decision is recorded (append-only).
      const prov = await sql.query(
        `SELECT decision FROM policy_store."PolicyDecisionRecord" WHERE tenant_id=$1 AND action='ENGAGEMENT_GATE'`,
        [t],
      );
      expect(prov.rows.some((r: { decision: string }) => r.decision === 'ALLOW')).toBe(true);
    });

    it('C3-4: policy requires PROVIDER_VERIFIED but only recruiter-attested exists → blocked', async () => {
      const t = randomUUID();
      await publishVoicePolicy(t, 'PROVIDER_VERIFIED');
      const { talent, req, sub } = await setupSubmit(t);
      await seedVoiceEvidence(t, talent, req, { status: 'initiated', disposition: 'connected' });
      await expect(submit(t, sub, 'c3-4')).rejects.toMatchObject({
        code: 'CLIENT_SUBMITTAL_ENGAGEMENT_INCOMPLETE',
      });
    });

    it('C3-5: provider-verified evidence (connected status) → eligible', async () => {
      const t = randomUUID();
      await publishVoicePolicy(t, 'PROVIDER_VERIFIED');
      const { talent, req, sub } = await setupSubmit(t);
      await seedVoiceEvidence(t, talent, req, { status: 'connected' });
      const res = await submit(t, sub, 'c3-5');
      expect(res.state).toBe('submitted_to_client');
    });

    // COMM-C3 (post-C2B) — email-requirement enforcement. Publishing an email
    // requirement makes an accepted outbound email evidence mandatory before
    // Submit to Client. Provider-neutral: the gate checks channel=email, never a
    // vendor. ("email sent" evidence = an accepted send on record, NOT a reply.)
    async function publishEmailPolicy(
      t: string,
      opts: { voice?: 'RECRUITER_ATTESTED' | 'PROVIDER_VERIFIED' } = {},
    ): Promise<void> {
      const requirements: Array<Record<string, unknown>> = [
        { channel: 'email', required: true, condition: 'recorded_evidence' },
      ];
      if (opts.voice !== undefined) {
        requirements.push({
          channel: 'voice',
          required: true,
          condition: 'two_way_conversation',
          minimum_strength: opts.voice,
        });
      }
      await engagementPolicy.publish({
        tenant_id: t,
        version: 'v1',
        definition: { schema_version: 1, scope: 'TENANT', scope_ref: null, requirements } as never,
        published_by: randomUUID(),
      });
    }
    async function seedEmailEvidence(t: string, talent: string, req: string): Promise<void> {
      const interaction = randomUUID();
      await sql.query(
        `INSERT INTO communications."CommunicationInteraction"
           (id,tenant_id,channel,direction,status,integration_connection_id,from_address,to_address)
         VALUES ($1,$2,'email','outbound','completed',$3,'recruiter@example.test','talent@example.test')`,
        [interaction, t, randomUUID()],
      );
      await sql.query(
        `INSERT INTO communications."CommunicationAssociation" (id,tenant_id,interaction_id,subject_type,subject_id,relation_type)
         VALUES (gen_random_uuid(),$1,$2,'talent_record',$3,'subject')`,
        [t, interaction, talent],
      );
      await sql.query(
        `INSERT INTO communications."CommunicationAssociation" (id,tenant_id,interaction_id,subject_type,subject_id,relation_type)
         VALUES (gen_random_uuid(),$1,$2,'requisition',$3,'regarding')`,
        [t, interaction, req],
      );
    }

    it('C3-C: email-required, NO email evidence → blocked ENGAGEMENT_INCOMPLETE', async () => {
      const t = randomUUID();
      await publishEmailPolicy(t);
      const { sub } = await setupSubmit(t);
      await expect(submit(t, sub, 'c3-c-block')).rejects.toMatchObject({
        code: 'CLIENT_SUBMITTAL_ENGAGEMENT_INCOMPLETE',
        statusCode: 409,
      });
    });

    it('C3-C: email-required, accepted email evidence exists → eligible', async () => {
      const t = randomUUID();
      await publishEmailPolicy(t);
      const { talent, req, sub } = await setupSubmit(t);
      await seedEmailEvidence(t, talent, req);
      const res = await submit(t, sub, 'c3-c-allow');
      expect(res.state).toBe('submitted_to_client');
    });

    it('C3-D: email + qualifying voice required, email only (voice missing) → blocked', async () => {
      const t = randomUUID();
      await publishEmailPolicy(t, { voice: 'RECRUITER_ATTESTED' });
      const { talent, req, sub } = await setupSubmit(t);
      await seedEmailEvidence(t, talent, req);
      await expect(submit(t, sub, 'c3-d-block')).rejects.toMatchObject({
        code: 'CLIENT_SUBMITTAL_ENGAGEMENT_INCOMPLETE',
      });
    });

    it('C3-D: email + qualifying voice required, both present → eligible', async () => {
      const t = randomUUID();
      await publishEmailPolicy(t, { voice: 'RECRUITER_ATTESTED' });
      const { talent, req, sub } = await setupSubmit(t);
      await seedEmailEvidence(t, talent, req);
      await seedVoiceEvidence(t, talent, req, { status: 'initiated', disposition: 'connected' });
      const res = await submit(t, sub, 'c3-d-allow');
      expect(res.state).toBe('submitted_to_client');
    });

    // ───────── COMM PART A — enforcement modes + authoritative override (real-PG) ─────────
    async function publishVoicePolicyMode(
      t: string,
      mode: 'ADVISORY' | 'ENFORCING' | 'ENFORCING_WITH_OVERRIDE',
    ): Promise<void> {
      await engagementPolicy.publish({
        tenant_id: t,
        version: 'v1',
        definition: {
          schema_version: 1,
          scope: 'TENANT',
          scope_ref: null,
          enforcement_mode: mode,
          requirements: [
            { channel: 'voice', required: true, condition: 'two_way_conversation', minimum_strength: 'RECRUITER_ATTESTED' },
          ],
        },
        published_by: randomUUID(),
      });
    }
    const reasonCodeOf = async (t: string): Promise<string> => {
      const rows = await sql.query(
        `SELECT reason_code, inputs FROM policy_store."PolicyDecisionRecord" WHERE tenant_id=$1 AND action='ENGAGEMENT_GATE' ORDER BY occurred_at DESC LIMIT 1`,
        [t],
      );
      return rows.rows[0]?.reason_code as string;
    };

    it('PART A ADVISORY: voice-required, NO evidence → ALLOWED (proceeds incomplete) + ADVISORY_PROCEED provenance', async () => {
      const t = randomUUID();
      await publishVoicePolicyMode(t, 'ADVISORY');
      const { sub } = await setupSubmit(t);
      const res = await submit(t, sub, 'partA-advisory');
      expect(res.state).toBe('submitted_to_client'); // advisory does not block
      expect(await reasonCodeOf(t)).toBe('ENGAGEMENT_ADVISORY_PROCEED');
    });

    it('PART A ENFORCING_WITH_OVERRIDE: no evidence + NO override attempt → blocked', async () => {
      const t = randomUUID();
      await publishVoicePolicyMode(t, 'ENFORCING_WITH_OVERRIDE');
      const { sub } = await setupSubmit(t);
      await expect(submit(t, sub, 'partA-noovr')).rejects.toMatchObject({
        code: 'CLIENT_SUBMITTAL_ENGAGEMENT_INCOMPLETE',
      });
    });

    it('PART A ENFORCING_WITH_OVERRIDE: override WITHOUT scope → blocked (no allow)', async () => {
      const t = randomUUID();
      await publishVoicePolicyMode(t, 'ENFORCING_WITH_OVERRIDE');
      const { sub } = await setupSubmit(t);
      await expect(
        svc.submitToClient({
          tenant_id: t,
          submittal_id: sub,
          event_id: randomUUID(),
          actor_id: randomUUID(),
          handoff_performed: true,
          delivery_channel: 'manual_vms',
          actor_can_override: false,
          engagement_override: { reason: 'let me through' },
          requestId: 'partA-noscope',
        }),
      ).rejects.toMatchObject({ code: 'CLIENT_SUBMITTAL_ENGAGEMENT_INCOMPLETE' });
    });

    it('PART A ENFORCING_WITH_OVERRIDE: scope + reason → ALLOWED + authoritative overridden provenance (reason recorded, evidence not fabricated)', async () => {
      const t = randomUUID();
      await publishVoicePolicyMode(t, 'ENFORCING_WITH_OVERRIDE');
      const { sub } = await setupSubmit(t);
      const res = await svc.submitToClient({
        tenant_id: t,
        submittal_id: sub,
        event_id: randomUUID(),
        actor_id: randomUUID(),
        handoff_performed: true,
        delivery_channel: 'manual_vms',
        actor_can_override: true,
        engagement_override: { reason: 'Client phone-screened; evidence sync pending.' },
        requestId: 'partA-override',
      });
      expect(res.state).toBe('submitted_to_client');
      const rows = await sql.query(
        `SELECT decision, reason_code, inputs FROM policy_store."PolicyDecisionRecord" WHERE tenant_id=$1 AND action='ENGAGEMENT_GATE' ORDER BY occurred_at DESC LIMIT 1`,
        [t],
      );
      expect(rows.rows[0].decision).toBe('ALLOW');
      expect(rows.rows[0].reason_code).toBe('ENGAGEMENT_OVERRIDDEN');
      expect(rows.rows[0].inputs.overridden).toBe(true);
      expect(rows.rows[0].inputs.override_reason).toBe('Client phone-screened; evidence sync pending.');
      expect(rows.rows[0].inputs.missing).toEqual(['voice']); // evidence NOT fabricated — still recorded missing
    });

    // ---- CSP PR-3: the Client Submittal Policy governs the submit --------------
    // A published TENANT client-submittal-policy that REQUIRES work_authorization_present
    // with HARD_DENY. The submit SUPPLIES the fact (from talent_record); the generic
    // engine decides ONCE, AFTER the existing hard/eligibility gates and BEFORE slot
    // consumption. Directive PR-3 proof uses work_authorization (never RTR).
    async function publishWorkAuthHardDeny(t: string): Promise<void> {
      await clientSubmittalPolicy.publish({
        tenant_id: t,
        scope: 'TENANT',
        scope_ref: null,
        version: '1.0.0',
        definition: {
          requirements: [
            {
              key: 'work_authorization_present',
              disposition: 'REQUIRED',
              override_class: 'HARD_DENY',
              override_policy: 'DEFAULT',
            },
          ],
        },
        published_by: randomUUID(),
      });
    }
    async function seedTalentRecord(t: string, id: string, workAuth: string | null): Promise<void> {
      await sql.query(
        `INSERT INTO talent_record."TalentRecord" (id,tenant_id,work_authorization) VALUES ($1,$2,$3)`,
        [id, t, workAuth],
      );
    }
    async function setupGovernedSubmit(
      t: string,
      workAuth: string | null,
    ): Promise<{ req: string; sub: string; talent: string }> {
      const talent = randomUUID(), req = randomUUID(), pipe = randomUUID(), sub = randomUUID();
      await seedRequisition(t, req, 'open');
      await seedPipeline(t, pipe, talent, req);
      await seedSubmittal(t, sub, talent, req, pipe);
      await seedRequisitionResume(t, talent, req, TI1DD_EDITION);
      await seedTalentRecord(t, talent, workAuth);
      return { req, sub, talent };
    }
    // An EXECUTED RTR Document jointly associated to the EXACT (talent SUBJECT, requisition
    // REGARDING) — the same-document satisfaction the gate reads (unchanged by this fix).
    async function seedExecutedRtr(t: string, req: string, talent: string): Promise<void> {
      const docId = randomUUID();
      await sql.query(
        `INSERT INTO ats_documents."Document"
           (id, tenant_id, document_type_id, document_type_key, document_type_name, title, status, execution_mode, source_kind, created_by, executed_at)
         VALUES ($1,$2,$3,$5,$6,'RTR','EXECUTED','SINGLE_SIGNATURE','TEMPLATE_GENERATED',$4,now())`,
        [docId, t, RIGHT_TO_REPRESENT_TYPE_ID, randomUUID(), RIGHT_TO_REPRESENT_DOCUMENT_TYPE.key, RIGHT_TO_REPRESENT_DOCUMENT_TYPE.name],
      );
      for (const [rtype, rid, rel] of [['REQUISITION', req, 'REGARDING'], ['TALENT', talent, 'SUBJECT']] as const) {
        await sql.query(
          `INSERT INTO ats_documents."DocumentAssociation" (id, tenant_id, document_id, resource_type, resource_id, relationship, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [randomUUID(), t, docId, rtype, rid, rel, randomUUID()],
        );
      }
    }

    it('CSP-1: governed client REQUIRES work-authorization (HARD_DENY); work_auth ABSENT → DENY, NO slot, NO provenance', async () => {
      const t = randomUUID();
      await publishWorkAuthHardDeny(t);
      const { req, sub } = await setupGovernedSubmit(t, null);
      // BEFORE: nothing consumed, no decision recorded.
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');
      await expect(
        svc.submitToClient({
          tenant_id: t,
          submittal_id: sub,
          event_id: randomUUID(),
          actor_id: randomUUID(),
          handoff_performed: true,
          delivery_channel: 'manual_vms',
          requestId: 'csp-deny',
        }),
      ).rejects.toMatchObject({
        code: 'CLIENT_SUBMITTAL_WORK_AUTHORIZATION_PRESENT_REQUIRED',
        statusCode: 409,
      });
      // AFTER (non-vacuous): the DENY rolled the tx back — NO slot, NO CLIENT_SUBMITTAL record.
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');
      expect(
        await count('policy_store."PolicyDecisionRecord"', "tenant_id=$1 AND resource='CLIENT_SUBMITTAL'", [t]),
      ).toBe('0');
    });

    it('CSP-2: SAME governed client, work_auth PRESENT → ALLOW, slot consumed, CLIENT_SUBMITTAL provenance written', async () => {
      const t = randomUUID();
      await publishWorkAuthHardDeny(t);
      const { req, sub } = await setupGovernedSubmit(t, 'US_CITIZEN');
      const res = await svc.submitToClient({
        tenant_id: t,
        submittal_id: sub,
        event_id: randomUUID(),
        actor_id: randomUUID(),
        handoff_performed: true,
        delivery_channel: 'manual_vms',
        requestId: 'csp-allow',
      });
      expect(res.state).toBe('submitted_to_client');
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('1');
      const rows = await sql.query(
        `SELECT decision, reason_code, inputs FROM policy_store."PolicyDecisionRecord"
          WHERE tenant_id=$1 AND resource='CLIENT_SUBMITTAL' ORDER BY occurred_at DESC LIMIT 1`,
        [t],
      );
      expect(rows.rows[0].decision).toBe('ALLOW');
      expect(rows.rows[0].reason_code).toBe('CLIENT_SUBMITTAL_ALLOWED_DEFAULT');
      // The PII-free facts ride `derived`; work_authorization_present is now true.
      expect(rows.rows[0].inputs.derived.work_authorization_present).toBe(true);
    });

    // ---- CSP PR-3 + RTR effective-policy: the SUBMIT HOLE is closed -------------
    // Before this fix the submit's RTR readiness came from a DocumentReadinessGate
    // keyed off a DocumentRequirement row; with none materialized the gate returned
    // satisfied=true, so a policy that REQUIRES RTR let a submit through with NO
    // executed RTR (the hole). Now applicability IS the effective policy: rtr_present
    // REQUIRED + no executed RTR → the gate's satisfied=false. That same-authority
    // verdict is the submit's hard document-eligibility gate, so the submit is DENIED
    // (SUBMITTAL_RTR_NOT_EXECUTED) BEFORE slot consumption — the hole is closed at the
    // canonical authority, not patched downstream. Satisfaction (the same-document
    // executed-RTR predicate) is unchanged.
    it('CSP-RTR-1: governed client REQUIRES rtr_present; NO executed RTR → DENY (hole closed), NO slot, NO provenance', async () => {
      const t = randomUUID();
      await publishRtrRequired(clientSubmittalPolicy, { tenant_id: t });
      const { req, sub } = await setupGovernedSubmit(t, 'US_CITIZEN'); // no executed RTR seeded
      await expect(
        svc.submitToClient({
          tenant_id: t,
          submittal_id: sub,
          event_id: randomUUID(),
          actor_id: randomUUID(),
          handoff_performed: true,
          delivery_channel: 'manual_vms',
          requestId: 'csp-rtr-deny',
        }),
      ).rejects.toMatchObject({
        code: 'SUBMITTAL_RTR_NOT_EXECUTED',
        statusCode: 409,
      });
      // AFTER (non-vacuous): the DENY rolled the tx back — NO slot, NO CLIENT_SUBMITTAL record.
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('0');
      expect(
        await count('policy_store."PolicyDecisionRecord"', "tenant_id=$1 AND resource='CLIENT_SUBMITTAL'", [t]),
      ).toBe('0');
    });

    it('CSP-RTR-2: SAME governed client, EXECUTED RTR present for the exact (talent, requisition) → ALLOW, slot consumed', async () => {
      const t = randomUUID();
      await publishRtrRequired(clientSubmittalPolicy, { tenant_id: t });
      const { req, sub, talent } = await setupGovernedSubmit(t, 'US_CITIZEN');
      await seedExecutedRtr(t, req, talent);
      const res = await svc.submitToClient({
        tenant_id: t,
        submittal_id: sub,
        event_id: randomUUID(),
        actor_id: randomUUID(),
        handoff_performed: true,
        delivery_channel: 'manual_vms',
        requestId: 'csp-rtr-allow',
      });
      expect(res.state).toBe('submitted_to_client');
      expect(await count('submittal_policy."SubmittalConsumption"', 'requisition_id=$1', [req])).toBe('1');
      const rows = await sql.query(
        `SELECT decision, inputs FROM policy_store."PolicyDecisionRecord"
          WHERE tenant_id=$1 AND resource='CLIENT_SUBMITTAL' ORDER BY occurred_at DESC LIMIT 1`,
        [t],
      );
      expect(rows.rows[0].decision).toBe('ALLOW');
      expect(rows.rows[0].inputs.derived.rtr_present).toBe(true);
    });
  },
);
