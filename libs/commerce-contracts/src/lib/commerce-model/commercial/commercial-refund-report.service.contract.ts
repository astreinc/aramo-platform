import { BILLING_COMMAND_UNCONFIRMED_STATES } from '../billing/billing-provider-command.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-refund-report.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-C4-P (Amendment A1 RF-2, RF-10; Architect C4-P gap 3) — the READ-ONLY refund report, a
// projection of the existing records ONLY (change requests, CommercialBillingAdjustment, the C1
// commands and the commercial audit). No ledger table, no write.
//
// Per REFUND request: its refund state, category, accounting period (the UTC month of the effective
// date), effective date (the provider confirmation time of its command) and reconciliation status.
// Monetary fields are returned only to a caller holding `platform:billing:amount:read` (the LOCKED
// Finance amount scope, FAS-2); otherwise the amount is omitted and marked
// `amount_withheld: "FINANCE_SCOPE_REQUIRED"`. The scope check is CCP-R3's shared one
// (`financeAmountAccess`, via platform-admin `finance-amount-access.ts`; merge train TD-C4P-6).

/** requested | approved | pending | confirmed | failed | reconciled, plus `closed` (ended without any execution). */
export const REFUND_REPORT_STATES = ['requested', 'approved', 'pending', 'confirmed', 'failed', 'reconciled', 'closed'] as const;

export type RefundReportState = (typeof REFUND_REPORT_STATES)[number];

export type RefundReconciliationStatus = 'NOT_SENT' | 'PENDING_PROVIDER' | 'COMMAND_FAILED' | 'CONFIRMED' | 'RESOLVED_NOT_EXECUTED';

export interface RefundReportRow {
  change_request_id: string;
  tenant_id: string;
  product_key: string;
  request_state: string;
  refund_state: RefundReportState;
  reconciliation_status: RefundReconciliationStatus;
  category: string | null;
  provider_invoice_ref: string | null;
  provider_payment_ref: string | null;
  provider_refund_ref: string | null;
  currency: string | null;
  /** Internal; the route returns it only with the Finance amount scope. */
  amount_minor: number | null;
  effective_at: Date | null;
  accounting_period: string | null;
  requested_by: string;
  created_at: Date;
  applied_at: Date | null;
}

export interface RefundReportQuery {
  tenant_id?: string;
  product_key?: string;
  limit?: number;
  cursor?: string;
}

export class RefundReportQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefundReportQueryError';
  }
}

/** The UTC accounting month (YYYY-MM) of an effective date. */
export function accountingPeriodOf(at: Date | null): string | null {
  return at === null ? null : `${String(at.getUTCFullYear()).padStart(4, '0')}-${String(at.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** The pure projection of one request (and its commands / resolution evidence). */
export function refundReportState(
  request_state: string,
  commands: ReadonlyArray<{ state: string; confirmed_at: Date | null }>,
  resolved: boolean,
): { refund_state: RefundReportState; reconciliation_status: RefundReconciliationStatus } {
  const anyCmd = commands.length > 0;
  const allFailed = anyCmd && commands.every((c) => c.state === 'FAILED');
  const unconfirmed = commands.some((c) => (BILLING_COMMAND_UNCONFIRMED_STATES as readonly string[]).includes(c.state));
  switch (request_state) {
    case 'DRAFT':
    case 'PENDING_APPROVAL':
      return { refund_state: 'requested', reconciliation_status: 'NOT_SENT' };
    case 'APPROVED':
      return { refund_state: 'approved', reconciliation_status: 'NOT_SENT' };
    case 'APPLYING':
      return { refund_state: 'pending', reconciliation_status: allFailed ? 'COMMAND_FAILED' : unconfirmed ? 'PENDING_PROVIDER' : 'NOT_SENT' };
    case 'APPLIED':
      return { refund_state: 'confirmed', reconciliation_status: 'CONFIRMED' };
    case 'APPLY_FAILED':
      return { refund_state: 'failed', reconciliation_status: 'NOT_SENT' };
    case 'WITHDRAWN':
      if (resolved) return { refund_state: 'reconciled', reconciliation_status: 'RESOLVED_NOT_EXECUTED' };
      return { refund_state: 'closed', reconciliation_status: 'NOT_SENT' };
    default: // REJECTED, EXPIRED, APPLY_EXPIRED
      return { refund_state: 'closed', reconciliation_status: 'NOT_SENT' };
  }
}
