import { type BillingCommandRow } from '../billing/billing-command.service.contract.js';

import { type BillingAdjustmentOperation } from './commercial-billing-adjustment.js';
import { type CommercialBillingAdjustmentRow } from './commercial-billing-adjustment.ledger.contract.js';
import { type CommercialChangeRequestRow } from './commercial-change-request.service.contract.js';
// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-billing-adjustment.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

/** The adjustment as an operator reads it (pending-provider shown until the provider confirms, C-23). */
export type BillingAdjustmentStatus =
  | 'NOT_APPLIED' // DRAFT / PENDING_APPROVAL / APPROVED / REJECTED / EXPIRED / WITHDRAWN / APPLY_EXPIRED
  | 'APPLY_FAILED'
  | 'PENDING_PROVIDER' // APPLYING: the command is queued, sent or awaiting the provider-confirmed effect
  | 'COMMAND_FAILED' // APPLYING: the command FAILED (visible; the requester's apply re-arms it)
  | 'APPLIED' // the provider-confirmed effect is recorded
  | 'RESOLVED_NOT_EXECUTED';

 // CCP-C4-R: a REFUND proven not executed, resolved by its requester (WITHDRAWN)

export interface BillingAdjustmentView {
  request: CommercialChangeRequestRow;
  operation: BillingAdjustmentOperation | null;
  status: BillingAdjustmentStatus;
  /** C-23: true while a Stripe-owned operation of this request is not provider-confirmed. */
  pending_provider: boolean;
  /** CCP-DG: true for a REFUND while either gate (switch, approved refund policy) refuses new execution. */
  refund_execution_disabled: boolean;
  commands: BillingCommandRow[];
  adjustment: CommercialBillingAdjustmentRow | null;
}

export interface BillingAdjustmentApplyResult extends BillingAdjustmentView {
  /** Nothing was written by this call (already APPLIED, or pending-provider with a live command). */
  replayed: boolean;
}
