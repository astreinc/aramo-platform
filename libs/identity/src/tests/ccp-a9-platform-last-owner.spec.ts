import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { AramoError, IDENTITY_MIGRATIONS } from '@aramo/common';
import { describe, expect, it } from 'vitest';

import { PLATFORM_LAST_OWNER_DB_MARKER, isPlatformLastOwnerViolation, isTenantLastOwnerViolation, rethrowTenantLastOwner } from '../lib/util/tenant-last-owner.js';

// CCP-A9 (T2-F1-H3 Amendment A1 A1-4) — the identity side of the last-effective-platform_owner
// invariant: the migration's shape (cloned from ROLES-1; splitter-safe; no bypass) and the
// mapping of its DB refusal to 409 PLATFORM_LAST_OWNER. The trigger behaviour itself is proven
// on real Postgres in libs/subscription ccp-a9-bootstrap-role-change.integration.spec.ts
// (A9-LO-1…3).

const MIGRATION = resolve(__dirname, '../../prisma/migrations/20261025180000_ccp_a9_platform_last_owner_invariant/migration.sql');

describe('CCP-A9 platform last-owner invariant (identity)', () => {
  const sql = readFileSync(MIGRATION, 'utf8');
  const statements = sql
    .split('\n')
    .filter((l) => !l.startsWith('--') && l.trim().length > 0);

  it('A9-ID-1 covers role removal / re-point, membership deactivation / deletion / re-point and user deactivation, each ENABLE ALWAYS; no GUC, no skip flag', () => {
    for (const t of [
      'ccp_a9_platform_last_owner_role_delete',
      'ccp_a9_platform_last_owner_role_update',
      'ccp_a9_platform_last_owner_membership_delete',
      'ccp_a9_platform_last_owner_membership_update',
      'ccp_a9_platform_last_owner_user_update',
    ]) {
      expect(statements.filter((l) => l.startsWith('CREATE TRIGGER') && l.includes(`"${t}"`)), t).toHaveLength(1);
      expect(statements.filter((l) => l.includes(`ENABLE ALWAYS TRIGGER "${t}"`)), t).toHaveLength(1);
    }
    expect(sql).not.toMatch(/current_setting|set_config|session_replication_role\s*=/i);
    expect(sql).toContain(`pg_advisory_xact_lock(hashtext(''identity:platform_owner''))`);
  });

  it('A9-ID-0 registration — right after the CCP-A1 catalog migration, followed by the CCP-A1 Amendment A1 Finance amount scope and the Amendment A2 payment request scope (then only later, unrelated migrations: M-A7 privacy requests, Sign custom roles, Apple Go-Live, India Billing region policy); stamps in apply order', () => {
    const at = IDENTITY_MIGRATIONS.indexOf('libs/identity/prisma/migrations/20261024120000_ccp_a1_commercial_role_catalog/migration.sql');
    expect(IDENTITY_MIGRATIONS.slice(at + 4)).toEqual([
      'libs/identity/prisma/migrations/20261030030000_privacy_requests/migration.sql',
      'libs/identity/prisma/migrations/20261101150000_sign_custom_roles/migration.sql',
      // Apple Platform Go-Live W1 / A1 L-8 / W2 R-9.
      'libs/identity/prisma/migrations/20261108200000_external_identity_idp_apple/migration.sql',
      'libs/identity/prisma/migrations/20261108200100_pending_identity_link/migration.sql',
      'libs/identity/prisma/migrations/20261108200200_sign_personal_app_attest_key/migration.sql',
      // India Billing Regions + Razorpay §4.9 — the region policy CHECK admits 'IN'.
      'libs/identity/prisma/migrations/20261113110000_tenant_billing_region_policy_in/migration.sql',
      // SIGN-FREE-PARITY-1 S2 — TenantRiskState step-up code columns.
      'libs/identity/prisma/migrations/20261127130000_sign_sender_phone_step_up_code/migration.sql',
      // PHONE-AT-SIGNUP-1 — User phone + Business signup owner phone columns.
      'libs/identity/prisma/migrations/20261210120000_phone_at_signup/migration.sql',
      'libs/identity/prisma/migrations/20261210120100_signup_request_owner_phone/migration.sql',
      // Phase 3 (LOCKED) R-1 — tenant:admin:integrations (unrelated to CCP).
      'libs/identity/prisma/migrations/20261214120100_org_integrations_scope/migration.sql',
    ]);
    expect(IDENTITY_MIGRATIONS.slice(at, at + 4)).toEqual([
      'libs/identity/prisma/migrations/20261024120000_ccp_a1_commercial_role_catalog/migration.sql',
      'libs/identity/prisma/migrations/20261025180000_ccp_a9_platform_last_owner_invariant/migration.sql',
      'libs/identity/prisma/migrations/20261028060000_ccp_a1a1_finance_amount_scope/migration.sql',
      'libs/identity/prisma/migrations/20261028070000_ccp_a1a2_payment_request_scope/migration.sql',
    ]);
  });

  it('A9-ID-2 splitter-safe: every function body is a single-quoted one-line string (no dollar quoting, no double hyphen inside a body)', () => {
    expect(sql).not.toContain('$$');
    const fns = statements.filter((l) => l.startsWith('CREATE OR REPLACE FUNCTION'));
    expect(fns).toHaveLength(4);
    for (const f of fns) {
      expect(f.endsWith(`END';`)).toBe(true);
      expect(f.includes('--')).toBe(false);
    }
  });

  it('A9-ID-3 the DB refusal maps to 409 PLATFORM_LAST_OWNER; the tenant refusal keeps TENANT_LAST_OWNER; anything else is rethrown unchanged', () => {
    const platform = new Error(`${PLATFORM_LAST_OWNER_DB_MARKER}: the platform must keep at least one active platform_owner`);
    expect(isPlatformLastOwnerViolation(platform)).toBe(true);
    expect(isTenantLastOwnerViolation(platform)).toBe(false);
    let thrown: unknown;
    try {
      rethrowTenantLastOwner(platform, { operation: 'membership.deactivate', request_id: 'r' });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(AramoError);
    expect([(thrown as AramoError).code, (thrown as AramoError).statusCode, (thrown as AramoError).context.details]).toEqual([
      'PLATFORM_LAST_OWNER',
      409,
      { reason: 'platform_last_owner', operation: 'membership.deactivate' },
    ]);
    try {
      rethrowTenantLastOwner(new Error('tenant_last_owner: tenant x'), { operation: 'o' });
    } catch (e) {
      expect((e as AramoError).code).toBe('TENANT_LAST_OWNER');
    }
    const other = new Error('boom');
    expect(() => rethrowTenantLastOwner(other, { operation: 'o' })).toThrow(other);
  });
});
