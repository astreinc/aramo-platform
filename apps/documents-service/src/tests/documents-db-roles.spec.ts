import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 — the grant plan of
// deploy/db-roles/aramo-domain-roles.sql for documents-service's group role, read as text (the
// Postgres-backed postcondition ($verify$) runs in the reviewed rollout and in the CI integration
// lane: documents-db-roles.integration.spec.ts).

const ROOT = resolve(__dirname, '../../../..');
const SQL = readFileSync(resolve(ROOT, 'deploy/db-roles/aramo-domain-roles.sql'), 'utf8');
const CONSENT_S2 = readFileSync(resolve(ROOT, 'libs/consent/prisma/migrations/20261016190000_s2_erasure_write_serialization/migration.sql'), 'utf8');
const ATS_DOCUMENTS_INIT = readFileSync(resolve(ROOT, 'libs/ats-documents/prisma/migrations/20261214160000_ats_documents_init/migration.sql'), 'utf8');

function plan(): Map<string, { mode: string; schemas: string[] }> {
  const out = new Map<string, { mode: string; schemas: string[] }>();
  for (const m of SQL.matchAll(/'(aramo_[a-z_]+)',\s*jsonb_build_object\('mode', '([a-z_]+)',\s*'schemas', jsonb_build_array\(([^)]*)\)\)/g)) {
    out.set(m[1] ?? '', { mode: m[2] ?? '', schemas: [...(m[3] ?? '').matchAll(/'([a-z_]+)'/g)].map((x) => x[1] ?? '') });
  }
  return out;
}

describe('aramo_documents_rw (aramo-domain-roles.sql)', () => {
  const p = plan();
  const reads = /DO \$documents_reads\$([\s\S]*?)\$documents_reads\$;/.exec(SQL)?.[1] ?? '';
  const verify = /DO \$verify\$([\s\S]*?)\$verify\$;/.exec(SQL)?.[1] ?? '';

  it('is created with the other group roles and gets full DML on documents ONLY from the plan', () => {
    expect(SQL).toMatch(/FOREACH r IN ARRAY ARRAY\[[^\]]*'aramo_documents_rw'[^\]]*\]/);
    expect(p.get('aramo_documents_rw')).toEqual({ mode: 'only', schemas: ['documents'] });
  });

  // Documents Amendment A3 (LOCKED) D-7 — the authorization-resolver reads that stay (RoleService,
  // AuthorizationVersionService, TenantEntitlementReader / EntitlementRepository).
  const D7_IDENTITY = ['UserTenantMembership', 'UserTenantMembershipRole', 'Role', 'RoleScope', 'Scope', 'SignCustomRoleAssignment', 'SignCustomRole', 'AuthorizationVersion'];

  it('A3-9 — its own reads block, after the plan, grants SELECT on EXACTLY the D-7 authorization tables', () => {
    expect(SQL.indexOf('DO $documents_reads$')).toBeGreaterThan(SQL.indexOf('$grants$;'));
    const identityList = /FOREACH t IN ARRAY ARRAY\[([^\]]*)\]/.exec(reads)?.[1] ?? '';
    expect([...identityList.matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1])).toEqual(D7_IDENTITY);
    expect(reads).toContain("EXECUTE format('GRANT SELECT ON identity.%I TO aramo_documents_rw', t)");
    expect(reads).toContain('GRANT SELECT ON entitlement."TenantEntitlement" TO aramo_documents_rw');
    expect([...reads.matchAll(/GRANT USAGE ON SCHEMA ([a-z_]+) TO aramo_documents_rw/g)].map((m) => m[1])).toEqual(['identity', 'entitlement']);
    // Nothing schema-wide, no default privilege, no write, no sequence, no subscription.
    expect(reads).not.toMatch(/ON ALL TABLES/);
    expect(reads).not.toMatch(/DEFAULT PRIVILEGES/);
    expect(reads).not.toMatch(/GRANT[^;]*(INSERT|UPDATE|DELETE|TRUNCATE)/);
    expect(reads).not.toMatch(/SEQUENCES/);
    expect(reads).not.toMatch(/subscription/);
  });

  it('A3-9 — no Tenant, User or IdentityAuditEvent privilege (tenant status, branding and audit go through org-service)', () => {
    for (const t of ['Tenant', 'User', 'IdentityAuditEvent']) {
      expect(D7_IDENTITY).not.toContain(t);
      expect(reads).not.toContain(`identity."${t}"`);
    }
    expect(reads).not.toMatch(/GRANT INSERT/);
  });

  it('Amendment A3-5 — no consent privilege: documents-service writes no DocumentAssociation, so the S2 trigger is never its to fire', () => {
    // consent is not in the plan's list, so the plan revokes every consent privilege on each run; the
    // reads block grants none back, and the postcondition proves it.
    expect(p.get('aramo_documents_rw')?.schemas).not.toContain('consent');
    expect(reads).not.toMatch(/GRANT[^;]*consent/);
    expect(verify).toContain("has_schema_privilege('aramo_documents_rw', 'consent', 'USAGE')");
    expect(verify).toContain("has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')");
    expect(verify).not.toContain("has_function_privilege('aramo_documents_rw'");
  });

  it('Amendment A3-5 — the ATS keeps the consent privileges the ats_documents S2 triggers need (SECURITY INVOKER)', () => {
    // The triggers fire as the writing role (aramo_ats_rw) and read consent."TalentErasureRun"; the
    // append-only rule calls consent.s2_authorized_record_ids.
    expect(ATS_DOCUMENTS_INIT).toContain('EXECUTE FUNCTION "consent".s2_guard_talent_write(\'resource_id\', \'resource_type\', \'TALENT\')');
    expect(ATS_DOCUMENTS_INIT).toContain('consent.s2_authorized_record_ids(OLD.tenant_id)');
    expect(CONSENT_S2).toContain('"consent"."TalentErasureRun"');
    const fn = /CREATE OR REPLACE FUNCTION "consent"\.s2_guard_talent_write\(\)[\s\S]*?\$\$;/.exec(CONSENT_S2)?.[0] ?? '';
    expect(fn.length).toBeGreaterThan(0);
    expect(fn).not.toMatch(/SECURITY DEFINER/);
    expect(p.get('aramo_ats_rw')).toMatchObject({ mode: 'all_except' });
    expect(p.get('aramo_ats_rw')?.schemas).not.toContain('consent');
    expect(verify).toContain("NOT has_schema_privilege('aramo_ats_rw', 'consent', 'USAGE')");
    expect(verify).toContain(`NOT has_table_privilege('aramo_ats_rw', 'consent."TalentErasureRun"', 'SELECT')`);
    expect(verify).toContain("has_function_privilege('aramo_ats_rw', 'consent.s2_talent_lock_key(uuid)', 'EXECUTE')");
    expect(verify).toContain("has_function_privilege('aramo_ats_rw', 'consent.s2_authorized_record_ids(uuid)', 'EXECUTE')");
  });

  it('the postcondition checks every rule', () => {
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      expect(verify).toContain(`NOT has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), '${priv}')`);
    }
    // A3-9 — SELECT only on the D-7 tables; nothing on any other identity / entitlement / subscription table.
    const d7 = "(('identity', 'UserTenantMembership'), ('identity', 'UserTenantMembershipRole'),";
    expect(verify).toContain(`AND (schemaname::text, tablename::text) IN ${d7}`);
    expect(verify).toContain(`AND (schemaname::text, tablename::text) NOT IN ${d7}`);
    for (const t of D7_IDENTITY) expect(verify).toContain(`('identity', '${t}')`);
    expect(verify).toContain("('entitlement', 'TenantEntitlement')");
    expect(verify).toContain("schemaname IN ('identity', 'entitlement', 'subscription')");
    expect(verify).toContain("has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'INSERT,UPDATE,DELETE,TRUNCATE')");
    expect(verify).toContain("has_schema_privilege('aramo_documents_rw', 'subscription', 'USAGE')");
    expect(verify).toContain("has_schema_privilege('aramo_documents_rw', 'sign', 'USAGE')");
    expect(verify).toContain("has_schema_privilege('aramo_documents_rw', 'org_integration', 'USAGE')");
  });

  it('Amendment A3-5 — documents is documents-service\'s alone; ats_documents is the ATS\'s alone', () => {
    // The all_except roles exclude both schemas EXPLICITLY (otherwise a new schema reaches them automatically).
    expect(p.get('aramo_ats_rw')).toEqual({ mode: 'all_except', schemas: ['sign', 'intelligence', 'org_integration', 'documents'] });
    expect(p.get('aramo_auth_rw')).toEqual({ mode: 'all_except', schemas: ['sign', 'intelligence', 'org_integration', 'documents', 'ats_documents', 'ats_usage'] });
    expect(p.get('aramo_platform_rw')).toEqual({ mode: 'all_except', schemas: ['intelligence', 'org_integration', 'documents', 'ats_documents', 'ats_usage'] });
    // The 'only' roles list neither (documents-service lists documents only).
    for (const role of ['aramo_sign_rw', 'aramo_org_rw']) {
      expect(p.get(role)?.mode).toBe('only');
      expect(p.get(role)?.schemas).not.toContain('documents');
      expect(p.get(role)?.schemas).not.toContain('ats_documents');
    }
    expect(p.get('aramo_documents_rw')?.schemas).not.toContain('ats_documents');
    // No PUBLIC privilege on either schema.
    expect(SQL).toContain('REVOKE ALL ON SCHEMA documents FROM PUBLIC');
    expect(SQL).toContain('REVOKE ALL ON SCHEMA ats_documents FROM PUBLIC');
    // The postcondition proves every rule for every role.
    for (const role of ['aramo_ats_rw', 'aramo_sign_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw']) {
      expect(verify).toContain(`has_schema_privilege('${role}', 'documents', 'USAGE')`);
      expect(verify).toContain(`has_table_privilege('${role}', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')`);
    }
    for (const role of ['aramo_documents_rw', 'aramo_sign_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw']) {
      expect(verify).toContain(`has_schema_privilege('${role}', 'ats_documents', 'USAGE')`);
    }
    expect(verify).toContain("NOT has_schema_privilege('aramo_ats_rw', 'ats_documents', 'USAGE')");
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      expect(verify).toContain(`NOT has_table_privilege('aramo_ats_rw', format('%I.%I', schemaname, tablename), '${priv}')`);
    }
  });

  // Documents Amendment A4-1 — sign."LegacyRenderRecord" (Sign's archive of the pre-A2 render records):
  // aramo_sign_rw is the ONLY group role that reaches it. aramo_platform_rw reaches every other sign
  // table by design (all_except), so the archive is revoked from it explicitly, after the plan.
  it('Amendment A4-1 — sign."LegacyRenderRecord" is reached by aramo_sign_rw only; the postcondition proves it', () => {
    const archive = /DO \$sign_legacy_archive\$([\s\S]*?)\$sign_legacy_archive\$;/.exec(SQL)?.[1] ?? '';
    expect(SQL.indexOf('DO $sign_legacy_archive$')).toBeGreaterThan(SQL.indexOf('$grants$;'));
    expect(SQL.indexOf('DO $sign_legacy_archive$')).toBeLessThan(SQL.indexOf('DO $verify$'));
    expect(p.get('aramo_platform_rw')?.schemas).not.toContain('sign');
    expect(archive).toContain("FOREACH r IN ARRAY ARRAY['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw'] LOOP");
    expect(archive).toContain("EXECUTE format('REVOKE ALL ON TABLE sign.\"LegacyRenderRecord\" FROM %I', r)");
    expect(archive).toContain('REVOKE ALL ON TABLE sign."LegacyRenderRecord" FROM PUBLIC');
    expect(archive).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sign."LegacyRenderRecord" TO aramo_sign_rw');
    expect(archive).not.toMatch(/GRANT[^;]*TO aramo_(ats|auth|platform|org|documents)_rw/);
    expect(verify).toContain("FROM unnest(ARRAY['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw', 'public']) AS r");
    expect(verify).toContain(`WHERE has_table_privilege(r, 'sign."LegacyRenderRecord"', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')`);
    expect(verify).toContain(`NOT has_table_privilege('aramo_sign_rw', 'sign."LegacyRenderRecord"', 'SELECT')`);
    expect(verify).toContain(`NOT has_table_privilege('aramo_sign_rw', 'sign."LegacyRenderRecord"', 'DELETE')`);
  });
});
