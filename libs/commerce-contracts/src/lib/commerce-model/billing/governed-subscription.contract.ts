// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of governed-subscription.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

/** The shared billing lock key (Conversion Rule §3.1). */
export function billingLockKey(tenant_id: string): string {
  return `billing:${tenant_id}`;
}

/**
 * Conversion Rule §3.1 — an open subscription row is GOVERNED when (a) source = 'MANUAL'.
 * (b) contract-linked rows (CCP-B4): the Contract insert guard (migration 20261026030000) admits
 * a contract only on an open MANUAL BASE row with no provider link, so (b) ⊆ (a) by construction
 * and this predicate needs no contract read. (c) rows opened or last changed by
 * an applied change request are MANUAL by construction in CCP-A6 (SUBSCRIPTION_OPEN writes a
 * MANUAL row; SUBSCRIPTION_CHANGE / _END act on MANUAL rows only). DEVELOPMENT and FREE rows
 * are not governed (§3.1).
 */
export function isGovernedSubscription(row: { source: string; ended_at: Date | null }): boolean {
  return row.ended_at === null && row.source === 'MANUAL';
}

/** The C-7(b) hold reason (BillingReconciliationFlag.reason) and the C-4 refusal detail. */
export const GOVERNED_SUBSCRIPTION_OPEN = 'governed_subscription_open';
