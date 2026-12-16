import { v7 as uuidv7 } from 'uuid';

import type { PrismaService } from '../prisma/prisma.service.js';

import type { CommercialAuditRepository } from './commercial-audit.repository.js';
import { CommercialChangeRequestService, type CommercialClock } from './commercial-change-request.service.js';
import { requirePlatformRoles, type CommercialPlatformRoles } from './commercial-org-directory.port.js';
import type { CommercialOperatorRepository } from './commercial-operator.repository.js';
import type { CommercialPlatformRoleSync, CommercialPlatformRoleSyncResult } from './commercial-platform-role-sync.port.js';
import type { CommercialPolicyRepository } from './commercial-policy.repository.js';
import { RoleChangeApplyError, isPlatformLastOwnerViolation } from './commercial-role-change.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + RQ-1 (S4d) — TEST SUPPORT ONLY. In production the identity side of a
// governed role change is org-service's roles/replace (governed platform mode), reached through
// COMMERCIAL_PLATFORM_ROLE_SYNC (commerce-service binds the signed client). The gated DB specs have one database for
// both sides, so they bind the port in-process over the platform-role port of the org directory they already use
// (libs/identity's in-process SQL in those specs): the same rules org-service applies — the active platform
// membership (locked), the difference applied against the LIVE roles, each write with its AuthorizationVersion bump,
// the last-effective-platform_owner trigger, `dry_run` rolled back — with org-service's refusals mapped as the
// commerce-service binding maps them (permanent = RoleChangeApplyError). Production code never binds this.

const sorted = (keys: readonly string[]): string[] => [...new Set(keys)].sort();

export function inProcessPlatformRoleSync(prisma: PrismaService, roles: CommercialPlatformRoles): CommercialPlatformRoleSync {
  return {
    replace: async (input) => {
      const ROLLBACK = Symbol('dry-run rollback');
      let out: CommercialPlatformRoleSyncResult | undefined;
      try {
        await prisma.$transaction(async (tx) => {
          const s = await roles.subject({ platform_tenant_id: input.platform_tenant_id, user_id: input.user_id, lock: true }, tx);
          if (!s.is_platform_member || s.membership_id === null) throw new RoleChangeApplyError('SUBJECT_NOT_PLATFORM_MEMBER', { user_id: input.user_id });
          const before = sorted(s.role_keys);
          const after = sorted([...before.filter((k) => !input.remove.includes(k)), ...input.add]);
          for (const role_key of before.filter((k) => !after.includes(k))) {
            const w = await roles.revoke(tx, { platform_tenant_id: input.platform_tenant_id, membership_id: s.membership_id, user_id: input.user_id, role_key });
            if (!w.ok) throw new RoleChangeApplyError(w.reason === 'ROLE_NOT_IN_CATALOG' ? 'ROLE_NOT_IN_CATALOG' : 'ROLE_CHANGE_REFUSED', { role_key });
          }
          for (const role_key of after.filter((k) => !before.includes(k))) {
            const w = await roles.grant(tx, { platform_tenant_id: input.platform_tenant_id, membership_id: s.membership_id, user_id: input.user_id, role_key, id: uuidv7() });
            if (!w.ok) throw new RoleChangeApplyError(w.reason === 'ROLE_NOT_IN_CATALOG' ? 'ROLE_NOT_IN_CATALOG' : 'ROLE_CHANGE_REFUSED', { role_key });
          }
          out = { changed: before.join(',') !== after.join(','), before_role_keys: before, role_keys: after };
          if (input.dry_run) throw ROLLBACK;
        });
      } catch (e) {
        if (e !== ROLLBACK) {
          if (isPlatformLastOwnerViolation(e)) throw new RoleChangeApplyError('PLATFORM_LAST_OWNER', {});
          throw e;
        }
      }
      return out as CommercialPlatformRoleSyncResult;
    },
  };
}

/** A change-request service whose role sync is the in-process binding over its operators' org directory. */
export function changeRequestsWithInProcessRoleChange(
  prisma: PrismaService,
  audit: CommercialAuditRepository,
  policies: CommercialPolicyRepository,
  operators: CommercialOperatorRepository,
  clock?: CommercialClock,
): CommercialChangeRequestService {
  const sync = inProcessPlatformRoleSync(prisma, requirePlatformRoles(operators.orgDirectory()));
  return new CommercialChangeRequestService(prisma, audit, policies, operators, clock, undefined, undefined, sync);
}
