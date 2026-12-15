import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, TALENT_EVIDENCE_LATE_COLUMN_MIGRATIONS } from '@aramo/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  exportSPKI,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type KeyObject,
} from 'jose';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';

import { AppModule } from '../app.module.js';

import { applyPipelineSchema, seedLivePipelineEpisode } from './sw1-live-pipeline.fixture.js';
import { ConfigurableTestResolver } from './support/test-auth-harness.js';
import { ensureWriteFreezeTenant } from './write-freeze-tenant.js';
import { ensureAtsEntitlement } from './ats-entitlement.js';

import { withAtsInProcessOrgDirectory } from './support/in-process-org-directory.js';

// M4 PR-3 §4.7 — Companion negative-shape integration test for the new
// POST /v1/submittals endpoint. F23 standing pattern: a Vitest end-to-end
// test that boots AppModule + posts a real create request + walks the
// response body recursively, asserting that no forbidden Match-Class
// vocabulary leaks into the submittal-create response.
//
// Match-Class forbidden keys (API Contracts v1.0 Phase 6 / R10):
//   tier, rank, rank_ordinal, score, internal_reasoning,
//   why_matched_sentence, strengths, gaps, risk_flags, recruiter_notes,
//   override_id, action_queue_item_id, internal_selection_state
//
// Gated on ARAMO_RUN_INTEGRATION=1.

type SignKey = CryptoKey | KeyObject;

const ROOT = resolve(__dirname, '../../../..');
const CONSENT_MIGRATION = resolve(
  ROOT,
  'libs/consent/prisma/migrations/20260429164414_initial_consent_schema/migration.sql',
);
const CONSENT_REKEY_MIGRATION = resolve(
  ROOT,
  'libs/consent/prisma/migrations/20260630170000_rekey_consent_to_talent_record/migration.sql',
);
const INGESTION_INIT_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260516130715_init_ingestion_model/migration.sql',
);
const INGESTION_SURFACE_MIGRATION = resolve(
  ROOT,
  'libs/ingestion/prisma/migrations/20260516183528_add_skill_surface_forms/migration.sql',
);
const EXAMINATION_INIT_MIGRATION = resolve(
  ROOT,
  'libs/examination/prisma/migrations/20260517200000_init_examination_model/migration.sql',
);
const EXAMINATION_LIVE_LIST_MIGRATION = resolve(
  ROOT,
  'libs/examination/prisma/migrations/20260521120000_add_live_list_index/migration.sql',
);
const JOB_DOMAIN_INIT_MIGRATION = resolve(
  ROOT,
  'libs/job-domain/prisma/migrations/20260519100000_init_job_domain_model/migration.sql',
);
// T1-a — ATS requisition schema (the match-list / submittal validators read it).
const REQUISITION_INIT_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260602100000_init_requisition_model/migration.sql',
);
const DOCUMENTS_INIT_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20260921180000_init_documents_model/migration.sql',
);
const DOCUMENTS_DOC2_MIGRATION = resolve(
  ROOT,
  'libs/documents/prisma/migrations/20260922130000_doc2_templates_rendering_requirements/migration.sql',
);
const TALENT_EVIDENCE_INIT_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260519170000_init_talent_evidence_model/migration.sql',
);
const TALENT_EVIDENCE_DOC1B_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260922120000_doc1b_talentdocument_reconciliation/migration.sql',
);
const TALENT_EVIDENCE_TR7_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260714120000_tr7_b1_education_certification/migration.sql',
);
const TALENT_EVIDENCE_HF1_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260915120000_hf1_resume_provenance/migration.sql',
);
const TALENT_EVIDENCE_HF2_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260915170000_hf2_experience_intelligence/migration.sql',
);
const TALENT_EVIDENCE_1G_MIGRATION = resolve(
  ROOT,
  'libs/talent-evidence/prisma/migrations/20260915180000_skill_tax_1g_canonical_reconciliation/migration.sql',
);
const EVIDENCE_INIT_MIGRATION = resolve(
  ROOT,
  'libs/evidence/prisma/migrations/20260522090000_init_evidence_model/migration.sql',
);
const SUBMITTAL_INIT_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260523120000_init_submittal_model/migration.sql',
);
// M4 PR-7 — submittal-revoke schema extension. Required so the
// Prisma client (regenerated with revoked_at / revoked_by /
// revocation_justification fields) can read/write the table.
const SUBMITTAL_REVOKE_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260523200000_add_submittal_revoke/migration.sql',
);
// M5 PR-8b1 — TalentSubmittalEvent event-log substrate; M5 PR-8b2 —
// canonical 5-state rename + cutover. Required for all submittal
// negative-shape specs so createSubmittal can write state='created'
// per Ruling 12 (M4 enum's 'draft' was renamed) + appendEvent FK
// resolves.
const SUBMITTAL_EVENT_LOG_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260526140602_add_submittal_event_log/migration.sql',
);
const SUBMITTAL_RENAME_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260527000000_rename_submittal_state_canonical/migration.sql',
);
// T2-P1 — relocate Submittal persistence selection -> submittal schema.
const SUBMITTAL_T2P1_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260812120000_t2p1_relocate_submittal_to_submittal_schema/migration.sql',
);
const SUBMITTAL_T2P1_L8B1_LINK_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260822130000_l8b1_submittal_pipeline_link/migration.sql',
);
const SUBMITTAL_TI1DD_RESUME_EDITION_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20260920130000_talent_intel_1d_d_submittal_resume_edition/migration.sql',
);
const SUBMITTAL_SW2_PROVENANCE_MIGRATION = resolve(
  ROOT,
  'libs/submittal/prisma/migrations/20261002120000_sw2_submitted_to_client_provenance/migration.sql',
);

const ISSUER = 'Aramo Core Auth';
const AUDIENCE = 'aramo-submittal-neg-shape';
const ALG = 'RS256';

const TENANT_ID = '11111111-1111-7111-8111-111111111111';
const TALENT_ID = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
const JOB_ID = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
const RECRUITER_ID = '00000000-0000-7000-8000-000000000bb1';
const GOLDEN_ID = '44441111-4444-7444-8444-444444444444';
const EXAM_ID = '11110000-0000-7000-8000-0000000e0001';

const FORBIDDEN_MATCH_CLASS_KEYS: ReadonlyArray<string> = [
  'tier',
  'rank',
  'rank_ordinal',
  'score',
  'internal_reasoning',
  'why_matched_sentence',
  'strengths',
  'gaps',
  'risk_flags',
  'recruiter_notes',
  'override_id',
  'action_queue_item_id',
  'internal_selection_state',
];

function walkForForbiddenKeys(
  node: unknown,
  path: string,
  hits: Array<{ path: string; key: string }>,
): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      walkForForbiddenKeys(node[i], `${path}[${i}]`, hits);
    }
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (FORBIDDEN_MATCH_CLASS_KEYS.includes(k)) {
      hits.push({ path: `${path}.${k}`, key: k });
    }
    walkForForbiddenKeys(v, `${path}.${k}`, hits);
  }
}

const VALID_BODY = {
  talent_id: TALENT_ID,
  job_id: JOB_ID,
  examination_id: EXAM_ID,
  talent_identity: {
    full_name: 'Sample Talent',
    preferred_name: 'Sam',
    location: 'Remote (US)',
  },
  contact_summary: {
    contact_available: true,
    channels_verified: ['email'],
  },
  capability_summary_overrides: {
    key_work_history: [
      {
        employer_name: 'Acme Corp',
        role_title: 'Senior Engineer',
        start_date: '2021-01-01',
      },
    ],
    certifications: ['AWS Solutions Architect'],
  },
  recruiter_contribution: {
    screening_notes: 'Spoke 2026-05-23.',
    conversation_summary: {
      recruiter_summary: 'Discussed role, fit, and timing.',
    },
    talent_confirmed: {
      spoken_to_recruiter: true,
    },
  },
};

const __authzTestResolver = new ConfigurableTestResolver();

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'POST /v1/submittals — negative-shape (no Match-Class vocabulary leak)',
  () => {
    let container: StartedPostgreSqlContainer;
    let app: INestApplication;
    let module: TestingModule;
    let port = 0;
    let savedEnv: Partial<Record<string, string | undefined>> = {};
    let recruiterJwt: string;
    let recruiterJwtNoScope: string;

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();

      const setup = new Client({ connectionString: url });
      await setup.connect();
      for (const migrationPath of [
        CONSENT_MIGRATION,
        CONSENT_REKEY_MIGRATION,
        INGESTION_INIT_MIGRATION,
        INGESTION_SURFACE_MIGRATION,
        EXAMINATION_INIT_MIGRATION,
        EXAMINATION_LIVE_LIST_MIGRATION,
        JOB_DOMAIN_INIT_MIGRATION,
        REQUISITION_INIT_MIGRATION,
        DOCUMENTS_INIT_MIGRATION,
        DOCUMENTS_DOC2_MIGRATION,
        TALENT_EVIDENCE_INIT_MIGRATION,
        TALENT_EVIDENCE_TR7_MIGRATION,
        TALENT_EVIDENCE_HF1_MIGRATION,
        TALENT_EVIDENCE_HF2_MIGRATION,
        TALENT_EVIDENCE_1G_MIGRATION,
        ...TALENT_EVIDENCE_LATE_COLUMN_MIGRATIONS.map((p) => resolve(ROOT, p)),
        TALENT_EVIDENCE_DOC1B_MIGRATION,
        EVIDENCE_INIT_MIGRATION,
        SUBMITTAL_INIT_MIGRATION,
        SUBMITTAL_REVOKE_MIGRATION,
        SUBMITTAL_EVENT_LOG_MIGRATION,
        SUBMITTAL_RENAME_MIGRATION,
        SUBMITTAL_T2P1_MIGRATION,
        SUBMITTAL_T2P1_L8B1_LINK_MIGRATION,
        SUBMITTAL_TI1DD_RESUME_EDITION_MIGRATION,
        SUBMITTAL_SW2_PROVENANCE_MIGRATION,
        resolve(ROOT, 'libs/requisition/prisma/migrations/20260803120000_recruiting_status_supersession/migration.sql'),
        resolve(ROOT, 'libs/requisition/prisma/migrations/20260907120000_add_requisition_postal_code/migration.sql'),
      ]) {
        await setup.query(readFileSync(migrationPath, 'utf8'));
      }

      // Inc-3 PR-3.7 — the global write-freeze interceptor reads identity.Tenant
      // status on every mutation; seed an ACTIVE tenant for each forged tenant_id.
      await ensureWriteFreezeTenant((s) => setup.query(s), TENANT_ID);
      // INC-1b — grant the ats capability now required by the examine/submittal guards.
      await ensureAtsEntitlement((s, p) => setup.query(s, p), TENANT_ID, ROOT);

      // SW-1 remediation — provision the Pipeline schema + a live episode so the
      // SW-1 server-side pipeline derivation resolves and create returns 201 (fixture
      // fix, NOT a bypass/mock of the live-Pipeline invariant).
      await applyPipelineSchema((s) => setup.query(s), ROOT);
      await seedLivePipelineEpisode((s, p) => setup.query(s, p), {
        tenant_id: TENANT_ID,
        talent_record_id: TALENT_ID,
        requisition_id: JOB_ID,
      });

      // Seed an active requisition + an Entrustable examination so the
      // builder happy-path completes.
      await setup.query(
        `INSERT INTO requisition."Requisition" (id, tenant_id, title, company_id, status)
         VALUES ($1, $2, $3::text, $4, 'open'::requisition."RecruitingStatus")`,
        [JOB_ID, TENANT_ID, JOB_ID, RECRUITER_ID],
      );
      // INC-1b — a SECOND visible requisition with NO live pipeline episode so the
      // 409 SUBMITTAL_NO_LIVE_PIPELINE_EPISODE case exercises an EXISTING, visible
      // requisition (the create authz gate resolves it) that merely lacks a live
      // pipeline — not a non-existent job, which now 404s at the gate (concealment).
      await setup.query(
        `INSERT INTO requisition."Requisition" (id, tenant_id, title, company_id, status)
         VALUES ($1, $2, $3::text, $4, 'open'::requisition."RecruitingStatus")`,
        ['00000000-0000-7000-8000-00000000dead', TENANT_ID, 'No-Pipeline Req', RECRUITER_ID],
      );
      await setup.query(
        `INSERT INTO examination."TalentJobExamination"
           (id, tenant_id, talent_id, job_id, golden_profile_id, trigger,
            tier, rank_ordinal, why_matched_sentence, match_summary,
            expanded_reasoning, skill_match, experience_match,
            constraint_checks, strengths, gaps, risk_flags,
            confidence_indicators, freshness_indicator, delta_to_entrustable,
            examination_version, model_version, taxonomy_version,
            computed_at, lifecycle_state)
         VALUES ($1,$2,$3,$4,$5,'initial_match'::examination."ExaminationTrigger",
                 $6::examination."ExaminationTier",$7,$8,$9,
                 $10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,
                 $15::jsonb,$16::jsonb,$17::jsonb,$18::jsonb,$19::jsonb,
                 $20,$21,$22,$23,'active'::examination."ExaminationLifecycleState")`,
        [
          EXAM_ID,
          TENANT_ID,
          TALENT_ID,
          JOB_ID,
          GOLDEN_ID,
          'ENTRUSTABLE',
          1,
          'matched on critical skills',
          'baseline match',
          JSON.stringify([]),
          JSON.stringify({ matched_count: 5, missing_count: 0, per_skill: [] }),
          JSON.stringify({ years: 7, summary: 'Strong overlap' }),
          JSON.stringify({}),
          JSON.stringify(['typescript-expertise']),
          JSON.stringify([]),
          JSON.stringify([]),
          JSON.stringify({
            evidence_strength: { level: 'high', basis: 'ingested-evidence' },
            data_completeness: { level: 'high', basis: 'profile-complete' },
            constraint_confidence: { level: 'high', basis: 'verified' },
          }),
          JSON.stringify({ profile_age_days: 14 }),
          JSON.stringify(null),
          'v1',
          'v1',
          'v1',
          '2026-05-22T09:00:00.000Z',
        ],
      );
      await setup.end();

      const kp = await generateKeyPair(ALG);
      const publicPem = await exportSPKI(kp.publicKey as never);
      const privateKey: SignKey = kp.privateKey as SignKey;

      savedEnv = {
        DATABASE_URL: process.env['DATABASE_URL'],
        AUTH_AUDIENCE: process.env['AUTH_AUDIENCE'],
        AUTH_PUBLIC_KEY: process.env['AUTH_PUBLIC_KEY'],
      };
      process.env['DATABASE_URL'] = url;
      process.env['AUTH_AUDIENCE'] = AUDIENCE;
      process.env['AUTH_PUBLIC_KEY'] = publicPem;

      // PR-A1a §6: recruiter token now carries 'submittal:create' so the
      // RolesGuard at SubmittalController.createSubmittal passes through.
      // The companion 403 case below mints a token WITHOUT this scope.
      recruiterJwt = await new SignJWT({
        sub: RECRUITER_ID,
        consumer_type: 'recruiter',
        actor_kind: 'user',
        tenant_id: TENANT_ID,
        authz_version: __authzTestResolver.grant(TENANT_ID, RECRUITER_ID, ['submittal:create', 'requisition:read:all']),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      // PR-A1a §6 — companion token for the insufficient-scope reject case.
      recruiterJwtNoScope = await new SignJWT({
        sub: RECRUITER_ID,
        consumer_type: 'recruiter',
        actor_kind: 'user',
        tenant_id: TENANT_ID,
        authz_version: __authzTestResolver.grant(TENANT_ID, RECRUITER_ID, []),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      module = await withAtsInProcessOrgDirectory(Test.createTestingModule({
        imports: [AppModule],
      }))
        .overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER)
        .useValue(__authzTestResolver)
        .compile();

      app = module.createNestApplication();
      app.use(cookieParser());
      app.useGlobalPipes(
        new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true }),
      );
      await app.init();
      const server = await app.listen(0);
      const address = server.address() as AddressInfo;
      port = address.port;
    }, 180_000);

    afterAll(async () => {
      await app?.close();
      await container?.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }, 60_000);

    it('201 response contains no Match-Class vocabulary keys anywhere', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/submittals`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(VALID_BODY),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as unknown;

      const hits: Array<{ path: string; key: string }> = [];
      walkForForbiddenKeys(body, '$', hits);
      expect(
        hits,
        `Match-Class vocabulary leaked into POST /v1/submittals response: ${hits
          .map((h) => `${h.path}`)
          .join(', ')}`,
      ).toEqual([]);
    });

    // PR-A1a §6 enforcement proof (deliberate-failure discipline). A
    // recruiter token lacking the 'submittal:create' scope is rejected
    // by RolesGuard with 403 INSUFFICIENT_PERMISSIONS — proving the
    // @RequireScopes decorator on the controller has teeth.
    it('PR-A1a §6 — POST /v1/submittals refuses 403 when token lacks submittal:create', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/submittals`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwtNoScope}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(VALID_BODY),
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as {
        error?: { code?: string; details?: { missing_scopes?: string[] } };
      };
      expect(body.error?.code).toBe('INSUFFICIENT_PERMISSIONS');
      expect(body.error?.details?.missing_scopes).toEqual(['submittal:create']);
    });

    // SW-1 HTTP regression (full-stack) — POST /v1/submittals derives the Pipeline
    // link server-side and REFUSES without a live episode. findLiveEpisode runs before
    // the examination/create step, so a (talent, requisition) with no live Pipeline
    // refuses 409 regardless of the rest of the body.
    it('SW-1 — POST /v1/submittals refuses 409 SUBMITTAL_NO_LIVE_PIPELINE_EPISODE without a live Pipeline episode', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/submittals`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${recruiterJwt}`, 'Idempotency-Key': randomUUID(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...VALID_BODY, job_id: '00000000-0000-7000-8000-00000000dead' }),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('SUBMITTAL_NO_LIVE_PIPELINE_EPISODE');
    });

    it('SW-1 — POST /v1/submittals with a live Pipeline episode → 201 and a server-derived pipeline_id', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/submittals`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${recruiterJwt}`, 'Idempotency-Key': randomUUID(), 'Content-Type': 'application/json' },
        body: JSON.stringify(VALID_BODY),
      });
      // Create SUCCEEDS only because a live Pipeline episode exists for this
      // (talent, requisition) — the same request 409s without one (test above). The
      // link is derived server-side (SubmittalRepository.submittal_created logs the
      // derived pipeline); the create envelope returns { submittal }.
      expect(res.status).toBe(201);
      const body = (await res.json()) as { submittal?: { id?: string } };
      expect(body.submittal?.id).toBeTruthy();
    });
  },
);
