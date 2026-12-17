import { type BillableProductKey } from '../../billing/billable-products.js';

import { type AdjustmentCommandParams, type BillingCommandKind, type BillingCommandState, type SubscriptionCancelMode } from './billing-provider-command.js';
import { type ApplyResult } from './subscription-lifecycle.service.contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of billing-command.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export type BillingCommandErrorCode =
  | 'INVALID_COMMAND'
  | 'CHANGE_REQUEST_NOT_FOUND'
  | 'SELF_SERVICE_REQUEST_NOT_FOUND'
  | 'CHANGE_REQUEST_NOT_APPROVED'
  | 'ACTION_NOT_COMMAND_ISSUING'
  | 'TENANT_PRODUCT_MISMATCH'
  | 'TARGET_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'NOT_FOUND'
  | 'NOT_FAILED'
  | 'INVALID_CURSOR'
  // CCP-DG (Charter Amendment A2 RX-5…RX-7) — the runbook re-arm of a FAILED REFUND_CREATE is gated.
  | 'REFUND_EXECUTION_NOT_RELEASED'
  | 'REFUND_POLICY_NOT_APPROVED'
  // India Billing Regions + Razorpay (directive v1.0 §7, ruling Q7) — refunds, credits and discounts stay
  // Stripe-only: an adjustment of a subscription billed by another web gateway (Razorpay) is refused.
  | 'GATEWAY_ADJUSTMENT_NOT_SUPPORTED';

export class BillingCommandError extends Error {
  constructor(
    public readonly code: BillingCommandErrorCode,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'BillingCommandError';
  }
}

export interface BillingCommandRow {
  id: string;
  provider: string;
  command_kind: string;
  // CCP-C7 — exactly one origin: a change request (C1/C2) or an owner-made self-service request.
  change_request_id: string | null;
  self_service_request_id: string | null;
  step: string;
  idempotency_key: string;
  tenant_id: string;
  product_key: string;
  target_ref: string;
  params: unknown;
  state: string;
  attempts: number;
  lease_until: Date | null;
  next_attempt_at: Date | null;
  last_error_code: string | null;
  last_error_detail: string | null;
  provider_accepted_at: Date | null;
  confirmed_at: Date | null;
  confirmation_source: string | null;
  confirmation_event_id: string | null;
  failed_at: Date | null;
  /** CCP-C4 — the provider object carrying an adjustment's effect (null for C1 kinds). */
  provider_object_ref: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

export interface EnqueueBillingCommandInput {
  /** Exactly one origin: the change request (C1/C2) … */
  change_request_id?: string;
  /** … or (CCP-C7) the owner-made self-service request (SUBSCRIPTION_CANCEL AT_PERIOD_END only). */
  self_service_request_id?: string;
  step: string;
  command_kind: BillingCommandKind;
  tenant_id: string;
  product_key: BillableProductKey;
  target_ref: string;
  /** SUBSCRIPTION_CANCEL: the cancel mode; CHECKOUT_SESSION_EXPIRE: omitted. */
  mode?: SubscriptionCancelMode;
  /** CCP-C4 adjustment kinds: the closed params of the kind (ADJUSTMENT_PARAM_KEYS). */
  params?: AdjustmentCommandParams;
  created_by: string;
  at: Date;
}

export interface DispatchTally {
  skipped: null | 'NOT_CONFIGURED' | 'LIVE_MODE';
  claimed: number;
  accepted: number;
  retry_wait: number;
  failed: number;
  lost_fence: number;
}

export interface BillingCommandListQuery {
  state?: BillingCommandState;
  tenant_id?: string;
  change_request_id?: string;
  limit?: number;
  cursor?: string;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeListCursor(row: { created_at: Date; id: string }, filter: string): string {
  return Buffer.from(JSON.stringify({ c: row.created_at.toISOString(), i: row.id, f: filter }), 'utf8').toString('base64url');
}

export function decodeListCursor(cursor: string, filter: string): { created_at: Date; id: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { c?: unknown; i?: unknown; f?: unknown };
    const at = typeof v.c === 'string' ? new Date(v.c) : null;
    if (at === null || Number.isNaN(at.getTime()) || typeof v.i !== 'string' || !UUID.test(v.i)) throw new Error('malformed');
    if (v.f !== filter) throw new BillingCommandError('INVALID_CURSOR', 'cursor filters do not match the current query');
    return { created_at: at, id: v.i };
  } catch (e) {
    if (e instanceof BillingCommandError) throw e;
    throw new BillingCommandError('INVALID_CURSOR', 'malformed cursor');
  }
}

export interface ReconcileTally {
  checked: number;
  confirmed: number;
  failed: number;
  results: ApplyResult[];
}
