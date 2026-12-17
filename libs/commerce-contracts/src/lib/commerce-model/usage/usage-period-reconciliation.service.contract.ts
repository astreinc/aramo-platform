import { type UsageDiscrepancy, type UsageLine } from './usage-reconciliation.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of usage-period-reconciliation.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// Sign usage metering — Amendment A3 billing: the idempotent billing-period reconciliation.
//
// Billing is monthly and consolidated: each billable event is one ledger entry and one provider
// meter event (keyed by the entry id); the provider aggregates the period's meter events into the
// ONE period invoice. Nothing charges per event and there is no prepaid wallet.
//
// reconcilePeriod(subscription, period) runs once the period is CLOSED (period end + the close
// grace: the recorder refuses later events for it, so its ledger is final). It writes ONE
// append-only UsagePeriodReconciliation row per (subscription, product, period):
//   - the ledger totals per unit, the entry count and a digest over every entry of the period;
//   - for a provider-billed subscription, the provider invoice's usage lines and the outcome
//     MATCHED (every unit's quantity and amount equal) or MISMATCH (with the discrepancies);
//   - for a subscription not billed by the provider, NOT_PROVIDER_BILLED (the ledger totals are the
//     statement).
// Idempotent: a re-run with the same digest, invoice ref and invoice lines returns the stored row
// (replayed); anything different is refused RECONCILIATION_CONFLICT — a reconciliation is never
// rewritten, and no path here can add a second charge to an invoice.
//
// A SPLIT period (a plan change inside it opened a new subscription row on the same anchor) is
// reconciled once over every segment row with the same billing link, recorded on the latest
// segment (periodSegments in usage-reconciliation.ts); reconciling it through an earlier segment
// returns that same row. Each entry already carries its own version's price.
//
// The provider invoice lines are supplied by the caller: reading them from the provider needs the
// provider meters and metered prices (open decision D4), so no job calls this yet.

export type UsageReconciliationRefusal =
  | 'SUBSCRIPTION_NOT_FOUND'
  | 'INVALID_PERIOD'
  | 'PERIOD_OPEN'
  | 'INVOICE_REQUIRED'
  | 'INVOICE_NOT_EXPECTED'
  | 'INVALID_INVOICE'
  | 'RECONCILIATION_CONFLICT';

export class UsageReconciliationError extends Error {
  constructor(
    readonly code: UsageReconciliationRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'UsageReconciliationError';
  }
}

export interface ProviderUsageInvoice {
  readonly provider: 'STRIPE';
  readonly invoice_ref: string;
  readonly currency: 'USD';
  /** The invoice's metered usage lines, mapped to Aramo unit keys. */
  readonly lines: readonly UsageLine[];
}

export interface UsagePeriodReconciliationView {
  readonly id: string;
  readonly subscription_id: string;
  readonly product_key: string;
  readonly period_start: Date;
  readonly period_end: Date;
  readonly ledger_entry_count: number;
  readonly ledger_amount_minor: number;
  readonly ledger_digest: string;
  readonly ledger_lines: readonly UsageLine[];
  readonly provider_invoice_ref: string | null;
  readonly provider_amount_minor: number | null;
  readonly outcome: 'MATCHED' | 'MISMATCH' | 'NOT_PROVIDER_BILLED';
  readonly discrepancies: readonly UsageDiscrepancy[];
  readonly replayed: boolean;
  /** The subscription rows whose events this period covers (more than one = a split period). */
  readonly segment_subscription_ids: readonly string[];
}
