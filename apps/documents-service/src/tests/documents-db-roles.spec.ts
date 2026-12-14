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

  it('the consent privileges the S2 trigger on documents."DocumentAssociation" needs, and no more', () => {
    // The trigger is installed on the documents tables and reads consent."TalentErasureRun" as the
    // invoking role (SECURITY INVOKER — no SECURITY DEFINER in its body).
    expect(CONSENT_S2).toContain("('documents', 'DocumentAssociation', 'resource_id', 'resource_type', 'TALENT')");
    expect(CONSENT_S2).toContain('"consent"."TalentErasureRun"');
    const fn = /CREATE OR REPLACE FUNCTION "consent"\.s2_guard_talent_write\(\)[\s\S]*?\$\$;/.exec(CONSENT_S2)?.[0] ?? '';
    expect(fn).not.toMatch(/SECURITY DEFINER/);
    expect(reads).toContain('GRANT USAGE ON SCHEMA consent TO aramo_documents_rw');
    expect(reads).toContain('GRANT SELECT ON consent."TalentErasureRun" TO aramo_documents_rw');
    expect([...reads.matchAll(/ON consent\.[^ ]+/g)].map((m) => m[0])).toEqual(['ON consent."TalentErasureRun"']);
  });

  it('the postcondition checks every rule', () => {
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      expect(verify).toContain(`NOT has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), '${priv}')`);
    }
    expect(verify).toContain("schemaname IN ('identity', 'entitlement', 'subscription')");
    expect(verify).toContain("has_table_privilege('aramo_documents_rw', format('%I.%I', schemaname, tablename), 'UPDATE,DELETE,TRUNCATE')");
    expect(verify).toContain("has_table_privilege('aramo_documents_rw', 'consent.\"TalentErasureRun\"', 'SELECT')");
    expect(verify).toContain("has_function_privilege('aramo_documents_rw', 'consent.s2_talent_lock_key(uuid)', 'EXECUTE')");
    expect(verify).toContain("has_function_privilege('aramo_documents_rw', 'consent.s2_authorized_record_ids(uuid)', 'EXECUTE')");
    expect(verify).toContain("has_schema_privilege('aramo_documents_rw', 'sign', 'USAGE')");
    expect(verify).toContain("has_schema_privilege('aramo_documents_rw', 'org_integration', 'USAGE')");
  });

  it('no other role loses or gains anything on documents in Phase 4a (the ATS still shares it until 4b)', () => {
    for (const role of ['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw']) {
      const r = p.get(role);
      expect(r?.mode).toBe('all_except');
      expect(r?.schemas).not.toContain('documents');
    }
    expect(p.get('aramo_sign_rw')?.schemas).not.toContain('documents');
  });
});
