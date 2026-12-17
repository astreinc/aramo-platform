import { type RosterEntry, checkChainSatisfiable } from './commercial-approval-eligibility.js';
import { type CommercialRequiredChain, chainOf } from './commercial-change-request.js';
import { type ObligationPaymentStatus, type PaymentTarget } from './commercial-payment-terms.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-payment-record.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export const PAYMENT_RECORD_SCOPE = 'platform:payment:request';

// ---- PR-3 chain (resolved ONCE at creation, snapshotted) -----------------------------------------

/**
 * PR-3, inside the create transaction, from the requester's LIVE roles and the live roster:
 *   CORRECT (any requester)          → Finance → Owner
 *   RECORD by commercial_ops         → Finance (FINANCE_ONLY: one distinct finance_admin)
 *   RECORD by finance_admin          → Finance filled by a DIFFERENT finance_admin, unless the A9 chain
 *                                      fulfillability check finds none at creation: then the Platform
 *                                      Owner exception (rule DISTINCT_PLATFORM_OWNER, `exception: true`
 *                                      and its basis in the snapshot). Never chosen afterwards.
 * A requester holding the scope but neither role has no defined chain (null: refused, fail closed).
 * The requester never fills any step (SELF_APPROVAL, D8).
 */
export function resolvePaymentRecordChain(
  payload: Record<string, unknown>,
  requester: { user_id: string; role_keys: readonly string[] },
  roster: readonly RosterEntry[],
  evaluated_at: Date,
): CommercialRequiredChain | null {
  if (payload['operation'] === 'CORRECT') {
    return chainOf('FINANCE_THEN_OWNER', 'billing', { ruling: 'PR-3 payment correction (Finance then Owner)', operation: 'CORRECT' });
  }
  const finance = requester.role_keys.includes('finance_admin');
  if (!finance && !requester.role_keys.includes('commercial_ops')) return null;
  if (!finance) return chainOf('FINANCE_ONLY', 'billing', { ruling: 'PR-3 commercial_ops requester (Finance)', operation: 'RECORD', requester_role: 'commercial_ops' });
  const financeChain = chainOf('FINANCE_ONLY', 'billing', {});
  const gate = checkChainSatisfiable(financeChain.steps, roster, new Set([requester.user_id]));
  if (gate.satisfiable) {
    return chainOf('FINANCE_ONLY', 'billing', { ruling: 'PR-3 finance_admin requester (a different finance_admin)', operation: 'RECORD', requester_role: 'finance_admin', finance_chain_fulfillable: true, evaluated_at: evaluated_at.toISOString() });
  }
  return chainOf('DISTINCT_PLATFORM_OWNER', 'billing', {
    ruling: 'PR-3 Platform Owner exception (no other eligible finance_admin at creation)',
    operation: 'RECORD',
    requester_role: 'finance_admin',
    exception: true,
    finance_chain_fulfillable: false,
    unfillable_steps: gate.unfillable_steps,
    evaluated_at: evaluated_at.toISOString(),
  });
}

// ---- Refusals -----------------------------------------------------------------------------------

export const PAYMENT_REFUSAL_CODES = [
  'PAYMENT_ALREADY_RECORDED', // PR-6: an effective record exists for the obligation (or the provisional identity)
  'PAYMENT_REFERENCE_DUPLICATE', // PR-6: (tenant, external_invoice_ref, payment_reference) is taken
  'PAYMENT_NOT_RECORDED', // PR-7: no matching applied, unconsumed INITIAL receipt
  'PAYMENT_OBLIGATION_MISMATCH', // PR-7 / PR-9: the receipt or target does not match the obligation
  'PAYMENT_AMOUNT_UNSUPPORTED', // PR-8: partial, over or other-currency payment (fail closed)
  'PAYMENT_RECORD_NOT_GOVERNED', // §5: the target is a Stripe-owned subscription
  'CONTRACT_REF_TAKEN', // §4.2: the provisional ref is an existing contract's (or another receipt's) ref
  'PAYMENT_CORRECTION_TARGET_INVALID', // PR-9: the corrected receipt is absent, of another tenant, or already corrected
  'PAYMENT_TERMS_CHANGE_UNDEFINED', // PR-1 / PR-8: an amendment changes recorded terms (only additions are defined)
] as const;

export type PaymentRefusalCode = (typeof PAYMENT_REFUSAL_CODES)[number];

export class PaymentRecordRefusedError extends Error {
  constructor(
    readonly code: PaymentRefusalCode,
    readonly detail: Record<string, unknown>,
  ) {
    super(`payment record refused (${code})`);
    this.name = 'PaymentRecordRefusedError';
  }
}

// ---- Rows ---------------------------------------------------------------------------------------

export interface PaymentReceiptRow {
  id: string;
  change_request_id: string;
  tenant_id: string;
  product_key: string;
  entry_kind: 'RECORD' | 'CORRECTION';
  corrects_receipt_id: string | null;
  contract_id: string | null;
  obligation_id: string | null;
  linked_at: Date | null;
  linked_by_change_request_id: string | null;
  provisional_contract_ref: string | null;
  provisional_obligation_ref: string | null;
  provisional_amount_minor: number | null;
  provisional_currency: string | null;
  external_invoice_ref: string;
  amount_minor: number;
  currency: string;
  received_on: string;
  payment_method: string;
  payment_reference: string;
  verification: string | null;
  evidence_documents: unknown;
  origin: string;
  corrected_at: Date | null;
  corrected_by_change_request_id: string | null;
  recorded_by: string;
  recorded_at: Date;
}

export interface ContractTermsRow {
  contract_id: string;
  contract_ref: string;
  subscription_id: string;
  tenant_id: string;
  product_key: string;
  source: string;
  billing_subscription_ref: string | null;
  billing_mode: string | null;
  payment_currency: string | null;
  payment_timezone: string | null;
  grace_days: number | null;
  postpaid_approval: unknown;
  recorded_by_change_request_id: string;
}

export interface ObligationRow {
  id: string;
  contract_id: string;
  obligation_ref: string;
  due_date: string;
  amount_minor: number;
  currency: string;
  description: string;
}

// ---- Resolution of a PAYMENT_RECORD (create and apply) -----------------------------------------------

export type PaymentRecordResolution =
  | { operation: 'RECORD'; mode: 'LINKED'; contract: ContractTermsRow; obligation: ObligationRow }
  | { operation: 'RECORD'; mode: 'PROVISIONAL'; target: Extract<PaymentTarget, { kind: 'PROVISIONAL_INITIAL' }> }
  | { operation: 'CORRECT'; correction: 'REPLACE' | 'VOID'; original: PaymentReceiptRow; consumed_initial: boolean; obligation: ObligationRow | null };

// ---- The apply branch (inside the A6 apply transaction) -----------------------------------------

export interface PaymentRecordEffect {
  /** The contract's subscription when the receipt is linked; null for an unlinked provisional INITIAL. */
  subscription_id: string | null;
  events: Array<{ event_type: string; subject: string; payload: Record<string, unknown> }>;
}

// ---- PR-10 / PR-11 read model ---------------------------------------------------------------------

export interface ObligationPaymentView {
  obligation_ref: string;
  due_date: string;
  description: string;
  amount_minor: number;
  currency: string;
  status: ObligationPaymentStatus;
  effective_receipt_id: string | null;
}

export interface PaymentReceiptView {
  id: string;
  change_request_id: string;
  entry_kind: 'RECORD' | 'CORRECTION';
  corrects_receipt_id: string | null;
  obligation_ref: string | null;
  external_invoice_ref: string;
  amount_minor: number;
  currency: string;
  received_on: string;
  payment_method: string;
  payment_reference: string;
  verification: string | null;
  evidence_documents: unknown;
  origin: string;
  recorded_by: string;
  recorded_at: Date;
  linked_at: Date | null;
  corrected_at: Date | null;
  corrected_by_change_request_id: string | null;
  /** Uncorrected (PR-9: a superseded record stays in history). */
  effective: boolean;
}

export interface ContractPaymentsView {
  contract_id: string;
  contract_ref: string;
  tenant_id: string;
  product_key: string;
  /** null for a contract recorded without payment terms (before CCP-C8-PR). */
  payment_terms: { billing_mode: string; currency: string; timezone: string; grace_days: number | null; effective_grace_days: number; postpaid_approval: unknown } | null;
  as_of: Date;
  /** Today in the contract timezone (null without terms). */
  as_of_date: string | null;
  payment_due: boolean;
  payment_overdue: boolean;
  obligations: ObligationPaymentView[];
  records: PaymentReceiptView[];
}

export const COMMERCIAL_PAYMENT_CLOCK = Symbol('COMMERCIAL_PAYMENT_CLOCK');

/** An applied, uncorrected INITIAL receipt not yet linked (§4.3 step 5: listed in C6, alerted in D3; never expired). */
export interface UnlinkedReceipt {
  receipt_id: string;
  change_request_id: string;
  tenant_id: string;
  product_key: string;
  provisional_contract_ref: string;
  recorded_at: Date;
}
