import { type BillingRegionView } from '../../subscription/subscription-views.js';
import { BillingRegionChangeError } from '../billing/region/billing-region.service.contract.js';
import { type RegionEnableRefusal } from '../billing/region/billing-region.view.js';

import { type CommercialChangeRequestRow } from './commercial-change-request.service.contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-billing-region-apply.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

/** The stable APPLY_FAILED code of each region refusal (explained in APPLY_EXPLANATIONS). */
export const BILLING_REGION_APPLY_FAILURE_CODES: Readonly<Record<BillingRegionChangeError['reason'], string>> = {
  invalid_change: 'INVALID_PAYLOAD',
  region_not_supported: 'BILLING_REGION_NOT_FOUND',
  gateway_not_configured: 'BILLING_REGION_GATEWAY_NOT_CONFIGURED',
  selling_entity_inactive: 'BILLING_REGION_SELLING_ENTITY_INACTIVE',
  price_tax_mode_unset: 'BILLING_REGION_PRICE_TAX_MODE_UNSET',
};

/** Test seam (fault injection) for the billing region apply. */
export const COMMERCIAL_BILLING_REGION_APPLY_FAULT_HOOK = Symbol('COMMERCIAL_BILLING_REGION_APPLY_FAULT_HOOK');

export type CommercialBillingRegionApplyFaultHook = (point: 'after_region_write' | 'before_applied', ctx: { change_request_id: string }) => void | Promise<void>;

export function isBillingRegionApplicable(action_type: string): action_type is 'BILLING_REGION_CHANGE' {
  return action_type === 'BILLING_REGION_CHANGE';
}

// ---- console reads -----------------------------------------------------------------------------

/** One billing region as the console shows it (catalog readers): the region, gateway state and G-3. */
export interface BillingRegionConsoleView extends BillingRegionView {
  /** G-2 — the region's gateway credentials are set on the server. */
  gateway_configured: boolean;
  /** G-3 — why the region could not be switched ON now (null: it could). */
  enable_refusal: RegionEnableRefusal | null;
}

export interface BillingRegionConsoleDetail extends BillingRegionConsoleView {
  /** §5 — the selling entity's registration identifiers (catalog / finance readers only; never logged). */
  registration: Record<string, string>;
  /** The open BILLING_REGION_CHANGE requests of this region (newest first). */
  open_requests: { id: string; state: string; requested_by: string; created_at: Date; expires_at: Date | null }[];
}

// India Billing Regions + Razorpay Directive v1.0 (LOCKED) ruling Q3, §4.1, §6 G-3 — the governed apply of
// an APPROVED (or APPLY_FAILED, retry) BILLING_REGION_CHANGE on the CCP-A6 apply infrastructure. Reached
// through the same command, CommercialApplyService.apply, and route POST …/change-requests/{id}/apply.
//
//   APPROVED | APPLY_FAILED → APPLYING (attempt + 1) → APPLIED, in ONE transaction with the region write
//   (BillingRegionService.applyChange: the shape re-check, the unknown-region refusal and G-3 whenever the
//   resulting region is ON). The DB guard admits APPLIED only when the region the payload names exists,
//   and its deferred trigger refuses a commit left in APPLYING.
//
// Authority (TD-A6-3): the ORIGINAL requester, a human, holding platform:catalog:draft live; NC-5 re-check
// of every approval under the snapshotted chain (Finance). Refusals: nothing changes, ONE APPLY_REFUSED
// row. Failures (G-3 refusal, unknown region, invalid payload, a fault): rolled back in full, then a
// separate transaction records APPLY_FAILED (attempt counted, ONE APPLY_FAILED row). Retryable — e.g. a
// G-3 `gateway_not_configured` applies once the gateway keys are set on the server.
//
// The record: CommercialCatalogApplication cannot hold it (plan_id / plan_version_id are NOT NULL), so the
// apply is recorded by its commercial audit events (COMMERCIAL_BILLING_REGION_CHANGED, then
// COMMERCIAL_CHANGE_REQUEST_APPLIED). Registration identifiers (§5) are never copied into an audit event
// or a log line: the event names which registration keys the change set, never their values.

export interface CommercialBillingRegionApplyResult {
  request: CommercialChangeRequestRow;
  /** The region after the change (null on an idempotent replay: read it with BillingRegionService.get). */
  region: BillingRegionView | null;
  replayed: boolean;
}
