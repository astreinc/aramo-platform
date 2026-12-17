import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-7 / R-10 (S6) — the identity grants of
// deploy/db-roles/aramo-domain-roles.sql, read as text (the Postgres-backed postcondition runs only in the
// reviewed rollout / CI integration). identity is org-service's: aramo_org_rw keeps full DML; the revoke is
// the LAST release step, so it is gated on the database setting aramo.identity_owner_only (migrate-prod.sh
// re-runs the script after every migration run, before the new images are up; PO 2026-12-15: a one-way
// release-order switch). With the gate on, aramo_ats_rw, aramo_sign_rw, aramo_auth_rw, aramo_platform_rw and
// aramo_documents_rw reach nothing in identity and no other role but aramo_org_rw does. aramo_sign_rw's revoke
// (formerly the S6 HALT) completes now that the Sign archive guard's account-deletion check runs in Sign's code
// against org-service (PO ruling 2026-12-15, sign migration 20261215150000_sign_legacy_render_guard_lock).

const SQL = readFileSync(resolve(__dirname, '../../../../deploy/db-roles/aramo-domain-roles.sql'), 'utf8');
const GATE = "coalesce(current_setting('aramo.identity_owner_only', true), '')";

function block(name: string): string {
  const start = SQL.indexOf(`DO $${name}$`);
  const end = SQL.indexOf(`$${name}$;`, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return SQL.slice(start, end);
}

describe('D-7(b) S6 — identity reachable only by aramo_org_rw (aramo-domain-roles.sql)', () => {
  it('aramo_org_rw keeps identity in its only-list (full DML through the plan)', () => {
    expect(SQL).toMatch(/'aramo_org_rw',\s*jsonb_build_object\('mode', 'only',\s*'schemas', jsonb_build_array\('identity',/);
  });

  it('with the gate on, identity joins the all_except lists of aramo_ats_rw, aramo_auth_rw and aramo_platform_rw and leaves aramo_sign_rw\'s only-list, before the plan runs', () => {
    const grants = block('grants');
    expect(grants).toContain(`IF ${GATE} = 'on' THEN`);
    for (const role of ['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw']) {
      expect(grants).toContain(`plan := jsonb_set(plan, '{${role},schemas}', (plan -> '${role}' -> 'schemas') || '["identity"]'::jsonb);`);
      expect(SQL).toMatch(new RegExp(`'${role}',\\s*jsonb_build_object\\('mode', 'all_except'`));
    }
    expect(grants).toContain(`plan := jsonb_set(plan, '{aramo_sign_rw,schemas}', (plan -> 'aramo_sign_rw' -> 'schemas') - 'identity');`);
    expect(SQL).toMatch(/'aramo_sign_rw',\s*jsonb_build_object\('mode', 'only'/);
    const gate = grants.slice(grants.indexOf(`IF ${GATE} = 'on' THEN`), grants.indexOf('END IF;', grants.indexOf(`IF ${GATE} = 'on' THEN`)));
    expect(gate).toContain(`'{aramo_sign_rw,schemas}'`);
    expect(grants.lastIndexOf('jsonb_set(plan')).toBeLessThan(grants.indexOf('FOR role IN SELECT jsonb_object_keys(plan)'));
  });

  it('with the gate on, $documents_reads$ grants nothing in identity (the plan already revoked it)', () => {
    const reads = block('documents_reads');
    expect(reads).toContain(`AND ${GATE} <> 'on' THEN`);
    expect(reads.indexOf(`${GATE} <> 'on'`)).toBeLessThan(reads.indexOf('GRANT USAGE ON SCHEMA identity TO aramo_documents_rw'));
  });

  it('PUBLIC holds nothing on identity (unconditional, every run)', () => {
    const pub = block('public');
    expect(pub).toContain('REVOKE ALL ON SCHEMA identity FROM PUBLIC;');
    expect(pub).toContain('REVOKE ALL ON ALL TABLES IN SCHEMA identity FROM PUBLIC;');
  });

  it('the postcondition proves the owner, PUBLIC and — with the gate on — every revoked role', () => {
    const verify = block('verify');
    expect(verify).toContain("RAISE EXCEPTION 'domain roles: aramo_org_rw needs USAGE on schema identity");
    expect(verify).toContain("RAISE EXCEPTION 'domain roles: PUBLIC has USAGE on schema identity");
    expect(verify).toContain("FOREACH r IN ARRAY ARRAY['aramo_ats_rw', 'aramo_sign_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_documents_rw'] LOOP");
    for (const check of ['still has USAGE on schema identity', 'reaches % (D-7(b) R-7: aramo_org_rw only)', 'keeps a privilege on sequence % (D-7(b) R-7)', 'keeps a default privilege in schema identity']) {
      expect(verify).toContain(check);
    }
  });

  it('with the gate on, the postcondition proves no other role at all holds an identity privilege (aramo_org_rw only)', () => {
    const verify = block('verify');
    const generic = verify.slice(verify.indexOf('-- Every other role:'));
    expect(generic).toContain('FROM pg_roles ro');
    expect(generic).toContain("AND NOT pg_has_role(ro.oid, 'aramo_org_rw', 'MEMBER')");
    for (const kind of ["has_schema_privilege(ro.oid, 'identity', 'USAGE,CREATE')", 'has_table_privilege(ro.oid', 'has_sequence_privilege(ro.oid', 'FROM pg_default_acl d']) {
      expect(generic).toContain(kind);
    }
    expect(generic).toContain("RAISE EXCEPTION 'domain roles: % holds a privilege in schema identity (D-7(b) R-7: aramo_org_rw only)'");
  });

  it('aramo_sign_rw is revoked like the others: no exemption left in the postcondition (the S6 HALT is closed)', () => {
    // (up to the COMMERCE-OWNER-1 R-13 postcondition, which proves the commerce schemas the same way.)
    const v = block('verify');
    const generic = v.slice(v.indexOf('-- Every other role:'), v.indexOf('COMMERCE-OWNER-1 (LOCKED bddec0fe) R-13 (S6)'));
    expect(generic.match(/AND NOT pg_has_role\(ro\.oid, '([a-z_]+)', 'MEMBER'\)/g)).toEqual([
      "AND NOT pg_has_role(ro.oid, 'aramo_org_rw', 'MEMBER')",
    ]);
    expect(block('verify')).not.toContain('HALTED');
    expect(block('grants')).not.toContain('HALTED');
  });

  it('the Sign archive guard that made the HALT reads nothing outside sign any more (the latest definition)', () => {
    const MIG = '../../../../libs/sign/prisma/migrations/20261215150000_sign_legacy_render_guard_lock/migration.sql';
    const code = readFileSync(resolve(__dirname, MIG), 'utf8').split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');
    expect(code).toContain('CREATE OR REPLACE FUNCTION "sign".legacy_render_record_guard()');
    expect(code).not.toMatch(/identity/i);
  });
});
