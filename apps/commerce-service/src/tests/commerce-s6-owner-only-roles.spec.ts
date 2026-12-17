import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-13 (S6) — the commerce grants of deploy/db-roles/aramo-domain-roles.sql,
// read as text (the Postgres-backed postcondition runs in the reviewed rollout / CI integration). entitlement,
// subscription and metering are commerce-service's: aramo_commerce_rw keeps full DML; the revoke from ats, sign,
// auth, platform, org and documents is gated on the database setting aramo.commerce_owner_only (the D-7(b)
// aramo.identity_owner_only precedent: migrate-prod.sh re-runs the script before the new images are up, so the
// switch is a one-way release-order step). The postcondition raises if any other role keeps a privilege there —
// including the auth over-grant the recon found (iii-3: aramo_auth_rw is all_except, so it reached all three).

const SQL = readFileSync(resolve(__dirname, '../../../../deploy/db-roles/aramo-domain-roles.sql'), 'utf8');
const GATE = "coalesce(current_setting('aramo.commerce_owner_only', true), '')";
const SCHEMAS = ['entitlement', 'subscription', 'metering'] as const;

function block(name: string): string {
  const start = SQL.indexOf(`DO $${name}$`);
  const end = SQL.indexOf(`$${name}$;`, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return SQL.slice(start, end);
}

function gated(text: string): string {
  const at = text.indexOf(`IF ${GATE} = 'on' THEN`);
  expect(at).toBeGreaterThan(-1);
  return text.slice(at, text.indexOf('END IF;', at));
}

describe('COMMERCE-OWNER-1 S6 (R-13) — the commerce schemas reachable only by aramo_commerce_rw', () => {
  it('aramo_commerce_rw keeps exactly the three schemas in its only-list (ungated)', () => {
    expect(SQL).toContain(`'aramo_commerce_rw', jsonb_build_object('mode', 'only',       'schemas', jsonb_build_array('entitlement', 'subscription', 'metering'))`);
  });

  it('with the gate on, the three join the all_except lists of ats, auth and platform — before the plan runs', () => {
    const grants = block('grants');
    const g = gated(grants);
    for (const role of ['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw']) {
      expect(SQL).toMatch(new RegExp(`'${role}',\\s*jsonb_build_object\\('mode', 'all_except'`));
      expect(g).toContain(`plan := jsonb_set(plan, '{${role},schemas}', (plan -> '${role}' -> 'schemas') || '["entitlement", "subscription", "metering"]'::jsonb);`);
    }
    expect(grants.lastIndexOf('jsonb_set(plan')).toBeLessThan(grants.indexOf('FOR role IN SELECT jsonb_object_keys(plan)'));
  });

  it('with the gate on, the three leave the only-lists of sign and org (both list them ungated today)', () => {
    const g = gated(block('grants'));
    for (const role of ['aramo_sign_rw', 'aramo_org_rw']) {
      expect(SQL).toMatch(new RegExp(`'${role}',\\s*jsonb_build_object\\('mode', 'only',\\s*'schemas', jsonb_build_array\\([^)]*'entitlement', 'subscription', 'metering'`));
      expect(g).toContain(`plan := jsonb_set(plan, '{${role},schemas}', (plan -> '${role}' -> 'schemas') - 'entitlement' - 'subscription' - 'metering');`);
    }
  });

  it('with the gate on, $documents_reads$ grants nothing in entitlement', () => {
    const reads = block('documents_reads');
    const at = reads.indexOf('GRANT USAGE ON SCHEMA entitlement TO aramo_documents_rw');
    expect(at).toBeGreaterThan(-1);
    expect(reads.slice(reads.lastIndexOf('IF EXISTS', at), at)).toContain(`AND ${GATE} <> 'on' THEN`);
  });

  it('with the gate on, PUBLIC holds nothing on the three', () => {
    const pub = gated(block('public'));
    expect(pub).toContain(`FOREACH c IN ARRAY ARRAY['entitlement', 'subscription', 'metering'] LOOP`);
    for (const what of ['SCHEMA %I', 'ALL TABLES IN SCHEMA %I', 'ALL SEQUENCES IN SCHEMA %I']) {
      expect(pub).toContain(`EXECUTE format('REVOKE ALL ON ${what} FROM PUBLIC', c);`);
    }
  });

  it('the postcondition (gated) raises if any role but aramo_commerce_rw and its members keeps any privilege there', () => {
    const verify = block('verify');
    const post = verify.slice(verify.indexOf('COMMERCE-OWNER-1 (LOCKED bddec0fe) R-13 (S6)'));
    expect(post).toContain(`IF ${GATE} = 'on' THEN`);
    expect(post).toContain(`FOREACH c IN ARRAY ARRAY[${SCHEMAS.map((s) => `'${s}'`).join(', ')}] LOOP`);
    expect(post).toContain("RAISE EXCEPTION 'domain roles: PUBLIC has USAGE on schema % (COMMERCE-OWNER-1 R-13)'");
    expect(post.match(/AND NOT pg_has_role\(ro\.oid, '([a-z_]+)', 'MEMBER'\)/g)).toEqual(["AND NOT pg_has_role(ro.oid, 'aramo_commerce_rw', 'MEMBER')"]);
    for (const kind of ["has_schema_privilege(ro.oid, c, 'USAGE,CREATE')", 'has_table_privilege(ro.oid', 'has_sequence_privilege(ro.oid', 'FROM pg_default_acl d']) {
      expect(post).toContain(kind);
    }
    expect(post).toContain("RAISE EXCEPTION 'domain roles: % holds a privilege in schema % (COMMERCE-OWNER-1 R-13: aramo_commerce_rw only)'");
  });

  it('the documents A3-9 check stops requiring the entitlement read once the gate is on', () => {
    expect(block('verify')).toContain(`AND (schemaname <> 'entitlement' OR ${GATE} <> 'on')`);
  });
});
