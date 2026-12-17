import { randomUUID } from 'node:crypto';

import type { InMemoryOrgService } from '@aramo/common';
import { fakeOrgPlatformConsole } from '@aramo/common';
import { RoleChangeApplyError, type CommercialOrgDirectory, type CommercialPlatformRoleSync } from '@aramo/commerce-contracts';
import type { Client } from 'pg';

// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only: COMMERCIAL_ORG_DIRECTORY as commerce-service binds it (COMMERCE-OWNER-1 S4c; platform-admin's binding retired S6b)
import { commerceCommercialOrgDirectory } from '../../../../commerce-service/src/app/org/commerce-org-directory.module.js';
// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only real-Postgres support shared with the libs/subscription CCP specs (TD-A3-19 precedent)
import { CCP_BUNDLES, PLATFORM_TENANT, TENANT_1, TENANT_2, attest, humanRef } from '../../../../../libs/subscription/src/tests/support/ccp-a3-database.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-8 / S7 — the CCP (commercial control plane) layer
// over platform-admin's ONE org contract fake (support/org-contract-fake.ts). The CCP services keep their own state in
// the `subscription` schema (real Postgres in the gated specs); every organization fact they need — the platform
// operator roster, tenant and user names, tenant kind / status — is org-service's (COMMERCIAL_ORG_DIRECTORY, bound in
// production to the operator-console contract). These helpers seed those facts on the fake instead of identity rows:
//   - seedCcpOrg: the CCP role bundles (CCP-A1 §4.1 matrix, restated in ccp-a3-database CCP_BUNDLES), the platform
//     sentinel tenant and the two commercial tenants the subscription fixtures use;
//   - addFakeOperator / grantFakeRole / revokeFakeRole: a platform operator (the D9 attestation stays a subscription
//     row, written by ccp-a3-database `attest`);
//   - ccpOrgDirectory: COMMERCIAL_ORG_DIRECTORY exactly as commerce-service binds it (commerceCommercialOrgDirectory, S4c;
//     platform-admin's commercialOrgDirectoryOf retired in S6b) over the fake's directory and console reads;
//   - fakeCommercialPlatformRoleSync: the identity side of the governed role change (COMMERCE-OWNER-1 S4d) — see below.

/** The CCP role catalog and the three tenants the subscription fixtures reference. */
export function seedCcpOrg(org: InMemoryOrgService): InMemoryOrgService {
  org.defineRoles(CCP_BUNDLES);
  org.seedTenant({ tenant_id: PLATFORM_TENANT, name: 'Aramo Platform' });
  org.seedTenant({ tenant_id: TENANT_1, name: 'Tenant One' });
  org.seedTenant({ tenant_id: TENANT_2, name: 'Tenant Two' });
  return org;
}

/**
 * Empties the fake's organization state and re-seeds the CCP catalog and tenants: the counterpart of a spec re-applying
 * the schema per test (the services keep the same fake instance, so it is reset, not replaced).
 */
export function resetCcpOrg(org: InMemoryOrgService): InMemoryOrgService {
  org.tenants.clear();
  org.users.clear();
  org.memberships.length = 0;
  org.roleScopes.clear();
  org.authzVersions.clear();
  org.auditEvents.length = 0;
  org.calls.length = 0;
  return seedCcpOrg(org);
}

/** A commercial tenant on the fake (the counterpart of an `identity` Tenant fixture row); returns its id. */
export function seedFakeTenant(org: InMemoryOrgService, name: string, kind = 'BUSINESS'): string {
  const tenant_id = randomUUID();
  org.seedTenant({ tenant_id, name, kind });
  return tenant_id;
}

/**
 * A platform operator holding `roles` in the sentinel tenant (the fake's counterpart of ccp-a3-database `addOperator`:
 * same email shape); attested (D9, a subscription row) unless `attested: false`.
 */
export async function addFakeOperator(org: InMemoryOrgService, pg: Client, roles: readonly string[], opts: { attested?: boolean; id?: string; human?: string } = {}): Promise<string> {
  const id = opts.id ?? randomUUID();
  org.seedUser({ user_id: id, tenant_id: PLATFORM_TENANT, email: `${id}@ops.test` });
  org.seedMembership({ tenant_id: PLATFORM_TENANT, user_id: id, role_keys: [...roles] });
  if (opts.attested !== false) await attest(pg, id, opts.human ?? `human:${id}`);
  return id;
}

function platformMembership(org: InMemoryOrgService, user_id: string) {
  const m = org.memberships.find((x) => x.tenant_id === PLATFORM_TENANT && x.user_id === user_id && x.site_id === null);
  if (m === undefined) throw new Error(`ccp-org-fake: ${user_id} is not a platform operator`);
  return m;
}

/** Adds `role` to the operator's platform membership (a fixture edit, as ccp-a3-database grantRole: no version bump). */
export function grantFakeRole(org: InMemoryOrgService, user_id: string, role: string): void {
  const m = platformMembership(org, user_id);
  if (!m.role_keys.includes(role)) m.role_keys = [...m.role_keys, role];
}

/** Removes `role` from the operator's platform membership (a fixture edit, as ccp-a3-database revokeRole). */
export function revokeFakeRole(org: InMemoryOrgService, user_id: string, role: string): void {
  const m = platformMembership(org, user_id);
  m.role_keys = m.role_keys.filter((k) => k !== role);
}

/** The role keys the operator holds in the sentinel tenant (sorted; the identity `rolesOf` query's counterpart). */
export function fakeRolesOf(org: InMemoryOrgService, user_id: string): string[] {
  return org.roleKeysOf(PLATFORM_TENANT, user_id);
}

/** COMMERCIAL_ORG_DIRECTORY as platform-admin binds it, over the fake's operator-console reads. */
export function ccpOrgDirectory(org: InMemoryOrgService): CommercialOrgDirectory {
  return commerceCommercialOrgDirectory(org.directory, fakeOrgPlatformConsole(org));
}

/**
 * COMMERCE-OWNER-1 S4d (D-3, RQ-1) — the identity side of the governed CCP role change over the fake: org-service's
 * roles/replace, governed platform mode, as commerce-service's binding sees it (COMMERCIAL_PLATFORM_ROLE_SYNC). The
 * change request, its NC-5 re-check, the D9 attestation and the role-sync record are the REAL service's, in
 * `subscription`; this keeps the organization's part: the subject's active platform membership, the difference applied
 * against the LIVE roles (with the authorization-version bump every identity role write makes), the last-owner refusal,
 * `dry_run` keeping nothing — and org-service's permanent refusals as the binding raises them (RoleChangeApplyError).
 */
export function fakeCommercialPlatformRoleSync(org: InMemoryOrgService): CommercialPlatformRoleSync {
  return {
    replace: async (input) => {
      const member = org.memberships.find((m) => m.tenant_id === PLATFORM_TENANT && m.user_id === input.user_id && m.site_id === null && m.is_active);
      if (member === undefined || org.users.get(input.user_id)?.is_active === false) throw new RoleChangeApplyError('SUBJECT_NOT_PLATFORM_MEMBER', { user_id: input.user_id });
      for (const k of input.add) if (!org.roleScopes.has(k)) throw new RoleChangeApplyError('ROLE_NOT_IN_CATALOG', { role_key: k });
      const before = [...member.role_keys].sort();
      const after = [...new Set([...before.filter((k) => !input.remove.includes(k)), ...input.add])].sort();
      if (before.includes('platform_owner') && !after.includes('platform_owner')) {
        const others = org.memberships.filter((m) => m.tenant_id === PLATFORM_TENANT && m.is_active && m.user_id !== input.user_id && m.role_keys.includes('platform_owner'));
        if (others.length === 0) throw new RoleChangeApplyError('PLATFORM_LAST_OWNER', {});
      }
      const changed = before.join(',') !== after.join(',');
      if (changed && !input.dry_run) {
        member.role_keys = after;
        member.updated_at = org.now();
        org.bumpAuthzVersion(PLATFORM_TENANT, input.user_id);
      }
      return { changed, before_role_keys: before, role_keys: after };
    },
  };
}

/** The D9 human reference hash (re-exported for specs that build a ROLE_GRANT payload). */
export { humanRef };
