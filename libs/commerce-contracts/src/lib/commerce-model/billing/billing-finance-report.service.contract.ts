import { type BillableProductKey } from '../../billing/billable-products.js';
import { type TaxAvailability } from '../../subscription/subscription-views.js';
import { type PlanVersionContent } from '../plan-version.js';
import { type UnlinkedReceipt } from '../commercial/commercial-payment-record.contract.js';

import { type ResidualAuthorityKind } from './entitlement-subscription-gap.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of billing-finance-report.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-C6 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.2 row C6; Conversion Rule C-8;
// PLATFORM-UX-1 Amendment A1-4a) — the READ-ONLY Finance reports: the renewals queue, outstanding
// payments, and the billing reconciliation report (including held activations).
//
// Every figure is derived from commercial records, never invented (the C6 HALT rule):
//   - subscriptions, their pinned plan versions (checksum-verified through planVersionTerms),
//     reconciliation flags, checkout intents, Stripe commands and inbox rows (libs/subscription),
//   - effective entitlements (entitlement."TenantEntitlement"; revoked rows excluded when the
//     column exists).
// The ONLY monetary figure is a plan version's list price per billing interval, in USD minor
// units. No amount owed, invoice total, proration, discount or sum is computed: invoice and
// payment status is CCP-C3 (NOT DELIVERED), so amount_due is null with a stated reason; a
// non-USD or missing price is never shown (unpriced_reason). Revenue aggregates are CCP-D2.
//
// Each report runs in ONE REPEATABLE READ transaction opened READ ONLY: a consistent snapshot,
// and any write would raise. Nothing here calls the billing provider.

export const FINANCE_CURRENCY = 'USD' as const;

export const RENEWAL_HORIZON_DEFAULT_DAYS = 90;

export const RENEWAL_HORIZON_MAX_DAYS = 365;

/** Sources that carry a commercial renewal or payment (FREE and DEVELOPMENT do not). */
export const FINANCE_SOURCES = ['MANUAL', 'SELF_SERVICE'] as const;

export const OUTSTANDING_STATUSES = ['PAST_DUE', 'INCOMPLETE'] as const;

export const INVOICE_READ_NOT_DELIVERED = 'INVOICE_READ_NOT_DELIVERED';

export type UnpricedReason = 'CONTRACT_PRICED' | 'NO_LIST_PRICE' | 'NON_USD_CURRENCY' | 'PLAN_VERSION_INTEGRITY';

export interface ListPrice {
  readonly amount_minor: number;
  readonly currency: typeof FINANCE_CURRENCY;
  readonly billing_interval: string | null;
}

export interface PriceFigure {
  /** null when not derivable from the version (see unpriced_reason). */
  readonly list_price: ListPrice | null;
  readonly unpriced_reason: UnpricedReason | null;
  /**
   * Where the figure comes from: a plan version row, or (CCP-PERSONAL-ARRANGED-1 P-3) ARRANGEMENT_COMP —
   * a row arranged by Aramo at no charge, shown as "Comp ($0)" (amount 0, never the plan's list price).
   */
  readonly price_source: 'PINNED_PLAN_VERSION' | 'CURRENT_PUBLISHED_PLAN_VERSION' | 'ARRANGEMENT_COMP';
  readonly plan_version_id: string | null;
}

export type RenewalKind = 'COMMITMENT_END' | 'PERIOD_END';

export interface RenewalItem extends PriceFigure {
  readonly subscription_id: string;
  readonly tenant_id: string;
  readonly tenant_name: string | null;
  readonly product_key: string;
  readonly source: string;
  readonly status: string;
  readonly plan_key: string;
  readonly plan_name: string;
  readonly version_number: number;
  readonly grandfathered: boolean;
  readonly renewal_kind: RenewalKind;
  readonly renewal_at: Date;
  /** Whole days from as_of to renewal_at (rounded up; negative or 0 when lapsed). */
  readonly days_until: number;
  readonly lapsed: boolean;
  readonly commitment_months: number | null;
  readonly cancel_at_period_end: boolean;
  readonly cancel_requested_within_commitment: boolean;
}

export interface RenewalsReport {
  readonly as_of: Date;
  readonly within_days: number;
  readonly currency: typeof FINANCE_CURRENCY;
  readonly billing_provider_mode: 'test' | 'live' | 'unconfigured';
  /** CCP-C5 — tax is a designed disabled state until Stripe Tax registration (PBD §10). */
  readonly tax: TaxAvailability;
  readonly items: RenewalItem[];
  readonly counts: { readonly items: number; readonly lapsed: number; readonly commitment_end: number; readonly period_end: number };
}

export type GraceState = 'IN_GRACE' | 'GRACE_ENDED' | 'NO_GRACE_DATE';

export interface OutstandingItem extends PriceFigure {
  readonly subscription_id: string;
  readonly tenant_id: string;
  readonly tenant_name: string | null;
  readonly product_key: string;
  readonly source: string;
  readonly status: string;
  readonly plan_key: string;
  readonly version_number: number;
  readonly billing_subscription_ref: string | null;
  /** M-A12 W1-G item 8 — the billing channel (STRIPE | APP_STORE | GOOGLE_PLAY), null when not provider-billed. */
  readonly billing_provider: string | null;
  readonly status_since: Date | null;
  readonly grace_until: Date | null;
  readonly grace_state: GraceState;
  readonly current_period_end: Date | null;
  /** Never computed here: the invoice read-through is CCP-C3 (NOT DELIVERED). */
  readonly amount_due: null;
  readonly amount_due_reason: typeof INVOICE_READ_NOT_DELIVERED;
}

export interface OutstandingReport {
  readonly as_of: Date;
  readonly currency: typeof FINANCE_CURRENCY;
  readonly billing_provider_mode: 'test' | 'live' | 'unconfigured';
  /** CCP-C5 — tax is a designed disabled state until Stripe Tax registration (PBD §10). */
  readonly tax: TaxAvailability;
  readonly items: OutstandingItem[];
  readonly counts: { readonly items: number; readonly past_due: number; readonly incomplete: number; readonly in_grace: number; readonly grace_ended: number; readonly no_grace_date: number };
}

export type DiscrepancyCode =
  | 'ENTITLEMENT_MISSING'
  | 'PLAN_VERSION_INTEGRITY'
  | 'PLAN_VERSION_NOT_PINNABLE'
  | 'PRICE_NOT_USD'
  | 'SELF_SERVICE_WITHOUT_PROVIDER_LINK'
  | 'MANUAL_PROVIDER_LINKED';

export interface ReconciledSubscription extends PriceFigure {
  readonly subscription_id: string;
  readonly tenant_id: string;
  readonly tenant_name: string | null;
  readonly product_key: string;
  readonly source: string;
  readonly status: string;
  readonly plan_key: string;
  readonly version_number: number;
  readonly version_status: string;
  readonly grandfathered: boolean;
  readonly billing_subscription_ref: string | null;
  /** M-A12 W1-G item 8 — the billing channel (STRIPE | APP_STORE | GOOGLE_PLAY), null when not provider-billed. */
  readonly billing_provider: string | null;
  readonly provider_price_ref: string | null;
  readonly entitlement: { readonly expected: string[]; readonly present: string[]; readonly missing: string[] };
  readonly open_flag_reasons: string[];
  readonly unconfirmed_command_ids: string[];
  readonly discrepancies: DiscrepancyCode[];
  /** CCP-PERSONAL-ARRANGED-1 — COMP | AGREED for a row arranged by Aramo; null otherwise. */
  readonly arrangement: string | null;
}

export interface EntitledWithoutSubscription {
  readonly tenant_id: string;
  readonly tenant_name: string | null;
  readonly product_key: string;
  readonly capabilities: string[];
  /**
   * CCP-R3 (TD-A7-5) — what still bounds the gap: the latest grace of an ended BASE row, or a live
   * support-extension overlay, after `as_of`. null = none remains: exactly the CCP-D3
   * ENTITLEMENT_WITHOUT_ACTIVE_SUBSCRIPTION condition (the same pure rule, entitlementGaps).
   */
  readonly residual_authority: ResidualAuthorityKind | null;
  readonly residual_authority_until: Date | null;
}

export interface HeldActivation {
  readonly flag_id: string;
  readonly tenant_id: string;
  readonly tenant_name: string | null;
  readonly product_key: string | null;
  readonly provider: string;
  readonly subscription_ref: string;
  readonly detected_at: Date;
  readonly intent_id: string | null;
  readonly intent_status: string | null;
  readonly governed_subscription_id: string | null;
  readonly governed_plan_key: string | null;
  readonly held_plan_key: string | null;
  /** The held self-service plan's price, from its current PUBLISHED version (no pin exists yet). */
  readonly held_price: PriceFigure;
  readonly unconfirmed_commands: Array<{ readonly id: string; readonly command_kind: string; readonly state: string; readonly change_request_id: string | null }>;
  /** Conv. C-9: resolved only by a conversion, a governed end or a provider-confirmed end. */
  readonly resolution: 'UNRESOLVED' | 'PENDING_PROVIDER';
}

export interface OtherOpenFlag {
  readonly flag_id: string;
  readonly tenant_id: string;
  readonly reason: string;
  readonly provider: string;
  readonly subscription_ref: string;
  readonly detected_at: Date;
}

export interface FinanceFilter {
  readonly tenant_id?: string;
  readonly product_key?: BillableProductKey;
}

export const DAY_MS = 86_400_000;

/** The list price figure of a version (USD only; never converted, never invented). */
export function priceFigure(terms: PlanVersionContent | null, plan_version_id: string | null, price_source: PriceFigure['price_source']): PriceFigure {
  if (terms === null) return { list_price: null, unpriced_reason: plan_version_id === null ? 'NO_LIST_PRICE' : 'PLAN_VERSION_INTEGRITY', price_source, plan_version_id };
  const p = terms.plan;
  if (p.list_price_minor === null) {
    return { list_price: null, unpriced_reason: p.sales_model === 'CONTACT_SALES' ? 'CONTRACT_PRICED' : 'NO_LIST_PRICE', price_source, plan_version_id };
  }
  if (p.currency !== FINANCE_CURRENCY) return { list_price: null, unpriced_reason: 'NON_USD_CURRENCY', price_source, plan_version_id };
  return { list_price: { amount_minor: p.list_price_minor, currency: FINANCE_CURRENCY, billing_interval: p.billing_interval }, unpriced_reason: null, price_source, plan_version_id };
}

/**
 * CCP-PERSONAL-ARRANGED-1 P-3 — the figure of a COMP row (arranged by Aramo at no charge): "Comp ($0)", the
 * amount 0 in the version's billing interval, never the plan's list price.
 */
export function compPriceFigure(terms: PlanVersionContent | null, plan_version_id: string | null): PriceFigure {
  return { list_price: { amount_minor: 0, currency: FINANCE_CURRENCY, billing_interval: terms?.plan.billing_interval ?? null }, unpriced_reason: null, price_source: 'ARRANGEMENT_COMP', plan_version_id };
}

/** Whole days from `from` to `to`, rounded up (0 for an instant already reached today). */
export function daysUntil(from: Date, to: Date): number {
  const d = Math.ceil((to.getTime() - from.getTime()) / DAY_MS);
  return d === 0 ? 0 : d;
}

export function graceStateAt(grace_until: Date | null, as_of: Date): GraceState {
  if (grace_until === null) return 'NO_GRACE_DATE';
  return grace_until.getTime() > as_of.getTime() ? 'IN_GRACE' : 'GRACE_ENDED';
}

export interface ReconciliationReport {
  readonly as_of: Date;
  readonly currency: typeof FINANCE_CURRENCY;
  readonly billing_provider_mode: 'test' | 'live' | 'unconfigured';
  /** CCP-C5 — tax is a designed disabled state until Stripe Tax registration (PBD §10). */
  readonly tax: TaxAvailability;
  readonly status: 'RECONCILED' | 'EXCEPTIONS';
  readonly subscriptions: ReconciledSubscription[];
  readonly entitled_without_subscription: EntitledWithoutSubscription[];
  readonly held_activations: HeldActivation[];
  readonly other_open_flags: OtherOpenFlag[];
  /**
   * CCP-C8-PR (PAYMENT_RECORD §4.3 step 5) — applied, uncorrected prepaid INITIAL receipts not linked to a
   * contract (the deal has not opened). Never expired; neutralized only by a governed CORRECT. No amount.
   */
  readonly unlinked_receipts: UnlinkedReceipt[];
  readonly counts: {
    readonly open_subscriptions: number;
    readonly by_source: Record<string, number>;
    readonly by_status: Record<string, number>;
    readonly subscriptions_with_discrepancy: number;
    readonly discrepancies: Record<string, number>;
    readonly entitled_without_subscription: number;
    readonly held_activations: number;
    readonly other_open_flags: number;
    /** CCP-C8-PR — unlinked prepaid INITIAL receipts (counted as exceptions). */
    readonly unlinked_receipts: number;
    readonly unconfirmed_commands: number;
    readonly failed_commands: number;
    readonly failed_inbox_events: number;
    readonly unprocessed_inbox_events: number;
    /** Sum of the counts that make status EXCEPTIONS. */
    readonly exceptions: number;
  };
}

export const money = (p: PriceFigure): string => (p.list_price === null ? `unpriced(${p.unpriced_reason ?? 'n/a'})` : `USD ${(p.list_price.amount_minor / 100).toFixed(2)}/${p.list_price.billing_interval ?? 'interval'}`);

/** The reconciliation output as stable text lines (acceptance evidence; the D5 runbook dry-run). */
export function formatReconciliationReport(r: ReconciliationReport): string[] {
  const c = r.counts;
  const out: string[] = [
    `[reconciliation] as_of=${r.as_of.toISOString()} provider_mode=${r.billing_provider_mode} currency=${r.currency} status=${r.status} exceptions=${c.exceptions}`,
    `[reconciliation] open subscriptions: ${c.open_subscriptions} by_source=${JSON.stringify(c.by_source)} by_status=${JSON.stringify(c.by_status)}`,
    `[reconciliation] with discrepancy: ${c.subscriptions_with_discrepancy} ${JSON.stringify(c.discrepancies)}`,
  ];
  for (const s of r.subscriptions) {
    out.push(
      `[reconciliation]   sub=${s.subscription_id} tenant=${s.tenant_id} ${s.product_key} ${s.source} ${s.status} plan=${s.plan_key} v${s.version_number}${s.grandfathered ? ' grandfathered' : ''} price=${money(s)} entitlement=${s.entitlement.present.join('+') || '-'}${s.entitlement.missing.length > 0 ? ` missing=${s.entitlement.missing.join('+')}` : ''}${s.open_flag_reasons.length > 0 ? ` flags=${s.open_flag_reasons.join(',')}` : ''} discrepancies=${s.discrepancies.join(',') || 'none'}`,
    );
  }
  out.push(`[reconciliation] entitled without subscription: ${c.entitled_without_subscription}`);
  for (const e of r.entitled_without_subscription) out.push(`[reconciliation]   tenant=${e.tenant_id} ${e.product_key} capabilities=${e.capabilities.join('+')}`);
  out.push(`[reconciliation] held activations (Conv. C-8): ${c.held_activations}`);
  for (const h of r.held_activations) {
    out.push(
      `[reconciliation]   flag=${h.flag_id} tenant=${h.tenant_id} ${h.product_key ?? '?'} provider_sub=${h.subscription_ref} intent=${h.intent_id ?? '-'} (${h.intent_status ?? '-'}) governed=${h.governed_subscription_id ?? '-'} (${h.governed_plan_key ?? '-'}) held_plan=${h.held_plan_key ?? '-'} held_price=${money(h.held_price)} commands=${h.unconfirmed_commands.length} resolution=${h.resolution}`,
    );
  }
  out.push(`[reconciliation] other open flags: ${c.other_open_flags}`);
  for (const f of r.other_open_flags) out.push(`[reconciliation]   flag=${f.flag_id} tenant=${f.tenant_id} reason=${f.reason} provider_sub=${f.subscription_ref}`);
  out.push(`[reconciliation] unlinked payment receipts (PAYMENT_RECORD §4.3): ${c.unlinked_receipts}`);
  for (const u of r.unlinked_receipts) out.push(`[reconciliation]   receipt=${u.receipt_id} tenant=${u.tenant_id} ${u.product_key} contract_ref=${u.provisional_contract_ref} recorded_at=${u.recorded_at.toISOString()}`);
  out.push(`[reconciliation] commands: unconfirmed=${c.unconfirmed_commands} failed=${c.failed_commands}; inbox: failed=${c.failed_inbox_events} unprocessed=${c.unprocessed_inbox_events}`);
  return out;
}
