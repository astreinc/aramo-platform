// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the raw SQL texts of the commerce schemas stay with their owner
// (libs/subscription, scope:commerce): libs/commerce-contracts carries database-free code only.

/** The residual-authority rows, as SQL over one snapshot (both readers run the same text). */
export const RESIDUAL_AUTHORITY_SQL = `SELECT ts.tenant_id::text AS tenant_id, ts.product_key, 'GRACE' AS kind, ts.grace_until AS until
     FROM subscription."TenantSubscription" ts
    WHERE ts.ended_at IS NOT NULL AND ts.composition_role = 'BASE' AND ts.grace_until > $1::timestamptz
   UNION ALL
   SELECT se.tenant_id::text AS tenant_id, se.product_key, 'SUPPORT_OVERLAY' AS kind, se.extends_until AS until
     FROM subscription."SupportExtension" se
    WHERE se.removed_at IS NULL AND se.extends_until > $1::timestamptz`;

/** CCP PLAN_CREATE (PC-6) — the per-plan-key lock shared by create and apply (commercial-catalog-apply.service.ts). */
export const PLAN_CREATE_KEY_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('ccp:plan_create:' || $1::text, 0))`;

/** One lock for every policy write (the CCP-A2 repository's key). */
export const POLICY_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('subscription.commercial_policy'))`;
