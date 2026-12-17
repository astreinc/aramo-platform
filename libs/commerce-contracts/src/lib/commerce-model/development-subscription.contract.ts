// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of development-subscription.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// Multi-Provider directive §B — the governed development/test entitlement path.
// It opens a DEVELOPMENT-source subscription for a local or test tenant so the
// allowance can be exercised end to end. It refuses to run anywhere that looks
// like production: commercial access is never granted silently.

export const AramoSignIncludedPlanKey = 'aramo-sign-included-v1';

// Commercial Plans Amendment A1 — the self-service catalog plans.
export const AramoSignStandardBusinessPlanKey = 'aramo-sign-standard-business-v1';

export const AramoSignStandardProfessionalPlanKey = 'aramo-sign-standard-professional-v1';

export function assertNotProduction(env: NodeJS.ProcessEnv): void {
  const node = (env['NODE_ENV'] ?? '').toLowerCase();
  const aramo = (env['ARAMO_ENV'] ?? '').toLowerCase();
  if (node === 'production' || aramo === 'prod' || aramo === 'production') {
    throw new Error('development subscriptions are refused in production (NODE_ENV/ARAMO_ENV)');
  }
  if (aramo !== 'local' && aramo !== 'test') {
    throw new Error('development subscriptions need ARAMO_ENV=local or ARAMO_ENV=test');
  }
}
