import { Injectable, Inject } from '@nestjs/common';
import { COMMERCE_PLAN_ACCESS, type CommercePlanAccess } from '@aramo/commerce-contracts';

// IC-2 PR-6 — the LIVE product-entitlement read used by the mint/refresh gate
// and by the effective authorization resolver. A thin, uncached delegate
// (HF2 INV-4: enforcement never bypasses the entitlement store's owner): since
// COMMERCE-OWNER-1 S2 it reads through the commerce plan-access contract
// (COMMERCE_PLAN_ACCESS; the host's caller key, 1 s, fail closed), so an
// entitlement removed from the store is refused on the very next mint, refresh
// or request.
@Injectable()
export class TenantEntitlementReader {
  constructor(@Inject(COMMERCE_PLAN_ACCESS) private readonly entitlements: CommercePlanAccess) {}

  async getCapabilities(tenant_id: string): Promise<ReadonlySet<string>> {
    return this.entitlements.getCapabilities(tenant_id);
  }
}
