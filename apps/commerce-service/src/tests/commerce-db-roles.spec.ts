import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-1 (S1) — the grant plan of deploy/db-roles/aramo-domain-roles.sql for
// commerce-service's group role, read as text (the Postgres-backed postcondition ($verify$) runs in the
// reviewed rollout and the CI integration lane). S1 only ADDS the role; the revokes from every other role are
// S6 (R-13), behind its owner-only gate.

const ROOT = resolve(__dirname, '../../../..');
const SQL = readFileSync(resolve(ROOT, 'deploy/db-roles/aramo-domain-roles.sql'), 'utf8');
const COMMERCE_SCHEMAS = ['entitlement', 'subscription', 'metering'];

function plan(): Map<string, { mode: string; schemas: string[] }> {
  const out = new Map<string, { mode: string; schemas: string[] }>();
  for (const m of SQL.matchAll(/'(aramo_[a-z_]+)',\s*jsonb_build_object\('mode', '([a-z_]+)',\s*'schemas', jsonb_build_array\(([^)]*)\)\)/g)) {
    out.set(m[1] ?? '', { mode: m[2] ?? '', schemas: [...(m[3] ?? '').matchAll(/'([a-z_]+)'/g)].map((x) => x[1] ?? '') });
  }
  return out;
}

describe('aramo_commerce_rw (aramo-domain-roles.sql)', () => {
  const p = plan();
  const verify = /DO \$verify\$([\s\S]*?)\$verify\$;/.exec(SQL)?.[1] ?? '';

  it('is created NOLOGIN with the other group roles', () => {
    expect(SQL).toMatch(/FOREACH r IN ARRAY ARRAY\[[^\]]*'aramo_commerce_rw'[^\]]*\] LOOP\s+IF NOT EXISTS \(SELECT 1 FROM pg_roles/);
  });

  it('gets full DML on entitlement, subscription and metering ONLY, from the plan', () => {
    expect(p.get('aramo_commerce_rw')).toEqual({ mode: 'only', schemas: COMMERCE_SCHEMAS });
  });

  it('no other block grants it anything (the plan is its one source of privileges)', () => {
    const grants = [...SQL.matchAll(/GRANT[^;]*aramo_commerce_rw/g)];
    expect(grants).toEqual([]);
  });

  it('the postcondition proves full DML on every table of the three and USAGE on no other schema', () => {
    for (const s of COMMERCE_SCHEMAS) expect(verify).toContain(`'${s}'`);
    expect(verify).toContain("RAISE EXCEPTION 'domain roles: aramo_commerce_rw needs USAGE on schema %'");
    for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      expect(verify).toContain(`NOT has_table_privilege('aramo_commerce_rw', format('%I.%I', schemaname, tablename), '${priv}')`);
    }
    expect(verify).toContain("has_schema_privilege('aramo_commerce_rw', nspname, 'USAGE')");
    expect(verify).toContain('aramo_commerce_rw must reach only entitlement, subscription and metering');
  });

  it('the ungated plan still lists the three for sign and org: the S6 (R-13) revokes run only behind aramo.commerce_owner_only', () => {
    expect(p.get('aramo_sign_rw')?.schemas).toEqual(expect.arrayContaining(COMMERCE_SCHEMAS));
    expect(p.get('aramo_org_rw')?.schemas).toEqual(expect.arrayContaining(COMMERCE_SCHEMAS));
    expect(SQL).toContain("IF coalesce(current_setting('aramo.commerce_owner_only', true), '') = 'on' THEN");
  });
});
