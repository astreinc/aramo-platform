// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of legal-acceptance.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

/** The context_ref of an IN_APP acceptance: one per tenant and user. */
export function inAppContextRef(tenant_id: string, user_id: string): string {
  return `in_app:${tenant_id}:${user_id}`;
}
