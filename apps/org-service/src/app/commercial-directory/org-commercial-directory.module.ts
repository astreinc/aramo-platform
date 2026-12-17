import { Global, Module } from '@nestjs/common';
import { IdentityCoreModule, OrgPlatformConsoleReadsService, inProcessCommercialPlatformRoles, type OperatorRosterClient } from '@aramo/identity';
import { COMMERCIAL_ORG_DIRECTORY, type CommercialOrgDirectory } from '@aramo/commerce-contracts';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 + R-7 — org-service is the owner of the identity
// schema and hosts the commercial (CCP) work that runs in-process here (the role change and the platform-owner
// bootstrap, PO ruling H2), so it binds the commercial organization directory to its OWN reads: tenants and users
// through OrgPlatformConsoleReadsService, and the live operator roster inside the caller's subscription transaction
// (org-service's login reaches `subscription` + `identity` in one transaction) with FOR SHARE when `lock` — the
// pre-D-7(b) semantics, unchanged. @Global so SubscriptionModule's services resolve it wherever it is imported.
// R-6 — the platform-role port (the CCP role change, the platform-owner bootstrap, the roster's last-owner flag) is
// bound here too: libs/identity's in-process implementation, run on the caller's subscription transaction client.
export function inProcessCommercialOrgDirectory(reads: OrgPlatformConsoleReadsService): CommercialOrgDirectory {
  return {
    tenants: async (ids) => {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return new Map();
      const { tenants } = await reads.tenantsBatch({ tenant_ids: unique });
      return new Map(tenants.map((t) => [t.tenant_id, { tenant_id: t.tenant_id, name: t.name, slug: t.slug, kind: t.kind, status: t.status }]));
    },
    users: async (ids) => {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return new Map();
      const { users } = await reads.usersBatch({ user_ids: unique });
      return new Map(users.map((u) => [u.user_id, u]));
    },
    operators: (q, tx) => reads.operatorRoster(q.platform_tenant_id, q.user_ids, q.lock, tx as OperatorRosterClient | undefined),
    platformRoles: inProcessCommercialPlatformRoles(),
  };
}

@Global()
@Module({
  imports: [IdentityCoreModule],
  providers: [
    {
      provide: COMMERCIAL_ORG_DIRECTORY,
      useFactory: (reads: OrgPlatformConsoleReadsService): CommercialOrgDirectory => inProcessCommercialOrgDirectory(reads),
      inject: [OrgPlatformConsoleReadsService],
    },
  ],
  exports: [COMMERCIAL_ORG_DIRECTORY],
})
export class OrgCommercialDirectoryModule {}
