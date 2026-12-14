import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Phase 3 R-1 / R-4 / §3 "DB roles" — the grant plan of deploy/db-roles/aramo-domain-roles.sql, read as
// text (the Postgres-backed postcondition itself runs only in the reviewed rollout / CI integration):
// aramo_org_rw read-write on org_integration, aramo_sign_rw SELECT only, no other role, no PUBLIC.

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

  // Aramo-Documents-Service-Directive-v1_0-LOCKED R-1 adds aramo_documents_rw (documents only).
  it('the plan names the 6 roles', () => {
    expect([...p.keys()].sort()).toEqual(['aramo_ats_rw', 'aramo_auth_rw', 'aramo_documents_rw', 'aramo_org_rw', 'aramo_platform_rw', 'aramo_sign_rw']);
  });

  it('only aramo_org_rw gets the plan grant (full DML) on org_integration', () => {
    const holders = [...p.entries()].filter(([, r]) => reaches(r, 'org_integration')).map(([k]) => k);
    expect(holders).toEqual(['aramo_org_rw']);
  });

  it('aramo_sign_rw gets SELECT only, in its own block (no INSERT / UPDATE / DELETE / sequences)', () => {
    const block = /DO \$sign_org_read\$([\s\S]*?)\$sign_org_read\$;/.exec(SQL)?.[1] ?? '';
    expect(block).toContain('GRANT USAGE ON SCHEMA org_integration TO aramo_sign_rw');
    expect(block).toContain('GRANT SELECT ON ALL TABLES IN SCHEMA org_integration TO aramo_sign_rw');
    expect(block).toContain('GRANT SELECT ON TABLES TO aramo_sign_rw');
    expect(block).not.toMatch(/INSERT|UPDATE|DELETE|SEQUENCES|TRUNCATE/);
    expect(SQL.indexOf('DO $sign_org_read$')).toBeGreaterThan(SQL.indexOf('$grants$;'));
  });

  it('no PUBLIC privilege, and the postcondition checks every rule', () => {
    expect(SQL).toContain('REVOKE ALL ON SCHEMA org_integration FROM PUBLIC');
    const verify = /DO \$verify\$([\s\S]*?)\$verify\$;/.exec(SQL)?.[1] ?? '';
    for (const role of ['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw']) {
      expect(verify).toContain(`has_schema_privilege('${role}', 'org_integration', 'USAGE')`);
    }
    expect(verify).toContain("has_table_privilege('aramo_sign_rw', format('%I.%I', schemaname, tablename), 'INSERT,UPDATE,DELETE,TRUNCATE')");
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      expect(verify).toContain(`NOT has_table_privilege('aramo_org_rw', format('%I.%I', schemaname, tablename), '${priv}')`);
    }
  });

  it('the migration creates exactly the schema the grants name', () => {
    expect(MIGRATION).toContain('CREATE SCHEMA IF NOT EXISTS "org_integration"');
    expect([...MIGRATION.matchAll(/CREATE TABLE "org_integration"\."([A-Za-z]+)"/g)].map((m) => m[1])).toEqual(['MicrosoftConnection', 'SharePointSite', 'MicrosoftOAuthState']);
  });
});
