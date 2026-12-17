import { type BillingTerm } from '../../subscription/subscription-views.js';
import { hasExplicitTerms, type PlanVersionContent } from '../plan-version.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of provider-price.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export const BILLING_PRICE_PROVIDER = 'STRIPE' as const;

export type BillingPriceProvider = typeof BILLING_PRICE_PROVIDER;

// India Billing Regions + Razorpay (directive v1.0 §4.3) — the checkout price and the webhook price
// resolution take the web gateway (default STRIPE = BILLING_PRICE_PROVIDER, so every existing call is
// unchanged). STRIPE_PLAN_PRICES is a Stripe cutover map: it never applies to another gateway (a
// Razorpay price is its version pin only, the Razorpay plan id in provider_price_ref).

/** STRIPE_PLAN_PRICES = "plan-key=price_x,other-key=price_y" (operator config; cutover fallback). */
export function parsePlanPrices(raw: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const pair of (raw ?? '').split(',')) {
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    if (k !== '' && v !== '') m.set(k, v);
  }
  return m;
}

// Sign Monthly and Annual-Commitment Pricing Directive v1.0 (LOCKED) §3.2 — a web pin sells one billing
// term. A version WITH content.terms pins one price per term (PlanVersionPrice.term set); a version
// without (every version before the directive) keeps its one legacy pin (term NULL), which sells the
// version's one derived term. `PinTerm` names the slot: a term, or null for the legacy pin.
export type PinTerm = BillingTerm | null;

/** The pin slot a term of a version sells through: the term on a version with explicit terms, else the legacy pin. */
export function pinTermFor(content: Pick<PlanVersionContent, 'terms'>, term: BillingTerm): PinTerm {
  return hasExplicitTerms(content) ? term : null;
}

export type EffectivePrice =
  | { readonly ok: true; readonly ref: string; readonly source: 'PIN' | 'ENV' }
  | { readonly ok: false; readonly reason: 'NO_PRICE' | 'PARITY_MISMATCH' };

export interface PriceResolution {
  readonly plan_id: string;
  readonly plan_version_id: string;
  readonly version_status: string;
  // M-A12 — STORE: resolved through a store product pin (stable across versions of one plan).
  readonly source: 'PIN' | 'ENV' | 'STORE';
  // Billing terms — the term the price sells: a web pin's term, else the version's default term (the legacy
  // pin and the env fallback sell the version's one derived term). Null for a store product (its interval
  // decides) or a version without a list price.
  readonly term: BillingTerm | null;
}

// ---- M-A12 W1-G: store product pins ---------------------------------------------------------

export type StoreProvider = 'APP_STORE' | 'GOOGLE_PLAY';

// ---- the read-only cutover parity check ------------------------------------------------------

export type PriceParityStatus = 'MATCH' | 'ENV_FALLBACK' | 'PINNED_ONLY' | 'MISMATCH' | 'UNKNOWN_PLAN' | 'NO_PUBLISHED_VERSION' | 'DUPLICATE_PRICE';

export interface PriceParityEntry {
  readonly plan_key: string;
  readonly status: PriceParityStatus;
  readonly env_price_ref: string | null;
  readonly pinned_price_ref: string | null;
  readonly plan_version_id: string | null;
  readonly version_number: number | null;
  readonly detail?: string;
}

export interface PriceParityReport {
  readonly ok: boolean;
  readonly strict: boolean;
  readonly provider: BillingPriceProvider;
  readonly entries: readonly PriceParityEntry[];
  readonly failures: number;
}
