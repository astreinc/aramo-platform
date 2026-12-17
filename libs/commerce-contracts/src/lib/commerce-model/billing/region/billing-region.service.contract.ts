import { type RegionEnableRefusal } from './billing-region.view.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of billing-region.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

/** A BILLING_REGION_CHANGE that cannot be applied: an invalid shape, an unknown region, or a G-3 refusal. */
export class BillingRegionChangeError extends Error {
  constructor(
    readonly reason: 'invalid_change' | 'region_not_supported' | RegionEnableRefusal,
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = 'BillingRegionChangeError';
  }
}

/** A stored region row is outside the model (a CHECK the code relies on did not hold): fail closed. */
export class BillingRegionIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BillingRegionIntegrityError';
  }
}
