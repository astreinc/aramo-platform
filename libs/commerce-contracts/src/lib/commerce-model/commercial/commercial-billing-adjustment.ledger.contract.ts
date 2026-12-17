// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-billing-adjustment.ledger.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export interface CommercialBillingAdjustmentRow {
  id: string;
  change_request_id: string;
  action_type: string;
  operation: string;
  tenant_id: string;
  product_key: string;
  subscription_id: string;
  provider: string;
  provider_target_ref: string;
  provider_object_ref: string | null;
  amount_minor: number | null;
  currency: string | null;
  discount_bps: number | null;
  compensates_change_request_id: string | null;
  command_id: string;
  confirmation_source: string;
  confirmation_event_id: string | null;
  attempt: number;
  requested_by: string;
  applied_at: Date;
}

export type AdjustmentConfirmOutcome = { outcome: 'APPLIED'; change_request_id: string; adjustment_id: string } | { outcome: 'IGNORED'; detail: string };
