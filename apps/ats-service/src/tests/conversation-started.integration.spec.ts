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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  exportSPKI,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type KeyObject,
} from 'jose';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';

import { AppModule } from '../app.module.js';

import { ConfigurableTestResolver } from './support/test-auth-harness.js';
import {
  applyTalentRecordMigrations,
  seedTalentRecord,
} from './talent-record-fixtures.js';
import { ensureWriteFreezeTenant } from './write-freeze-tenant.js';
import { withAtsOrgContractFake } from './support/org-contract-fake.js';

// HF-AUTH-1 — compact tokens carry no scopes; guard resolves via this resolver.
const __authzTestResolver = new ConfigurableTestResolver();

// M5 PR-8a §4.12 — POST /v1/selections/{id}/conversation HTTP integration.
//
// Coverage (8 tests; SMALLER than PR-7's 11 because no cross-event
// reference refusal sub-paths per Ruling 3):
//   - happy: responded → in_conversation + 2 events + payload conformance
//     (2 required fields).
//   - SELECTION_STATE_INVALID 422 (engaged): seed engaged, POST → 422,
//     state UNCHANGED + 0 events.
//   - SELECTION_STATE_INVALID 422 (awaiting_response).
//   - SELECTION_STATE_INVALID 422 (in_conversation): natural-key dedup;
//     state UNCHANGED + 0 events; details.from_state='in_conversation',
//     details.to_state='in_conversation'.
//   - NOT_FOUND 404: nonexistent selection_id.
//   - INSUFFICIENT_PERMISSIONS 403: portal JWT.
//   - Tenant isolation: cross-tenant POST → 404 NOT_FOUND.
//   - Idempotency-Key replay: same key + same body → identical response.

type SignKey = CryptoKey | KeyObject;

const ROOT = resolve(__dirname, '../../../..');
const M = (p: string): string => resolve(ROOT, p);
const MIGRATIONS = [
  M('libs/consent/prisma/migrations/20260429164414_initial_consent_schema/migration.sql'),
  M('libs/consent/prisma/migrations/20260630170000_rekey_consent_to_talent_record/migration.sql'),
  M('libs/ingestion/prisma/migrations/20260516130715_init_ingestion_model/migration.sql'),
  M('libs/ingestion/prisma/migrations/20260516183528_add_skill_surface_forms/migration.sql'),
  M('libs/examination/prisma/migrations/20260517200000_init_examination_model/migration.sql'),
  M('libs/examination/prisma/migrations/20260521120000_add_live_list_index/migration.sql'),
  M('libs/job-domain/prisma/migrations/20260519100000_init_job_domain_model/migration.sql'),
  M('libs/requisition/prisma/migrations/20260602100000_init_requisition_model/migration.sql'),
  M('libs/requisition/prisma/migrations/20260803120000_recruiting_status_supersession/migration.sql'),
  M('libs/requisition/prisma/migrations/20260907120000_add_requisition_postal_code/migration.sql'),
  M('libs/documents/prisma/migrations/20260921180000_init_documents_model/migration.sql'),
  M('libs/documents/prisma/migrations/20260922130000_doc2_templates_rendering_requirements/migration.sql'),
  M('libs/talent-evidence/prisma/migrations/20260519170000_init_talent_evidence_model/migration.sql'),
  M('libs/talent-evidence/prisma/migrations/20260922120000_doc1b_talentdocument_reconciliation/migration.sql'),
  M('libs/talent-evidence/prisma/migrations/20260714120000_tr7_b1_education_certification/migration.sql'),
  M('libs/talent-evidence/prisma/migrations/20260915120000_hf1_resume_provenance/migration.sql'),
  M('libs/talent-evidence/prisma/migrations/20260915170000_hf2_experience_intelligence/migration.sql'),
  M('libs/talent-evidence/prisma/migrations/20260915180000_skill_tax_1g_canonical_reconciliation/migration.sql'),
  ...TALENT_EVIDENCE_LATE_COLUMN_MIGRATIONS.map(M),
  M('libs/evidence/prisma/migrations/20260522090000_init_evidence_model/migration.sql'),
  M('libs/submittal/prisma/migrations/20260523120000_init_submittal_model/migration.sql'),
  M('libs/submittal/prisma/migrations/20260523200000_add_submittal_revoke/migration.sql'),
  M('libs/selection/prisma/migrations/20260525120000_init_selection_model/migration.sql'),
  // M6 PR-2 §3 — selection + submittal OutboxEvent migrations required
  // because state-transition write methods now emit an in-tx outbox row.
  // Outreach Draft/Preview Amendment v1.1 §3 — the outreach_drafted enum value.
  M('libs/submittal/prisma/migrations/20260531000000_add_outbox_event/migration.sql'),
  M('libs/submittal/prisma/migrations/20260812120000_t2p1_relocate_submittal_to_submittal_schema/migration.sql'),
  M('libs/submittal/prisma/migrations/20260822130000_l8b1_submittal_pipeline_link/migration.sql'),
  M('libs/submittal/prisma/migrations/20260920130000_talent_intel_1d_d_submittal_resume_edition/migration.sql'),
  M('libs/submittal/prisma/migrations/20261002120000_sw2_submitted_to_client_provenance/migration.sql'),
  M('libs/ai-draft/prisma/migrations/20260525170000_init/migration.sql'),
  // PR-A1c §4 — metering schema required (in-tx UsageEvent INSERT).
  M('libs/metering/prisma/migrations/20260601150000_init_metering_model/migration.sql'),
  // COMMERCE-OWNER-1 S5/S7 — the ATS usage outbox the metering sites now write (recordAtsUsage).
  M('libs/usage-outbox/prisma/migrations/20261216200000_ats_usage_outbox/migration.sql'),
];

const ISSUER = 'Aramo Core Auth';
const AUDIENCE = 'aramo-conversation-started-integration';
const ALG = 'RS256';

const TENANT_A = '11111111-1111-7111-8111-111111111111';
const TENANT_B = '22222222-2222-7222-8222-222222222222';
const TALENT_A = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
const RECRUITER_A = '00000000-0000-7000-8000-000000000bb1';
const JOB_ID = 'eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee';
const REQ_A = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
const CONVERSATION_STARTED_AT = '2026-05-25T12:00:00.000Z';

function splitDdl(sql: string): string[] {
  const out: string[] = [];
  let current = '';
  let inDollar = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (sql.startsWith('$$', i)) {
      inDollar = !inDollar;
      current += '$$';
      i += 1;
      continue;
    }
    if (ch === ';' && !inDollar) {
      out.push(current);
      current = '';
    } else current += ch;
  }
  if (current.trim().length > 0) out.push(current);
  return out;
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'POST /v1/selections/{id}/conversation — HTTP integration (real Postgres 17)',
  () => {
    let container: StartedPostgreSqlContainer;
    let app: INestApplication;
    let module: TestingModule;
    let port = 0;
    let savedEnv: Partial<Record<string, string | undefined>> = {};
    let recruiterJwt: string;
    let portalJwt: string;
    let setup: Client;

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      setup = new Client({ connectionString: url });
      await setup.connect();
      for (const p of MIGRATIONS) {
        for (const stmt of splitDdl(readFileSync(p, 'utf8'))) {
          const t = stmt.trim();
          if (t.length === 0) continue;
          await setup.query(t);
        }
      }

      // Inc-3 PR-3.7 — the global write-freeze interceptor reads the tenant status (org-service contract)
      // on every mutation; seed an ACTIVE tenant (fake org-service) for each forged tenant_id.
      await ensureWriteFreezeTenant(TENANT_A);
      await ensureWriteFreezeTenant(TENANT_B);
      // 4e-selection-key — TalentRecord substrate (selection.talent_id).
      await applyTalentRecordMigrations(setup);
      await seedTalentRecord(setup, { id: TALENT_A, tenant_id: TENANT_A });
      await setup.query(
        `INSERT INTO job_domain."Job" (id, tenant_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
        [JOB_ID, TENANT_A],
      );
      await setup.query(
        `INSERT INTO requisition."Requisition" (id, tenant_id, title, company_id, status)
         VALUES ($1, $2, $3::text, $4, 'open'::requisition."RecruitingStatus")`,
        [REQ_A, TENANT_A, JOB_ID, RECRUITER_A],
      );
      // M5 PR-9b — full SCOPE_DEPENDENCY_CHAIN so /outreach Step 5.5
      // returns 'allowed' (resolver throws 422 INVALID_SCOPE_COMBINATION
      // when contacting checked without profile_storage + matching).
      for (const [n, scope] of [
        ['86', 'profile_storage'],
        ['87', 'matching'],
        ['88', 'contacting'],
      ] as const) {
        await setup.query(
          `INSERT INTO consent."TalentConsentEvent"
             (id, talent_record_id, tenant_id, scope, action, captured_by_actor_id,
              captured_method, consent_version, occurred_at, created_at)
           VALUES ($1, $2, $3, $4, 'granted', $5,
                   'recruiter_capture', 'v1', NOW(), NOW())`,
          [
            `00000000-0000-7000-8000-ffff0c0000${n}`,
            TALENT_A,
            TENANT_A,
            scope,
            RECRUITER_A,
          ],
        );
      }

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

      recruiterJwt = await new SignJWT({
        sub: RECRUITER_A,
        consumer_type: 'recruiter',
        actor_kind: 'user',
        tenant_id: TENANT_A,
        // R7 BE-prereq: selection endpoints now scope-gated +
        // D4b-composed. requisition:read:all bypasses the D4b
        // visibility check so the happy-path tests proceed.
        authz_version: __authzTestResolver.grant(TENANT_A, RECRUITER_A, ['selection:read', 'selection:write', 'selection:outreach', 'requisition:read:all']),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      portalJwt = await new SignJWT({
        sub: TALENT_A,
        consumer_type: 'portal',
        actor_kind: 'user',
        tenant_id: TENANT_A,
        authz_version: __authzTestResolver.grant(TENANT_A, TALENT_A, []),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      const mockDraftProvider = {
        generate: async (): Promise<{
          completion: string;
          model_used: string;
          input_tokens: number;
          output_tokens: number;
          provider_request_id: string;
        }> => ({
          completion: 'mocked draft for conversation-started integration test.',
          model_used: 'claude-sonnet-mock',
          input_tokens: 10,
          output_tokens: 20,
          provider_request_id: 'mock',
        }),
      };
      const mockDeliveryProvider = {
        deliver: async (): Promise<{
          delivered: true;
          delivered_at: Date;
          delivery_id: string;
          delivery_channel: 'email';
        }> => ({
          delivered: true,
          delivered_at: new Date('2026-05-25T10:01:00.000Z'),
          delivery_id: '00000000-0000-7000-8000-fffd0d000006',
          delivery_channel: 'email',
        }),
      };

      module = await withAtsOrgContractFake(Test.createTestingModule({ imports: [AppModule] }))
        .overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER)
        .useValue(__authzTestResolver)
        .overrideProvider('DRAFT_PROVIDER_TOKEN')
        .useValue(mockDraftProvider)
        .overrideProvider('DELIVERY_PROVIDER_TOKEN')
        .useValue(mockDeliveryProvider)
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
    }, 240_000);

    afterAll(async () => {
      await app?.close();
      await setup?.end();
      await container?.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }, 60_000);

    beforeEach(async () => {
      await setup.query('TRUNCATE TABLE selection."TalentSelectionEvent" CASCADE');
      await setup.query('TRUNCATE TABLE selection."TalentSelection" CASCADE');
      await setup.query('TRUNCATE TABLE consent."IdempotencyKey" CASCADE');
    });

    async function createAndAdvanceToResponded(): Promise<string> {
      const createRes = await fetch(`http://127.0.0.1:${port}/v1/selections`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ talent_id: TALENT_A, requisition_id: REQ_A }),
      });
      expect(createRes.status).toBe(201);
      const createBody = (await createRes.json()) as { selection: { id: string } };
      const selectionId = createBody.selection.id;
      const transition = async (to_state: string): Promise<void> => {
        const r = await fetch(`http://127.0.0.1:${port}/v1/selections/${selectionId}/transitions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${recruiterJwt}`,
            'Idempotency-Key': randomUUID(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ to_state, event_id: randomUUID() }),
        });
        expect(r.status).toBe(200);
      };
      await transition('evaluated');
      await transition('engaged');
      // Outreach Draft/Preview split: DRAFT then SEND.
      const draftRes = await fetch(
        `http://127.0.0.1:${port}/v1/selections/${selectionId}/outreach/draft`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${recruiterJwt}`,
            'Idempotency-Key': randomUUID(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Reach out.' }),
        },
      );
      expect(draftRes.status).toBe(200);
      const draftEventId = ((await draftRes.json()) as { draft_event_id: string }).draft_event_id;
      const outreachRes = await fetch(
        `http://127.0.0.1:${port}/v1/selections/${selectionId}/outreach/send`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${recruiterJwt}`,
            'Idempotency-Key': randomUUID(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ draft_event_id: draftEventId, final_text: 'Reach out.' }),
        },
      );
      expect(outreachRes.status).toBe(200);
      const outreachBody = (await outreachRes.json()) as { outreach_event: { id: string } };
      const responseRes = await fetch(`http://127.0.0.1:${port}/v1/selections/${selectionId}/response`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          response_received_at: '2026-05-25T11:00:00.000Z',
          outreach_event_ref_id: outreachBody.outreach_event.id,
        }),
      });
      expect(responseRes.status).toBe(200);
      return selectionId;
    }

    async function countEvents(selectionId: string): Promise<number> {
      const r = await setup.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM selection."TalentSelectionEvent"
         WHERE selection_id = $1::uuid`,
        [selectionId],
      );
      return Number(r.rows[0]?.count ?? 0);
    }

    async function readSelectionState(selectionId: string): Promise<string> {
      const r = await setup.query<{ state: string }>(
        `SELECT state::text AS state FROM selection."TalentSelection" WHERE id = $1::uuid`,
        [selectionId],
      );
      return r.rows[0]?.state ?? '';
    }

    it('happy path: 200 + state in_conversation + 2 new events + payload conformance (2 fields)', { timeout: 90_000 }, async () => {
      const selectionId = await createAndAdvanceToResponded();
      const eventsBefore = await countEvents(selectionId);
      const res = await fetch(`http://127.0.0.1:${port}/v1/selections/${selectionId}/conversation`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          conversation_started_at: CONVERSATION_STARTED_AT,
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        selection: { state: string };
        conversation_event: { event_type: string; event_payload: Record<string, unknown> };
      };
      expect(body.selection.state).toBe('in_conversation');
      expect(body.conversation_event.event_type).toBe('conversation_started');
      const payload = body.conversation_event.event_payload;
      expect(payload['conversation_started_at']).toBe(CONVERSATION_STARTED_AT);
      expect(typeof payload['recorded_by_user_id']).toBe('string');
      expect(Object.keys(payload)).toHaveLength(2);
      // transition_event NOT projected.
      expect((body as Record<string, unknown>)['transition_event']).toBeUndefined();
      const eventsAfter = await countEvents(selectionId);
      expect(eventsAfter - eventsBefore).toBe(2);
    });

    it('SELECTION_STATE_INVALID 422 when selection in engaged state; state UNCHANGED + 0 events appended', { timeout: 60_000 }, async () => {
      const createRes = await fetch(`http://127.0.0.1:${port}/v1/selections`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ talent_id: TALENT_A, requisition_id: REQ_A }),
      });
      const createBody = (await createRes.json()) as { selection: { id: string } };
      const id = createBody.selection.id;
      const transition = async (to_state: string): Promise<void> => {
        const r = await fetch(`http://127.0.0.1:${port}/v1/selections/${id}/transitions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${recruiterJwt}`,
            'Idempotency-Key': randomUUID(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ to_state, event_id: randomUUID() }),
        });
        expect(r.status).toBe(200);
      };
      await transition('evaluated');
      await transition('engaged');
      const stateBefore = await readSelectionState(id);
      const eventsBefore = await countEvents(id);
      const res = await fetch(`http://127.0.0.1:${port}/v1/selections/${id}/conversation`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ conversation_started_at: CONVERSATION_STARTED_AT }),
      });
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error: { code: string; details: Record<string, unknown> } };
      expect(body.error?.code).toBe('SELECTION_STATE_INVALID');
      expect(body.error?.details?.['from_state']).toBe('engaged');
      expect(body.error?.details?.['to_state']).toBe('in_conversation');
      expect(await readSelectionState(id)).toBe(stateBefore);
      expect(await countEvents(id)).toBe(eventsBefore);
    });

    it('SELECTION_STATE_INVALID 422 when selection in awaiting_response state; state UNCHANGED + 0 events appended', { timeout: 60_000 }, async () => {
      // Drive to awaiting_response via /outreach.
      const createRes = await fetch(`http://127.0.0.1:${port}/v1/selections`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ talent_id: TALENT_A, requisition_id: REQ_A }),
      });
      const createBody = (await createRes.json()) as { selection: { id: string } };
      const id = createBody.selection.id;
      const transition = async (to_state: string): Promise<void> => {
        const r = await fetch(`http://127.0.0.1:${port}/v1/selections/${id}/transitions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${recruiterJwt}`,
            'Idempotency-Key': randomUUID(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ to_state, event_id: randomUUID() }),
        });
        expect(r.status).toBe(200);
      };
      await transition('evaluated');
      await transition('engaged');
      // Outreach Draft/Preview split: DRAFT then SEND to reach awaiting_response.
      const draftRes2 = await fetch(
        `http://127.0.0.1:${port}/v1/selections/${id}/outreach/draft`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${recruiterJwt}`,
            'Idempotency-Key': randomUUID(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Reach out.' }),
        },
      );
      expect(draftRes2.status).toBe(200);
      const draftEventId2 = ((await draftRes2.json()) as { draft_event_id: string }).draft_event_id;
      const outreachRes = await fetch(
        `http://127.0.0.1:${port}/v1/selections/${id}/outreach/send`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${recruiterJwt}`,
            'Idempotency-Key': randomUUID(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ draft_event_id: draftEventId2, final_text: 'Reach out.' }),
        },
      );
      expect(outreachRes.status).toBe(200);
      const stateBefore = await readSelectionState(id);
      const eventsBefore = await countEvents(id);
      const res = await fetch(`http://127.0.0.1:${port}/v1/selections/${id}/conversation`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ conversation_started_at: CONVERSATION_STARTED_AT }),
      });
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error: { code: string; details: Record<string, unknown> } };
      expect(body.error?.code).toBe('SELECTION_STATE_INVALID');
      expect(body.error?.details?.['from_state']).toBe('awaiting_response');
      expect(body.error?.details?.['to_state']).toBe('in_conversation');
      expect(await readSelectionState(id)).toBe(stateBefore);
      expect(await countEvents(id)).toBe(eventsBefore);
    });

    it('SELECTION_STATE_INVALID 422 natural-key dedup: selection already in in_conversation → 422 with from=in_conversation,to=in_conversation', { timeout: 120_000 }, async () => {
      const id = await createAndAdvanceToResponded();
      // First conversation-started: advances to in_conversation.
      const first = await fetch(`http://127.0.0.1:${port}/v1/selections/${id}/conversation`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ conversation_started_at: CONVERSATION_STARTED_AT }),
      });
      expect(first.status).toBe(200);
      expect(await readSelectionState(id)).toBe('in_conversation');
      const stateBefore = await readSelectionState(id);
      const eventsBefore = await countEvents(id);
      // Second conversation-started — fresh key, fresh body — refused by
      // canTransition (in_conversation → in_conversation absent from
      // matrix).
      const second = await fetch(`http://127.0.0.1:${port}/v1/selections/${id}/conversation`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ conversation_started_at: '2026-05-25T13:00:00.000Z' }),
      });
      expect(second.status).toBe(422);
      const body = (await second.json()) as { error: { code: string; details: Record<string, unknown> } };
      expect(body.error?.code).toBe('SELECTION_STATE_INVALID');
      expect(body.error?.details?.['from_state']).toBe('in_conversation');
      expect(body.error?.details?.['to_state']).toBe('in_conversation');
      expect(await readSelectionState(id)).toBe(stateBefore);
      expect(await countEvents(id)).toBe(eventsBefore);
    });

    it('NOT_FOUND 404 when selection does not exist', { timeout: 30_000 }, async () => {
      const res = await fetch(
        `http://127.0.0.1:${port}/v1/selections/99999999-9999-7999-8999-999999999111/conversation`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${recruiterJwt}`,
            'Idempotency-Key': randomUUID(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ conversation_started_at: CONVERSATION_STARTED_AT }),
        },
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error?.code).toBe('NOT_FOUND');
    });

    it('INSUFFICIENT_PERMISSIONS 403 with portal JWT', { timeout: 30_000 }, async () => {
      const res = await fetch(
        `http://127.0.0.1:${port}/v1/selections/99999999-9999-7999-8999-999999999222/conversation`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${portalJwt}`,
            'Idempotency-Key': randomUUID(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ conversation_started_at: CONVERSATION_STARTED_AT }),
        },
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error?.code).toBe('INSUFFICIENT_PERMISSIONS');
    });

    it('tenant isolation: selection seeded under tenant B; tenant A POST → 404 NOT_FOUND', { timeout: 60_000 }, async () => {
      // Seed an selection under TENANT_B in responded state (raw insert
      // bypasses cross-schema validators; this is the canonical pattern
      // used by the response-received integration's cross-tenant test).
      const ghostSelectionId = '00000000-0000-7000-8000-bbbb00000c11';
      await setup.query(
        `INSERT INTO selection."TalentSelection"
           (id, tenant_id, talent_id, requisition_id, examination_id, state, created_at)
         VALUES ($1, $2, $3, $4, NULL, 'responded'::selection."SelectionState", NOW())`,
        [ghostSelectionId, TENANT_B, TALENT_A, REQ_A],
      );
      // Tenant A recruiter posts at the tenant-B selection_id — repository
      // findByTenantAndId returns null because tenant_id scope mismatches.
      const res = await fetch(`http://127.0.0.1:${port}/v1/selections/${ghostSelectionId}/conversation`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ conversation_started_at: CONVERSATION_STARTED_AT }),
      });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error?.code).toBe('NOT_FOUND');
    });

    it('idempotency replay: same key + same body returns identical response', { timeout: 120_000 }, async () => {
      const id = await createAndAdvanceToResponded();
      const key = randomUUID();
      const body = JSON.stringify({ conversation_started_at: CONVERSATION_STARTED_AT });
      const first = await fetch(`http://127.0.0.1:${port}/v1/selections/${id}/conversation`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': key,
          'Content-Type': 'application/json',
        },
        body,
      });
      expect(first.status).toBe(200);
      const firstBody = await first.json();
      const second = await fetch(`http://127.0.0.1:${port}/v1/selections/${id}/conversation`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': key,
          'Content-Type': 'application/json',
        },
        body,
      });
      expect(second.status).toBe(200);
      const secondBody = await second.json();
      expect(secondBody).toEqual(firstBody);
    });
  },
);
