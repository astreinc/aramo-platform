import { Inject, Injectable, Logger } from '@nestjs/common';
import { IdentityService } from '@aramo/identity';
import { ORG_IDENTITY_DIRECTORY, type OrgIdentityDirectory } from '@aramo/org-connections';

// Aramo Sign launch — governed subscribing-owner activation (Final Implementation
// Authorization: provisioning integrity + commercial authority).
//
// Sender privilege never comes from account creation alone. When a paid
// subscription opens, the user who started that checkout (recorded server-side
// in the CheckoutIntent, never asserted by a browser) must be the organization
// owner. ROLES-1 PR-2 (Directive v1.0 LOCKED §3.4; Conforming Amendment 9): the
// subscribing owner is the tenant's `tenant_owner` — no product-level owner role
// (sign_owner) is granted any more. A subscriber who already holds tenant_owner is
// ALREADY; one holding the organization authority (tenant_owner or tenant_admin)
// but not tenant_owner receives it — only while they are STILL an active member of
// that tenant. Anyone else is left as is and the outcome is reported, never
// silently widened. Idempotent. (Checkout itself needs sign:billing:manage, which
// only tenant_owner holds, so the grant branch is a heal path, not a promotion
// route.)

export const SUBSCRIBING_OWNER_ROLE = 'tenant_owner';
const ORGANIZATION_AUTHORITY_ROLES = new Set(['tenant_owner', 'tenant_admin']);

export type OwnerActivationOutcome = 'GRANTED' | 'ALREADY' | 'NOT_MEMBER' | 'NOT_ORG_AUTHORITY' | 'FAILED';

@Injectable()
export class EsignOwnerActivationService {
  private readonly log = new Logger(EsignOwnerActivationService.name);

  constructor(
    // D-7(b) R-3 — the membership, the user and the role keys come from org-service's read contracts.
    // The role write below stays in-process until the S3 roles/replace command (R-4).
    @Inject(ORG_IDENTITY_DIRECTORY) private readonly org: OrgIdentityDirectory,
    private readonly identity: IdentityService,
  ) {}

  async activate(tenant_id: string, user_id: string, request_id: string): Promise<OwnerActivationOutcome> {
    try {
      const membership = await this.org.membership({ tenant_id, user_id }, request_id);
      if (membership === null || membership.is_active === false) return 'NOT_MEMBER';
      const user = await this.org.user({ tenant_id, user_id }, request_id);
      if (user === null || user.is_active === false) return 'NOT_MEMBER';
      const keys = membership.role_keys;
      if (keys.includes(SUBSCRIBING_OWNER_ROLE)) return 'ALREADY';
      if (!keys.some((k) => ORGANIZATION_AUTHORITY_ROLES.has(k))) return 'NOT_ORG_AUTHORITY';
      const role_keys = [...keys, SUBSCRIBING_OWNER_ROLE];
      const role_ids = await this.identity.resolveRoleIdsByKeys(role_keys);
      // replaceMembershipRoles runs the Sign-partition assignability gate (tenant
      // must hold `sign`) and bumps the principal's authz_version.
      // ROLES-1 PR-1/PR-2 (§4.2) — the grant of tenant_owner is a system act (the
      // provider-verified subscription), so it carries the 'system' owner authority.
      await this.identity.replaceMembershipRoles({
        membership_id: membership.membership_id,
        tenant_id,
        role_keys,
        role_ids,
        request_id,
        owner_role_authority: 'system',
      });
      this.log.log(`granted ${SUBSCRIBING_OWNER_ROLE} to the subscribing owner (tenant ${tenant_id})`);
      return 'GRANTED';
    } catch (err) {
      this.log.error(`subscribing-owner activation failed (tenant ${tenant_id}): ${(err as Error).message}`);
      return 'FAILED';
    }
  }
}
