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

import { ConfigurableTestResolver } from './support/test-auth-harness.js';
import {
  applyTalentRecordMigrations,
  seedTalentRecord,
} from './talent-record-fixtures.js';
import { ensureWriteFreezeTenant } from './write-freeze-tenant.js';
import { withAtsOrgContractFake } from './support/org-contract-fake.js';

// M5 PR-4 §4.10 — negative-shape integration test for POST
// /v1/selections/{id}/transitions. F23 standing pattern.
//
// Note: this spec exercises a state-transition response which carries
// the `outreach_sent` event-type vocabulary in event payloads — covered
// by scripts/verify-vocabulary.sh TIER2_EXCLUDES + eslint.config.mjs
// no-restricted-syntax exemption per M5 PR-4 §4.13.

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
  // because the happy-path assertion(s) reach the state-transition method
  // which now emits an in-tx outbox row.
  M('libs/submittal/prisma/migrations/20260531000000_add_outbox_event/migration.sql'),
  M('libs/submittal/prisma/migrations/20260812120000_t2p1_relocate_submittal_to_submittal_schema/migration.sql'),
  M('libs/submittal/prisma/migrations/20260822130000_l8b1_submittal_pipeline_link/migration.sql'),
  M('libs/submittal/prisma/migrations/20260920130000_talent_intel_1d_d_submittal_resume_edition/migration.sql'),
  M('libs/submittal/prisma/migrations/20261002120000_sw2_submitted_to_client_provenance/migration.sql'),
  // PR-A1c §4 — metering schema required (in-tx UsageEvent INSERT).
  M('libs/metering/prisma/migrations/20260601150000_init_metering_model/migration.sql'),
  // COMMERCE-OWNER-1 S5/S7 — the ATS usage outbox the metering sites now write (recordAtsUsage).
  M('libs/usage-outbox/prisma/migrations/20261216200000_ats_usage_outbox/migration.sql'),
];

const ISSUER = 'Aramo Core Auth';
const AUDIENCE = 'aramo-selection-transition-neg-shape';
const ALG = 'RS256';
const TENANT_ID = '11111111-1111-7111-8111-111111111111';
const TALENT_ID = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
const RECRUITER_ID = '00000000-0000-7000-8000-000000000bb1';
const REQ_ID = 'cccccccc-cccc-7ccc-8ccc-cccccccccccc';
const JOB_ID = 'eeeeeeee-eeee-7eee-8eee-eeeeeeeeeeee';

const FORBIDDEN_MATCH_CLASS_KEYS: ReadonlyArray<string> = [
  'tier', 'rank', 'rank_ordinal', 'score', 'internal_reasoning',
  'why_matched_sentence', 'strengths', 'gaps', 'risk_flags',
  'recruiter_notes', 'override_id', 'action_queue_item_id',
  'internal_selection_state',
];

function walk(node: unknown, path: string, hits: Array<{ path: string; key: string }>): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walk(node[i], `${path}[${i}]`, hits);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (FORBIDDEN_MATCH_CLASS_KEYS.includes(k)) hits.push({ path: `${path}.${k}`, key: k });
    walk(v, `${path}.${k}`, hits);
  }
}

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

const __authzTestResolver = new ConfigurableTestResolver();

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'POST /v1/selections/{id}/transitions — negative-shape (no Match-Class vocabulary leak)',
  () => {
    let container: StartedPostgreSqlContainer;
    let app: INestApplication;
    let module: TestingModule;
    let port = 0;
    let savedEnv: Partial<Record<string, string | undefined>> = {};
    let recruiterJwt: string;

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      const setup = new Client({ connectionString: url });
      await setup.connect();
      for (const p of MIGRATIONS) {
        for (const stmt of splitDdl(readFileSync(p, 'utf8'))) {
          const t = stmt.trim();
          if (t.length === 0) continue;
          await setup.query(t);
        }
      }
      // PR-15 — the requisition_number column/sequence. Applied as a single
      // whole-file query (NOT via splitDdl) because its comment prose contains
      // semicolons that the naive splitter would break statements on.
      await setup.query(
        readFileSync(
          M('libs/requisition/prisma/migrations/20260802180000_add_requisition_number/migration.sql'),
          'utf8',
        ),
      );
      // T1-d — the RecruitingStatus supersession, applied last (after init +
      // add_requisition_number). Splitter-safe, but applied whole-file to match.
      await setup.query(
        readFileSync(
          M('libs/requisition/prisma/migrations/20260803120000_recruiting_status_supersession/migration.sql'),
          'utf8',
        ),
      );

      // Inc-3 PR-3.7 — the global write-freeze interceptor reads the tenant status (org-service contract)
      // on every mutation; seed an ACTIVE tenant (fake org-service) for each forged tenant_id.
      await ensureWriteFreezeTenant(TENANT_ID);
      // 4e-selection-key — TalentRecord substrate (selection.talent_id).
      await applyTalentRecordMigrations(setup);
      await seedTalentRecord(setup, { id: TALENT_ID, tenant_id: TENANT_ID });
      await setup.query(
        `INSERT INTO job_domain."Job" (id, tenant_id) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
        [JOB_ID, TENANT_ID],
      );
      await setup.query(
        `INSERT INTO requisition."Requisition" (id, tenant_id, title, company_id, status, requisition_number)
         VALUES ($1, $2, $3::text, $4, 'open'::requisition."RecruitingStatus", 1000)`,
        [REQ_ID, TENANT_ID, JOB_ID, RECRUITER_ID],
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

      recruiterJwt = await new SignJWT({
        sub: RECRUITER_ID,
        consumer_type: 'recruiter',
        actor_kind: 'user',
        tenant_id: TENANT_ID,
        // R7 BE-prereq: selection endpoints now scope-gated.
        // requisition:read:all bypasses D4b visibility.
        authz_version: __authzTestResolver.grant(TENANT_ID, RECRUITER_ID, ['selection:read', 'selection:write', 'selection:outreach', 'requisition:read:all']),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      module = await withAtsOrgContractFake(Test.createTestingModule({ imports: [AppModule] }))
        .overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER)
        .useValue(__authzTestResolver)
        .compile();
      app = module.createNestApplication();
      app.use(cookieParser());
      app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true }));
      await app.init();
      const server = await app.listen(0);
      const address = server.address() as AddressInfo;
      port = address.port;
    }, 240_000);

    afterAll(async () => {
      await app?.close();
      await container?.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }, 60_000);

    it('200 selection-transition response contains no Match-Class vocabulary keys anywhere', async () => {
      // Create an selection first.
      const createRes = await fetch(`http://127.0.0.1:${port}/v1/selections`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${recruiterJwt}`,
          'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ talent_id: TALENT_ID, requisition_id: REQ_ID }),
      });
      expect(createRes.status).toBe(201);
      const createBody = (await createRes.json()) as { selection: { id: string } };
      const selectionId = createBody.selection.id;

      // Transition surfaced → evaluated.
      const res = await fetch(
        `http://127.0.0.1:${port}/v1/selections/${selectionId}/transitions`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${recruiterJwt}`,
            'Idempotency-Key': randomUUID(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ to_state: 'evaluated', event_id: randomUUID() }),
        },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as unknown;
      const hits: Array<{ path: string; key: string }> = [];
      walk(body, '$', hits);
      expect(
        hits,
        `Match-Class vocabulary leaked into POST /v1/selections/{id}/transitions response: ${hits.map((h) => h.path).join(', ')}`,
      ).toEqual([]);
    });
  },
);
