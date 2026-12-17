import { billingTermOf, hasExplicitTerms, type PlanVersionContent, planVersionTerms } from '../plan-version.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of term-rollover.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// Aramo Sign Monthly and Annual-Commitment Pricing Directive v1.0 (LOCKED 2026-11-15) §3.4, ruling Q2 — after
// its 12-month commitment an ANNUAL_COMMIT subscription continues month to month at the plan's CURRENT
// MONTHLY price. In the LAST period of the commitment (the provider period end has reached the commitment
// end) and unless it is set to cancel, the Stripe subscription's item is moved to the MONTHLY price WITHOUT
// proration, so the first period after the commitment is billed at it. The row's term then moves to MONTHLY
// when the provider state is applied (webhook or the re-fetch below), never on the local call alone.
//
//   target   the plan's current PUBLISHED version when it carries explicit terms, else the row's own
//            version (it does: only a row sold on explicit terms has a term); its MONTHLY term's Stripe pin.
//            No MONTHLY pin: nothing is moved (reported as skipped) and the price stays as it is.
//   rule     termSwitchRefusal (Q4): ANNUAL_COMMIT → MONTHLY only once the commitment is reached.
//   scope    Stripe-billed SELF_SERVICE rows with term ANNUAL_COMMIT only. Legacy rows (no term), store and
//            Razorpay rows are never touched (Q3: existing subscriptions keep their terms).
//   safety   idempotent: the provider call carries a key per (row, commitment end), and a row already on the
//            target price is left as it is. Runs from the Sign billing reconcile worker (opt-in, dark).

export interface TermRolloverCounts {
  due: number;
  moved: number;
  skipped: number;
  failed: number;
}

/** The rows a run considers, as read (exported for the unit tests). */
export interface TermRolloverRow {
  id: string;
  plan_id: string;
  plan_version_id: string;
  term: string | null;
  source: string;
  billing_provider: string | null;
  billing_subscription_ref: string | null;
  cancel_at_period_end: boolean;
  commitment_end: Date | null;
  current_period_end: Date | null;
}

/** True when the row is in the last period of its ANNUAL_COMMIT commitment and continues afterwards. */
export function termRolloverDue(row: TermRolloverRow): boolean {
  return (
    row.term === 'ANNUAL_COMMIT' &&
    row.source === 'SELF_SERVICE' &&
    row.billing_provider === 'STRIPE' &&
    row.billing_subscription_ref !== null &&
    !row.cancel_at_period_end &&
    row.commitment_end !== null &&
    row.current_period_end !== null &&
    row.current_period_end.getTime() >= row.commitment_end.getTime()
  );
}

/** The version whose MONTHLY term the row continues at (Q2): the current published one with explicit terms, else its own. */
export type VersionRow = { id: string; content: unknown; content_checksum: string };

export function rolloverVersion(pinned: VersionRow, current: VersionRow | null): { row: VersionRow; content: PlanVersionContent } | null {
  const currentContent = current === null ? null : planVersionTerms(current);
  if (current !== null && currentContent !== null && hasExplicitTerms(currentContent) && billingTermOf(currentContent, 'MONTHLY') !== null) return { row: current, content: currentContent };
  const own = planVersionTerms(pinned);
  return hasExplicitTerms(own) && billingTermOf(own, 'MONTHLY') !== null ? { row: pinned, content: own } : null;
}
