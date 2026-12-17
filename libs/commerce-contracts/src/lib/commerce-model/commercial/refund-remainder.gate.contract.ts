import { type BillableProductKey } from '../../billing/billable-products.js';

import { type RefundRemainderRefusal } from './refund-remainder.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of refund-remainder.gate.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export class RefundRemainderRefusedError extends Error {
  constructor(
    readonly refusal: RefundRemainderRefusal,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(`refund refused (${refusal})`);
    this.name = 'RefundRemainderRefusedError';
  }
}

export const REFUND_OUTSTANDING_STATES: readonly string[] = ['APPROVED', 'APPLYING', 'APPLY_FAILED'];

export interface RefundBinding {
  tenant_id: string;
  product_key: BillableProductKey;
  amount_minor: number;
  currency: string;
  provider_invoice_ref: string;
  provider_payment_ref: string;
  /** The request being decided (excluded from the reservations: it is the amount under test). */
  exclude_change_request_id?: string;
}

/** The binding a REFUND payload carries (validated by validatePayload before this is read). */
export function refundBindingOf(tenant_id: string, product_key: BillableProductKey, payload: Record<string, unknown>, exclude_change_request_id?: string): RefundBinding {
  return {
    tenant_id,
    product_key,
    amount_minor: Number(payload['amount_minor']),
    currency: String(payload['currency']),
    provider_invoice_ref: String(payload['provider_invoice_ref']),
    provider_payment_ref: String(payload['provider_payment_ref']),
    ...(exclude_change_request_id !== undefined ? { exclude_change_request_id } : {}),
  };
}
