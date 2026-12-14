import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 — documents-service's database login, enforced by
// PostgreSQL. Against real Postgres 17 with every repo migration applied,
// deploy/db-roles/aramo-domain-roles.sql is run as the migration owner (its $verify$ postcondition
// raising on any wrong grant), then a login granted aramo_documents_rw:
//   (1) reads and writes the documents tables, including its own template audit table;
//   (2) writes a TALENT documents."DocumentAssociation" row — the consent S2 guard trigger fires as
//       this role and reads consent."TalentErasureRun" (the consent privileges recon §6 lists);
//   (3) reads identity (except identity."User", Amendment A1-4), entitlement and subscription, and
//       inserts ONLY identity."IdentityAuditEvent" there (the listed organization-visible audit
//       exception) — no other identity write;
//   (4) reaches no ATS, Sign or org_integration table and writes nothing in consent;
//   (5) the script is idempotent (a second run converges with the same postcondition).
// The production rollout of this role is a separately authorized PO step (RELEASE-box).

const ROOT = resolve(__dirname, '../../../..');
const ROLES_SQL = readFileSync(resolve(ROOT, 'deploy/db-roles/aramo-domain-roles.sql'), 'utf8');

function allMigrations(): string[] {
  const out: Array<{ ts: string; path: string }> = [];
  for (const lib of readdirSync(resolve(ROOT, 'libs'))) {
    let entries: string[];
    try {
      entries = readdirSync(resolve(ROOT, 'libs', lib, 'prisma', 'migrations'));
    } catch {
      continue;
    }
    for (const d of entries) if (/^\d{14}_/.test(d)) out.push({ ts: d, path: resolve(ROOT, 'libs', lib, 'prisma', 'migrations', d, 'migration.sql') });
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts)).map((m) => m.path);
}

const TENANT = '01900000-0000-7000-8000-00000000d0c1';
// The DOC-1b seeded SYSTEM 'other' document type (talent-evidence migration 20260922120000).
const TALENT_OTHER_TYPE = '01900000-0000-7000-8000-0000000002d6';

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('documents-service DB role — PostgreSQL-enforced (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let owner: Client;
  let docs: Client;

  const code = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'ok';
    } catch (e) {
      return (e as { code?: string }).code ?? 'error';
    }
  };

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    owner = new Client({ connectionString: container.getConnectionUri() });
    await owner.connect();
    for (const p of allMigrations()) await owner.query(readFileSync(p, 'utf8'));
    await owner.query(ROLES_SQL);
    await owner.query(`CREATE ROLE iso_documents LOGIN PASSWORD 'iso_documents'`);
    await owner.query('GRANT aramo_documents_rw TO iso_documents');
    docs = new Client({ host: container.getHost(), port: container.getPort(), database: container.getDatabase(), user: 'iso_documents', password: 'iso_documents' });
    await docs.connect();
  }, 600_000);

  afterAll(async () => {
    await docs?.end().catch(() => undefined);
    await owner?.end();
    await container?.stop();
  }, 60_000);

  it('(1) reads and writes the documents tables, including its own template audit table', async () => {
    expect(await code(docs.query(`SELECT 1 FROM documents."DocumentTemplate" LIMIT 1`))).toBe('ok');
    const id = uuidv7();
    expect(
      await code(
        docs.query(
          `INSERT INTO documents."TemplateAuditEvent" (id, tenant_id, actor_id, actor_type, event_type, subject_id, event_payload, request_id)
           VALUES ($1, NULL, $2, 'user', 'identity.document_template.platform_published', $3, '{}'::jsonb, 'itest')`,
          [id, uuidv7(), uuidv7()],
        ),
      ),
    ).toBe('ok');
    expect((await docs.query(`SELECT count(*)::int AS n FROM documents."TemplateAuditEvent" WHERE id = $1`, [id])).rows[0].n).toBe(1);
    // Append-only, as DocumentEvent.
    expect(await code(docs.query(`DELETE FROM documents."TemplateAuditEvent" WHERE id = $1`, [id]))).not.toBe('ok');
  });

  it('(2) a TALENT DocumentAssociation write fires the consent S2 guard as this role and succeeds', async () => {
    const doc = uuidv7();
    await docs.query(
      `INSERT INTO documents."Document" ("id","tenant_id","document_type_id","title","status","execution_mode","source_kind","created_by")
       VALUES ($1, $2, $3, 'role proof', 'DRAFT', 'NO_SIGNATURE', 'UPLOADED', $4)`,
      [doc, TENANT, TALENT_OTHER_TYPE, uuidv7()],
    );
    const trigger = await owner.query(
      `SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'documents' AND c.relname = 'DocumentAssociation' AND t.tgname = 'trg_s2_guard_talent_write'`,
    );
    expect(trigger.rows, 'the consent S2 guard must be installed on documents.DocumentAssociation (no vacuous proof)').toHaveLength(1);
    expect(
      await code(
        docs.query(
          `INSERT INTO documents."DocumentAssociation" ("id","tenant_id","document_id","resource_type","resource_id","relationship","created_by")
           VALUES ($1, $2, $3, 'TALENT', $4, 'SUBJECT', $5)`,
          [uuidv7(), TENANT, doc, uuidv7(), uuidv7()],
        ),
      ),
    ).toBe('ok');
  });

  it('(3) reads identity / entitlement / subscription; inserts only identity.IdentityAuditEvent there', async () => {
    expect(await code(docs.query(`SELECT 1 FROM identity."Tenant" LIMIT 1`))).toBe('ok');
    expect(await code(docs.query(`SELECT 1 FROM entitlement."TenantEntitlement" LIMIT 1`))).toBe('ok');
    const subscriptionTable = (
      await owner.query<{ t: string }>(`SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'subscription' ORDER BY 1 LIMIT 1`)
    ).rows[0]?.t;
    expect(subscriptionTable, 'the subscription schema must have a table').toBeDefined();
    expect(await code(docs.query(`SELECT 1 FROM ${subscriptionTable} LIMIT 1`))).toBe('ok');
    expect(
      await code(
        docs.query(
          `INSERT INTO identity."IdentityAuditEvent" (id, tenant_id, actor_id, actor_type, event_type, subject_id, event_payload)
           VALUES ($1, $2, $3, 'user', 'identity.document_template.adopted', $4, '{}'::jsonb)`,
          [uuidv7(), TENANT, uuidv7(), uuidv7()],
        ),
      ),
    ).toBe('ok');
    expect(await code(docs.query(`UPDATE identity."Tenant" SET name = name WHERE id = $1`, [TENANT]))).toBe('42501');
    // Documents-Service Amendment A1-4 — no branding read from identity: the tenant owner's display name
    // (identity."User") comes from org-service's organization-branding contract, so it is not readable.
    expect(await code(docs.query(`SELECT 1 FROM identity."User" LIMIT 1`))).toBe('42501');
    expect(await code(docs.query(`DELETE FROM identity."IdentityAuditEvent" WHERE tenant_id = $1`, [TENANT]))).toBe('42501');
    expect(await code(docs.query(`DELETE FROM entitlement."TenantEntitlement" WHERE tenant_id = $1`, [TENANT]))).toBe('42501');
  });

  it('(4) reaches no ATS, Sign or org_integration table and writes nothing in consent', async () => {
    expect(await code(docs.query(`SELECT 1 FROM talent_record."TalentRecord" LIMIT 1`))).toBe('42501');
    // No Sign table is named here (the Sign domain-isolation wall forbids cross-product Sign SQL):
    // the schema privilege itself is asserted.
    expect((await docs.query(`SELECT has_schema_privilege(current_user, 'sign', 'USAGE') AS u`)).rows[0].u).toBe(false);
    expect(await code(docs.query(`SELECT 1 FROM org_integration."MicrosoftConnection" LIMIT 1`))).toBe('42501');
    expect(await code(docs.query(`SELECT 1 FROM consent."TalentErasureRun" LIMIT 1`))).toBe('ok');
    expect(await code(docs.query(`DELETE FROM consent."TalentErasureRun" WHERE false`))).toBe('42501');
  });

  it('(5) the script is idempotent — a second run converges with the same postcondition', async () => {
    expect(await code(owner.query(ROLES_SQL))).toBe('ok');
    expect(await code(docs.query(`SELECT 1 FROM documents."Document" LIMIT 1`))).toBe('ok');
  });
});
