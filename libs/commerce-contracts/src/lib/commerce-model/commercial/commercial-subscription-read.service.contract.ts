import { type TaxAvailability } from '../../subscription/subscription-views.js';
import { type BillingPeriod } from '../billing-period.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-subscription-read.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-B3 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.3 row B3; pre-execution record C-1;
// PLATFORM-UX-1 Amendment A1-4a; Conversion Rule C-8) — the READ-ONLY commercial reads behind the
// Subscriptions workbench and the tenant Commercial tab.
//
//   listWorkbench   the latest BASE subscription per tenant × product: the open row when one
//                   exists, else the most recently ended row.
//   tenantOverview  per product (sign, ats, portal, intelligence): the entitlement with its grant /
//                   revoke provenance, the latest BASE row, the OPEN reconciliation flags (held
//                   activations surfaced to operators, C-8) with their linked conversion request,
//                   and the tenant × product's open (Q14) change request.
//
// No money: no price, amount or currency is read or returned (A1-4a). Nothing here writes or calls
// the billing provider; the provider subscription ref is reduced to `provider_linked`. Each call
// runs in ONE REPEATABLE READ transaction opened READ ONLY (a consistent snapshot; a write raises).

/** The product order of the tenant overview (every Capability that names a product). */
export const OVERVIEW_PRODUCT_KEYS = ['sign', 'ats', 'portal', 'intelligence'] as const;

export type OverviewProductKey = (typeof OVERVIEW_PRODUCT_KEYS)[number];

export interface WorkbenchSubscription {
  readonly subscription_id: string;
  readonly product_key: string;
  readonly plan: { readonly id: string; readonly key: string; readonly name: string; readonly sales_model: string };
  readonly plan_version: { readonly id: string; readonly version_number: number; readonly status: string };
  readonly source: string;
  readonly status: string;
  readonly started_at: Date;
  readonly ended_at: Date | null;
  readonly period_anchor: Date;
  /** The billing period containing as_of; null for an ended row. */
  readonly current_period: BillingPeriod | null;
  readonly current_period_end: Date | null;
  readonly grace_until: Date | null;
  readonly commitment_end: Date | null;
  /** CCP-PERSONAL-ARRANGED-1 — COMP | AGREED for a row arranged by Aramo; null otherwise. */
  readonly arrangement: string | null;
  readonly contract: { readonly id: string; readonly contract_ref: string } | null;
  /** A provider subscription is linked (the ref itself is not exposed here). */
  readonly provider_linked: boolean;
  /** Reasons of the OPEN reconciliation flags of the tenant attributed to this product (sorted, distinct). */
  readonly open_flags: string[];
  readonly active_extensions: { readonly count: number; readonly exception: boolean };
}

export interface WorkbenchRow extends WorkbenchSubscription {
  readonly tenant: { readonly id: string; readonly name: string | null; readonly slug: string | null };
}

export interface WorkbenchResult {
  readonly as_of: Date;
  readonly rows: WorkbenchRow[];
}

export type EntitlementState = 'ACTIVE' | 'REVOKED' | 'NONE';

export interface ProductEntitlement {
  readonly capability: string;
  readonly state: EntitlementState;
  readonly granted_source: string | null;
  readonly granted_at: Date | null;
  readonly granted_by: string | null;
  readonly change_request_id: string | null;
  readonly revoked_at: Date | null;
  readonly revoked_by: string | null;
  readonly revoke_change_request_id: string | null;
}

export interface OverviewFlag {
  readonly id: string;
  readonly reason: string;
  readonly provider: string;
  readonly subscription_ref: string;
  readonly intent_id: string | null;
  readonly detected_at: Date;
  readonly conversion: { readonly change_request_id: string; readonly state: string; readonly direction: string | null } | null;
}

export interface OverviewOpenRequest {
  readonly id: string;
  readonly action_type: string;
  readonly kind: string;
  readonly state: string;
  readonly requested_by: string;
  readonly created_at: Date;
}

export interface OverviewProduct {
  readonly product_key: OverviewProductKey;
  /** In the product registry (BILLABLE_PRODUCT_KEYS, product-registry.ts; v1 = sign only). */
  readonly registered: boolean;
  readonly entitlement: ProductEntitlement;
  readonly subscription: WorkbenchSubscription | null;
  readonly flags: OverviewFlag[];
  readonly open_request: OverviewOpenRequest | null;
}

export interface TenantCommercialOverview {
  readonly as_of: Date;
  readonly tenant: { readonly id: string; readonly name: string; readonly slug: string | null; readonly kind: string };
  readonly products: OverviewProduct[];
  /** CCP-C5 — tax is a designed disabled state until Stripe Tax registration (PBD §10). */
  readonly tax: TaxAvailability;
}
