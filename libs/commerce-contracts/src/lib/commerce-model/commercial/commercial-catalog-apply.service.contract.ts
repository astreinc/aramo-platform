import { type CommercialChangeRequestRow } from './commercial-change-request.service.contract.js';
// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-catalog-apply.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export interface CommercialCatalogApplicationRow {
  id: string;
  change_request_id: string;
  action_type: string;
  plan_id: string;
  plan_version_id: string;
  retired_plan_version_id: string | null;
  provider_price_ref: string | null;
  attempt: number;
  applied_by: string;
  applied_at: Date;
}

/** Test seam (fault injection) for the catalog apply. */
export const COMMERCIAL_CATALOG_APPLY_FAULT_HOOK = Symbol('COMMERCIAL_CATALOG_APPLY_FAULT_HOOK');

export type CommercialCatalogApplyFaultHook = (point: 'after_catalog_write' | 'before_applied', ctx: { change_request_id: string }) => void | Promise<void>;

export interface CommercialCatalogApplyResult {
  request: CommercialChangeRequestRow;
  catalog_application: CommercialCatalogApplicationRow;
  replayed: boolean;
}
