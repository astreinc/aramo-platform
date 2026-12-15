import { InMemoryOrgService } from '@aramo/common';

import { PACT_TENANT_ID, type OrgAdminSeeder } from './org-admin-fixtures.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-8 — the aramo-core verifier's organization
// facts (pact/provider/src/verify-api.ts, apps/ats-service).
//
// ats-service reads organization data only through org-service's contracts (ORG_IDENTITY_DIRECTORY, the
// ORG_TENANT_STATUS_READER the write freeze reads, ORG_AUDIT_EVENT_WRITER; signed HTTP clients in
// production). The verifier has no org-service, so it binds those tokens to ONE shared contract fake
// (@aramo/common InMemoryOrgService, as apps/ats-service's own specs do) and its states seed the facts here
// instead of identity rows. The seeds keep the values the identity rows had:
//   - tenant(): the 'Astre Consulting' tenant, PROVISIONED (the status column's default), never replaced;
//   - backfillActiveTenant(): before every replayed request, an ACTIVE tenant ONLY when the interaction
//     seeded none (the write-freeze backfill);
//   - user(): a user of the pact tenant; a user seeded without its tenant finds the tenant the backfill
//     would have written before the request;
//   - membership() / role() / membershipRole(): the membership carries the role keys.
// reset() empties the fake (the states' resetAllRows).
export class PactAtsOrg implements OrgAdminSeeder {
  readonly org = new InMemoryOrgService();
  /** role id → role key (identity."Role" ids the states pass). */
  private readonly roleKeys = new Map<string, string>();

  reset(): void {
    const o = this.org;
    o.tenants.clear();
    o.users.clear();
    o.memberships.length = 0;
    o.roleScopes.clear();
    o.signCustomRoles.clear();
    o.authzVersions.clear();
    o.managementEdges.length = 0;
    o.teams.length = 0;
    o.auditEvents.length = 0;
    o.calls.length = 0;
    o.verifiedEmails.clear();
    o.domainClaims.clear();
    o.personalInvites.length = 0;
    o.unavailable = false;
    this.roleKeys.clear();
  }

  /** The write-freeze backfill: an ACTIVE tenant only when the interaction seeded none. */
  backfillActiveTenant(): void {
    if (!this.org.tenants.has(PACT_TENANT_ID)) {
      this.org.seedTenant({ tenant_id: PACT_TENANT_ID, name: 'pact-write-freeze', status: 'ACTIVE', is_active: true });
    }
  }

  async tenant(): Promise<void> {
    if (!this.org.tenants.has(PACT_TENANT_ID)) {
      this.org.seedTenant({ tenant_id: PACT_TENANT_ID, name: 'Astre Consulting', status: 'PROVISIONED', is_active: true });
    }
  }

  async user(params: { id: string; email: string; displayName?: string; tenantId?: string }): Promise<void> {
    if (this.org.users.has(params.id)) return;
    const tenant_id = params.tenantId ?? PACT_TENANT_ID;
    if (tenant_id === PACT_TENANT_ID) this.backfillActiveTenant();
    this.org.seedUser({ user_id: params.id, tenant_id, email: params.email, display_name: params.displayName ?? null });
  }

  async membership(params: { id: string; userId: string; isActive?: boolean; inviteStatus?: string }): Promise<void> {
    if (this.org.memberships.some((m) => m.membership_id === params.id)) return;
    this.org.seedMembership({
      membership_id: params.id,
      tenant_id: PACT_TENANT_ID,
      user_id: params.userId,
      is_active: params.isActive ?? true,
      invite_status: params.inviteStatus ?? 'ACTIVE',
      role_keys: [],
    });
  }

  async role(params: { id: string; key: string }): Promise<void> {
    if (this.roleKeys.has(params.id)) return;
    this.roleKeys.set(params.id, params.key);
    if (!this.org.roleScopes.has(params.key)) this.org.defineRoles({ [params.key]: [] });
  }

  async membershipRole(params: { id: string; membershipId: string; roleId: string }): Promise<void> {
    const membership = this.org.memberships.find((m) => m.membership_id === params.membershipId);
    const key = this.roleKeys.get(params.roleId);
    if (membership === undefined || key === undefined) throw new Error(`pact state: membership ${params.membershipId} or role ${params.roleId} not seeded`);
    if (!membership.role_keys.includes(key)) membership.role_keys.push(key);
  }
}
