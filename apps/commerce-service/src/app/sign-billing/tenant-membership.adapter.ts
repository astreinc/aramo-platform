import { Inject, Injectable } from '@nestjs/common';
import { ORG_IDENTITY_DIRECTORY, listAllOrgTenantUsers, type OrgIdentityDirectory } from '@aramo/org-connections';
import { type TenantMembershipPort } from '@aramo/commerce-contracts';

// Aramo Sign Mobile M-A12 Amendment A1-2 (LOCKED) — in-app purchase needs the tenant to have exactly
// one active member (the purchaser). Read from identity: an active, not deactivated membership whose
// invitation is accepted. A pending invitation is not a member.
// D-7(b) R-3 — the roster comes from org-service's tenants/users contract (every page).
@Injectable()
export class TenantMembershipAdapter implements TenantMembershipPort {
  constructor(@Inject(ORG_IDENTITY_DIRECTORY) private readonly org: OrgIdentityDirectory) {}

  async activeMemberCount(tenant_id: string): Promise<number> {
    const users = await listAllOrgTenantUsers(this.org, tenant_id);
    return users.filter((u) => u.is_active && u.deactivated_at === null && (u.invite_status === 'ACCEPTED' || u.invite_status === 'ACTIVE')).length;
  }
}
