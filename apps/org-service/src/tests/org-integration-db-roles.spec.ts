import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Phase 3 R-1 / §3 "DB roles" and Org Phase 3 Amendment A2-3 — the grant plan of
// deploy/db-roles/aramo-domain-roles.sql, read as text (the Postgres-backed postcondition itself runs
// only in the reviewed rollout / CI integration): aramo_org_rw read-write on org_integration, the ONLY
// role; aramo_sign_rw nothing (its earlier SELECT grant is revoked); no PUBLIC.

const SQL = readFileSync(resolve(__dirname, '../../../../deploy/db-roles/aramo-domain-roles.sql'), 'utf8');
const MIGRATION = readFileSync(resolve(__dirname, '../../../../libs/org-connections-store/prisma/migrations/20261214120000_org_integration_microsoft/migration.sql'), 'utf8');

function plan(): Map<string, { mode: string; schemas: string[] }> {
  const out = new Map<string, { mode: string; schemas: string[] }>();
  for (const m of SQL.matchAll(/'(aramo_[a-z_]+)',\s*jsonb_build_object\('mode', '([a-z_]+)',\s*'schemas', jsonb_build_array\(([^)]*)\)\)/g)) {
    out.set(m[1] ?? '', { mode: m[2] ?? '', schemas: [...(m[3] ?? '').matchAll(/'([a-z_]+)'/g)].map((x) => x[1] ?? '') });
  }
  return out;
}

function reaches(role: { mode: string; schemas: string[] }, schema: string): boolean {
  return role.mode === 'only' ? role.schemas.includes(schema) : !role.schemas.includes(schema);
}

describe('org_integration grants (aramo-domain-roles.sql)', () => {
  const p = plan();

  // Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 adds aramo_documents_rw (documents only);
  // COMMERCE-OWNER-1 (LOCKED) R-1 adds aramo_commerce_rw (entitlement, subscription, metering only).
  it('the plan names the 7 roles', () => {
    expect([...p.keys()].sort()).toEqual(['aramo_ats_rw', 'aramo_auth_rw', 'aramo_commerce_rw', 'aramo_documents_rw', 'aramo_org_rw', 'aramo_platform_rw', 'aramo_sign_rw']);
  });

  it('only aramo_org_rw gets the plan grant (full DML) on org_integration', () => {
    const holders = [...p.entries()].filter(([, r]) => reaches(r, 'org_integration')).map(([k]) => k);
    expect(holders).toEqual(['aramo_org_rw']);
  });

  it('A2-3: aramo_sign_rw gets nothing on org_integration — its own block revokes tables, sequences, USAGE and default privileges', () => {
    expect(SQL).not.toContain('$sign_org_read$');
    expect(SQL).not.toMatch(/GRANT [A-Z, ]+ ON [A-Z ]*(SCHEMA|IN SCHEMA) org_integration TO aramo_sign_rw/);
    const block = /DO \$sign_org_revoke\$([\s\S]*?)\$sign_org_revoke\$;/.exec(SQL)?.[1] ?? '';
    expect(block).toContain('REVOKE ALL ON ALL TABLES IN SCHEMA org_integration FROM aramo_sign_rw');
    expect(block).toContain('REVOKE ALL ON ALL SEQUENCES IN SCHEMA org_integration FROM aramo_sign_rw');
    expect(block).toContain('REVOKE USAGE ON SCHEMA org_integration FROM aramo_sign_rw');
    expect(block).toContain('IN SCHEMA org_integration REVOKE ALL ON TABLES FROM aramo_sign_rw');
    expect(block).toContain('IN SCHEMA org_integration REVOKE ALL ON SEQUENCES FROM aramo_sign_rw');
    expect(block).not.toMatch(/\bGRANT\b/);
    expect(SQL.indexOf('DO $sign_org_revoke$')).toBeGreaterThan(SQL.indexOf('$grants$;'));
  });

  it('no PUBLIC privilege, and the postcondition checks every rule', () => {
    expect(SQL).toContain('REVOKE ALL ON SCHEMA org_integration FROM PUBLIC');
    const verify = /DO \$verify\$([\s\S]*?)\$verify\$;/.exec(SQL)?.[1] ?? '';
    for (const role of ['aramo_ats_rw', 'aramo_sign_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_documents_rw']) {
      expect(verify).toContain(`has_schema_privilege('${role}', 'org_integration', 'USAGE')`);
    }
    expect(verify).toContain("has_table_privilege('aramo_sign_rw', format('%I.%I', schemaname, tablename), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')");
    expect(verify).not.toContain("NOT has_table_privilege('aramo_sign_rw', format('%I.%I', schemaname, tablename), 'SELECT')\n            OR has_table_privilege('aramo_sign_rw'");
    expect(verify).toContain("has_sequence_privilege('aramo_sign_rw'");
    expect(verify).toContain("a.grantee = 'aramo_sign_rw'::regrole");
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      expect(verify).toContain(`NOT has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), '${priv}')`);
    }
  });

  it('the migration creates exactly the schema the grants name', () => {
    expect(MIGRATION).toContain('CREATE SCHEMA IF NOT EXISTS "org_integration"');
    expect([...MIGRATION.matchAll(/CREATE TABLE "org_integration"\."([A-Za-z]+)"/g)].map((m) => m[1])).toEqual(['MicrosoftConnection', 'SharePointSite', 'MicrosoftOAuthState']);
  });
});
