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

  it('reads identity, entitlement and subscription in its own block, after the plan (SELECT only)', () => {
    expect(SQL.indexOf('DO $documents_reads$')).toBeGreaterThan(SQL.indexOf('$grants$;'));
    expect(reads).toContain("ARRAY['identity', 'entitlement', 'subscription']");
    expect(reads).toContain('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO aramo_documents_rw');
    expect(reads).not.toMatch(/GRANT[^;]*(UPDATE|DELETE|TRUNCATE)/);
    expect(reads).not.toMatch(/SEQUENCES/);
  });

  it('Amendment A1-4 — identity."User" (read only for branding) is revoked on every run and checked by the postcondition', () => {
    expect(reads).toContain('REVOKE ALL ON identity."User" FROM aramo_documents_rw');
    // The revoke runs AFTER the schema-wide SELECT grant, so a re-run converges to "not granted".
    expect(reads.indexOf('REVOKE ALL ON identity."User"')).toBeGreaterThan(reads.indexOf('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO aramo_documents_rw'));
    expect(verify).toContain("AND NOT (schemaname = 'identity' AND tablename = 'User')");
    expect(verify).toContain(`has_table_privilege('aramo_documents_rw', 'identity."User"', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')`);
  });

  it('INSERT only on identity."IdentityAuditEvent" (organization-visible template audit, listed exception)', () => {
    expect([...reads.matchAll(/GRANT INSERT ON ([^ ]+) TO aramo_documents_rw/g)].map((m) => m[1])).toEqual(['identity."IdentityAuditEvent"']);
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
    expect(verify).toContain("schemaname IN ('identity', 'entitlement', 'subscription')");
    expect(verify).toContain("has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'UPDATE,DELETE,TRUNCATE')");
    expect(verify).toContain("has_schema_privilege('aramo_documents_rw', 'sign', 'USAGE')");
    expect(verify).toContain("has_schema_privilege('aramo_documents_rw', 'org_integration', 'USAGE')");
  });

  it('Amendment A3-5 — documents is documents-service\'s alone; ats_documents is the ATS\'s alone', () => {
    // The all_except roles exclude both schemas EXPLICITLY (otherwise a new schema reaches them automatically).
    expect(p.get('aramo_ats_rw')).toEqual({ mode: 'all_except', schemas: ['sign', 'intelligence', 'org_integration', 'documents'] });
    expect(p.get('aramo_auth_rw')).toEqual({ mode: 'all_except', schemas: ['sign', 'intelligence', 'org_integration', 'documents', 'ats_documents'] });
    expect(p.get('aramo_platform_rw')).toEqual({ mode: 'all_except', schemas: ['intelligence', 'org_integration', 'documents', 'ats_documents'] });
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
});
