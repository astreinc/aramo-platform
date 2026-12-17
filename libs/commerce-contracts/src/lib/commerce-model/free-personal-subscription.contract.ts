import { type PersonalSignupMode } from '../subscription/subscription-views.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of free-personal-subscription.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// Aramo-Sign-Personal-Free-Launch-Directive-v1_1-LOCKED §4 — the FREE subscription
// of a Personal Free tenant.
//
//   plan    aramo-sign-free-personal-v1 (the catalog row stays INACTIVE and not
//           sellable: it is never offered or purchasable; FREE is a system act)
//   source  FREE — no billing provider, no provider objects, no charge, no trial,
//           no automatic paid conversion (a CHECK forbids billing linkage)
//   when    only for a PERSONAL tenant that is ACTIVE (federated binding done,
//           §3.6) and only while SIGN_PERSONAL_SIGNUP_MODE is not `off` (§10)
// Idempotent: a tenant that already has an open subscription keeps it.
// CCP-A4 (MP-A2 N-11) — the product is explicit (the FREE plan is a Sign plan; a plan of
// another product is refused) and only that product's open BASE subscription is read.

export const FreePersonalPlanKey = 'aramo-sign-free-personal-v1';

export const FREE_SUBSCRIPTION_SOURCE = 'FREE';

/** SIGN_PERSONAL_SIGNUP_MODE — unset or anything unrecognised is `off` (fail closed). */
export function personalSignupMode(env: NodeJS.ProcessEnv = process.env): PersonalSignupMode {
  const v = env['SIGN_PERSONAL_SIGNUP_MODE']?.trim().toLowerCase();
  return v === 'invite' || v === 'open' ? v : 'off';
}
