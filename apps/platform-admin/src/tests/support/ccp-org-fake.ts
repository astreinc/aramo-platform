import { randomUUID } from 'node:crypto';

import type { InMemoryOrgService } from '@aramo/common';
import { fakeOrgPlatformConsole } from '@aramo/common';
import type { OrgPlatformCommands } from '@aramo/org-connections';
import type { CommercialOrgDirectory } from '@aramo/subscription';
import type { Client } from 'pg';

import { commercialOrgDirectoryOf } from '../../app/platform/org-platform-commands.module.js';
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
//   - ccpOrgDirectory: COMMERCIAL_ORG_DIRECTORY exactly as platform-admin binds it (commercialOrgDirectoryOf) over the
//     fake's console reads;
//   - fakeCommercialRoleChange: org-service's governed role-change command (PO ruling H2) over the fake — see below.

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
  return commercialOrgDirectoryOf(fakeOrgPlatformConsole(org));
}

/**
 * org-service's governed CCP role-change command (POST /internal/org/commercial/role-change/apply, PO ruling H2) over the
 * fake. In production org-service runs CommercialChangeRequestService.applyRoleChange in ONE transaction of its own login
 * (the request lock + integrity, the NC-5 apply-time re-check, the identity role write under the last-owner trigger, the
 * D9 attestation of a not-yet-attested grant subject, APPROVED → APPLYING → APPLIED and the audit events); libs/subscription
 * and org-service's own specs cover that (R-8 owner coverage). platform-admin only asks for it once the chain completes and
 * reports the answer, so this keeps the outcome the consumer relies on: the subject's role set on the fake (with the
 * authorization version bump every identity role write makes), the request APPLIED in `subscription`, the D9 attestation
 * row of a not-yet-attested grant subject, and the owner's refusal reasons (no APPLY_REFUSED event, no NC-5 re-check).
 */
export function fakeCommercialRoleChange(org: InMemoryOrgService, pg: Client): Pick<OrgPlatformCommands, 'applyCommercialRoleChange'> {
  return {
    applyCommercialRoleChange: async (req) => {
      const row = (await pg.query(`SELECT state, action_type, payload FROM subscription."CommercialChangeRequest" WHERE id = $1`, [req.change_request_id])).rows[0] as
        | { state: string; action_type: string; payload: { subject_user_id: string; role_key: string; human_ref_hash?: string } }
        | undefined;
      const refuse = (state: string, reason: string, detail: Record<string, unknown> = {}) => ({ change_request_id: req.change_request_id, applied: false, state, reason, detail });
      if (row === undefined) return refuse('UNKNOWN', 'NOT_FOUND');
      if (row.state !== 'APPROVED') return refuse(row.state, 'STATE_INVALID', { state: row.state });
      const { subject_user_id, role_key, human_ref_hash } = row.payload;
      const member = org.memberships.find((m) => m.tenant_id === PLATFORM_TENANT && m.user_id === subject_user_id && m.site_id === null && m.is_active);
      if (member === undefined || org.users.get(subject_user_id)?.is_active === false) return refuse(row.state, 'SUBJECT_NOT_PLATFORM_MEMBER');
      let next: string[];
      let attestation: string | null = null;
      if (row.action_type === 'ROLE_GRANT') {
        if (!org.roleScopes.has(role_key)) return refuse(row.state, 'ROLE_NOT_IN_CATALOG');
        if (member.role_keys.includes(role_key)) return refuse(row.state, 'ROLE_ALREADY_HELD');
        const attested = (await pg.query(`SELECT 1 FROM subscription."CommercialOperatorAttestation" WHERE user_id = $1 AND revoked_at IS NULL`, [subject_user_id])).rows.length > 0;
        if (!attested) {
          if (human_ref_hash === undefined) return refuse(row.state, 'ATTESTATION_CONFLICT', { reason: 'human_ref_missing' });
          attestation = human_ref_hash;
        }
        next = [...member.role_keys, role_key];
      } else {
        if (!member.role_keys.includes(role_key)) return refuse(row.state, 'ROLE_NOT_HELD');
        if (role_key === 'platform_owner') {
          const others = org.memberships.filter((m) => m.tenant_id === PLATFORM_TENANT && m.is_active && m.user_id !== subject_user_id && m.role_keys.includes('platform_owner'));
          if (others.length === 0) return refuse(row.state, 'PLATFORM_LAST_OWNER');
        }
        next = member.role_keys.filter((k) => k !== role_key);
      }
      // ONE transaction, as org-service's applyRoleChange: the D9 attestation of a not-yet-attested grant subject and
      // the request's APPROVED → APPLYING (counting the attempt) → APPLIED — the only path the request's guard trigger
      // admits for a role change (a direct APPROVED → APPLIED is refused by the DB). The fake's role write follows the
      // commit, so a refused transaction leaves the roster unchanged.
      await pg.query('BEGIN');
      try {
        if (attestation !== null) {
          await pg.query(
            `INSERT INTO subscription."CommercialOperatorAttestation" (id, user_id, human_ref_hash, statement_version, method, attested_by, attested_at) VALUES ($1, $2, $3, 'D9-v1', 'PLATFORM_OWNER', $4, now())`,
            [randomUUID(), subject_user_id, attestation, req.actor.user_id],
          );
        }
        await pg.query(`UPDATE subscription."CommercialChangeRequest" SET state = 'APPLYING', apply_attempts = apply_attempts + 1, updated_at = now() WHERE id = $1`, [req.change_request_id]);
        await pg.query(`UPDATE subscription."CommercialChangeRequest" SET state = 'APPLIED', applied_at = now(), updated_at = now() WHERE id = $1`, [req.change_request_id]);
        await pg.query('COMMIT');
      } catch (e) {
        await pg.query('ROLLBACK');
        throw e;
      }
      member.role_keys = next;
      member.updated_at = org.now();
      org.bumpAuthzVersion(PLATFORM_TENANT, subject_user_id);
      return { change_request_id: req.change_request_id, applied: true, state: 'APPLIED', reason: null, detail: {} };
    },
  };
}

/** The D9 human reference hash (re-exported for specs that build a ROLE_GRANT payload). */
export { humanRef };
