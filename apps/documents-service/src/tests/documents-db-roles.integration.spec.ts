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
//   (2) Documents Amendment A3-5 — reaches nothing in consent and no ats_documents table (documents-
//       service holds templates only and writes no DocumentAssociation, so it never fires the S2 trigger);
//   (3) Documents Amendment A3 (LOCKED) A3-9 / D-8 — reads ONLY the D-7 authorization tables
//       (identity UserTenantMembership, UserTenantMembershipRole, Role, RoleScope, Scope,
//       SignCustomRoleAssignment, SignCustomRole, AuthorizationVersion; entitlement TenantEntitlement):
//       no Tenant, User or IdentityAuditEvent privilege and nothing in subscription (tenant status,
//       branding and the organization audit go through org-service contracts) — and writes none of them;
//   (4) reaches no ATS, ats_documents, Sign or org_integration table and nothing in consent;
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

  it('(2) A3-5 — no consent privilege and no ats_documents table (the ATS is the only ats_documents role)', async () => {
    const consentTables = (await owner.query<{ t: string }>(`SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'consent' ORDER BY 1`)).rows;
    expect(consentTables.length, 'the consent schema must have tables (no vacuous proof)').toBeGreaterThan(0);
    for (const { t } of consentTables) expect(await code(docs.query(`SELECT 1 FROM ${t} LIMIT 1`)), t).toBe('42501');
    expect((await docs.query(`SELECT has_schema_privilege(current_user, 'consent', 'USAGE') AS u`)).rows[0].u).toBe(false);
    const atsTables = (await owner.query<{ t: string }>(`SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'ats_documents' ORDER BY 1`)).rows;
    expect(atsTables.length, 'the ats_documents schema must have tables (no vacuous proof)').toBeGreaterThan(5);
    for (const { t } of atsTables) expect(await code(docs.query(`SELECT 1 FROM ${t} LIMIT 1`)), t).toBe('42501');
    expect((await docs.query(`SELECT has_schema_privilege(current_user, 'ats_documents', 'USAGE') AS u`)).rows[0].u).toBe(false);
  });

  it('(3) A3-9 — reads ONLY the D-7 authorization tables; no Tenant / User / IdentityAuditEvent / subscription', async () => {
    const d7 = [
      'identity."UserTenantMembership"',
      'identity."UserTenantMembershipRole"',
      'identity."Role"',
      'identity."RoleScope"',
      'identity."Scope"',
      'identity."SignCustomRoleAssignment"',
      'identity."SignCustomRole"',
      'identity."AuthorizationVersion"',
      'entitlement."TenantEntitlement"',
    ];
    for (const t of d7) expect(await code(docs.query(`SELECT 1 FROM ${t} LIMIT 1`)), t).toBe('ok');
    // Every other identity / entitlement / subscription table is unreachable (read or write).
    const others = (
      await owner.query<{ t: string }>(
        `SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables
          WHERE schemaname IN ('identity', 'entitlement', 'subscription') ORDER BY 1`,
      )
    ).rows
      .map((r) => r.t)
      .filter((t) => !d7.includes(t));
    expect(others).toContain('identity."Tenant"');
    expect(others).toContain('identity."User"');
    expect(others).toContain('identity."IdentityAuditEvent"');
    expect(others.some((t) => t.startsWith('subscription.')), 'the subscription schema must have a table').toBe(true);
    for (const t of others) expect(await code(docs.query(`SELECT 1 FROM ${t} LIMIT 1`)), t).toBe('42501');
    // A3-9 — the organization-visible template audit is written by org-service, not here.
    expect(
      await code(
        docs.query(
          `INSERT INTO identity."IdentityAuditEvent" (id, tenant_id, actor_id, actor_type, event_type, subject_id, event_payload)
           VALUES ($1, $2, $3, 'user', 'identity.document_template.adopted', $4, '{}'::jsonb)`,
          [uuidv7(), TENANT, uuidv7(), uuidv7()],
        ),
      ),
    ).toBe('42501');
    expect(await code(docs.query(`UPDATE identity."Tenant" SET name = name WHERE id = $1`, [TENANT]))).toBe('42501');
    expect(await code(docs.query(`DELETE FROM identity."Role" WHERE false`))).toBe('42501');
    expect(await code(docs.query(`DELETE FROM entitlement."TenantEntitlement" WHERE tenant_id = $1`, [TENANT]))).toBe('42501');
    expect((await docs.query(`SELECT has_schema_privilege(current_user, 'subscription', 'USAGE') AS u`)).rows[0].u).toBe(false);
  });

  it('(4) reaches no ATS, Sign or org_integration table and writes nothing in consent', async () => {
    expect(await code(docs.query(`SELECT 1 FROM talent_record."TalentRecord" LIMIT 1`))).toBe('42501');
    // No Sign table is named here (the Sign domain-isolation wall forbids cross-product Sign SQL):
    // the schema privilege itself is asserted.
    expect((await docs.query(`SELECT has_schema_privilege(current_user, 'sign', 'USAGE') AS u`)).rows[0].u).toBe(false);
    expect(await code(docs.query(`SELECT 1 FROM org_integration."MicrosoftConnection" LIMIT 1`))).toBe('42501');
    expect(await code(docs.query(`SELECT 1 FROM consent."TalentErasureRun" LIMIT 1`))).toBe('42501');
    expect(await code(docs.query(`DELETE FROM consent."TalentErasureRun" WHERE false`))).toBe('42501');
    expect(await code(docs.query(`SELECT 1 FROM ats_documents."Document" LIMIT 1`))).toBe('42501');
  });

  it('(5) the script is idempotent — a second run converges with the same postcondition', async () => {
    expect(await code(owner.query(ROLES_SQL))).toBe('ok');
    expect(await code(docs.query(`SELECT 1 FROM documents."Document" LIMIT 1`))).toBe('ok');
  });

  // D-7(b) (LOCKED) R-7 / S6 — the LAST release step: with aramo.identity_owner_only on (the runbook sets it with
  // ALTER DATABASE; a session SET proves the same script path) the documents and auth roles reach nothing in
  // identity, nor do ats, platform and sign (its legacy-render guard reads nothing outside sign since sign
  // migration 20261215150000_sign_legacy_render_guard_lock); org-service keeps it.
  it('(6) D-7(b) S6 — the owner-only gate revokes identity from documents, auth, ats, platform and sign; org keeps it', async () => {
    await owner.query(`SET aramo.identity_owner_only = 'on'`);
    expect(await code(owner.query(ROLES_SQL))).toBe('ok');
    for (const t of ['identity."UserTenantMembership"', 'identity."Role"', 'identity."AuthorizationVersion"', 'identity."Tenant"']) {
      expect(await code(docs.query(`SELECT 1 FROM ${t} LIMIT 1`)), t).toBe('42501');
    }
    expect(await code(docs.query(`SELECT 1 FROM entitlement."TenantEntitlement" LIMIT 1`))).toBe('ok');
    const usage = async (role: string): Promise<boolean> =>
      (await owner.query(`SELECT has_schema_privilege($1, 'identity', 'USAGE') AS u`, [role])).rows[0].u as boolean;
    expect(await usage('aramo_documents_rw')).toBe(false);
    for (const role of ['aramo_auth_rw', 'aramo_ats_rw', 'aramo_platform_rw', 'aramo_sign_rw']) expect(await usage(role), role).toBe(false);
    expect(await usage('public')).toBe(false);
    expect(await usage('aramo_org_rw')).toBe(true);
    // The script path before the release step (gate off, as in every run until the runbook sets it): the A3-9
    // reads are granted. The runbook never resets the gate (PO 2026-12-15: a one-way switch).
    await owner.query('RESET aramo.identity_owner_only');
    expect(await code(owner.query(ROLES_SQL))).toBe('ok');
    expect(await code(docs.query(`SELECT 1 FROM identity."Role" LIMIT 1`))).toBe('ok');
  });

  // COMMERCE-OWNER-1 (LOCKED bddec0fe) R-13 / S6 — the same release-order switch for the commerce schemas: with
  // aramo.commerce_owner_only on, entitlement, subscription and metering leave every role but aramo_commerce_rw
  // (ats, sign, auth — the recon's iii-3 over-grant —, platform, org and documents), PUBLIC included, and the
  // postcondition (which raises on any other holder) passes on the converged database.
  it('(7) COMMERCE-OWNER-1 S6 — the commerce owner-only gate revokes entitlement / subscription / metering from every role but commerce', async () => {
    await owner.query(`SET aramo.commerce_owner_only = 'on'`);
    expect(await code(owner.query(ROLES_SQL))).toBe('ok');
    expect(await code(docs.query(`SELECT 1 FROM entitlement."TenantEntitlement" LIMIT 1`))).toBe('42501');
    const usage = async (role: string, schema: string): Promise<boolean> =>
      (await owner.query(`SELECT has_schema_privilege($1, $2, 'USAGE') AS u`, [role, schema])).rows[0].u as boolean;
    for (const schema of ['entitlement', 'subscription', 'metering']) {
      for (const role of ['aramo_ats_rw', 'aramo_sign_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw', 'public']) {
        expect(await usage(role, schema), `${role} ${schema}`).toBe(false);
      }
      expect(await usage('aramo_commerce_rw', schema), schema).toBe(true);
    }
    // The postcondition is live: a stray grant to another role makes the script raise.
    await owner.query('GRANT USAGE ON SCHEMA metering TO aramo_documents_rw');
    await expect(owner.query(ROLES_SQL)).resolves.toBeDefined(); // the plan converges the stray grant away first
    expect(await usage('aramo_documents_rw', 'metering')).toBe(false);
    await owner.query(`CREATE ROLE iso_stray NOLOGIN`);
    await owner.query('GRANT USAGE ON SCHEMA subscription TO iso_stray');
    await expect(owner.query(ROLES_SQL)).rejects.toThrow(/iso_stray holds a privilege in schema subscription/);
    await owner.query('REVOKE USAGE ON SCHEMA subscription FROM iso_stray');
    await owner.query('DROP ROLE iso_stray');
    await owner.query('RESET aramo.commerce_owner_only');
    expect(await code(owner.query(ROLES_SQL))).toBe('ok');
  });
});
