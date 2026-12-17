import { type AllowanceThreshold } from '../subscription/subscription-views.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of allowance.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// Multi-Provider directive §B/§C — the tenant allowance authority.
//
// Protocol (dispatch crosses a process/DB boundary, so no distributed transaction):
//   reserve  → under a per-(tenant, allowance) advisory lock, count CONSUMED +
//              RESERVED rows of the current period; refuse at the limit, else
//              insert a RESERVED row keyed by the stable send identity.
//   consume  → RESERVED → CONSUMED once the provider ACCEPTED the send (and the
//              usage event is written to the metering stream in the same tx).
//   release  → RESERVED → RELEASED when the send definitively failed before
//              acceptance. A CONSUMED row is never released (void/decline/expiry
//              after a send still count).
// A RESERVED row past `reserved_until` stays counted until the caller resolves it
// (resolveStale), so an unknown outcome can never let the tenant exceed the limit.
// The send identity is unique per tenant/allowance: retries and duplicate events
// never charge twice.
//
// CCP-A4 (MP-A2 N-11) — every operation takes the product explicitly (a required
// BillableProductKey, no defaulting overload) and resolves ONLY that product's open BASE
// subscription. The allowance key must belong to that product (sign.envelopes → sign).
//
// CCP-A5 (MP-A2 N-3(c), N-18) — the limit and the day window come from the subscription's
// PINNED plan version (checksum-verified, fail closed), so publishing a later version never
// changes an existing subscriber's allowance (grandfathering). v1 = the live rows (N-19).


/** Personal Free v1.1 §4 — the day window: any 24 hours, counted from the same ledger. */
export const DAY_WINDOW_MS = 24 * 60 * 60 * 1000;

// Aramo Sign launch — the effective-entitlement rule (Aramo authoritative):
// TRIALING / ACTIVE send; PAST_DUE sends only until its grace ends; INCOMPLETE and
// CANCELED never send. Signing of already-sent envelopes is never gated here.
export function subscriptionSends(sub: { status: string; grace_until: Date | null }, at: Date): boolean {
  if (sub.status === 'TRIALING' || sub.status === 'ACTIVE') return true;
  if (sub.status === 'PAST_DUE') return sub.grace_until !== null && sub.grace_until.getTime() > at.getTime();
  return false;
}

/** Warning at 80% of the allowance, exhausted at 100%. */
export function thresholdOf(used: number, limit: number): AllowanceThreshold {
  if (used >= limit) return 'EXHAUSTED';
  if (limit > 0 && used * 5 >= limit * 4) return 'WARNING';
  return 'OK';
}
