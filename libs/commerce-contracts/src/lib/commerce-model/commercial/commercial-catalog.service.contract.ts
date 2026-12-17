import { type BillableProductKey } from '../../billing/billable-products.js';
import { type PlanVersionContent, type PlanVersionStatus } from '../plan-version.js';

import { type CatalogDraftEdits, type CatalogVersionTerms } from './commercial-catalog.js';
import { type CommercialChainRule } from './commercial-change-request.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-catalog.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export const CATALOG_DRAFT_SCOPE = 'platform:catalog:draft';

// PLAN-NAMES-1 A2-1 — a plan's name is a display label an Owner edits directly (the Owner-only catalog scope).
export const CATALOG_RENAME_SCOPE = 'platform:catalog:publish';

export const PLAN_NAME_MAX = 60;

/** PLAN-NAMES-1 A2-1 — why a new plan name is refused before anything is read (422); null when it is acceptable. */
export function planNameRefusal(name: string, product_key: string): string | null {
  const n = name.trim();
  if (n.length === 0) return 'name_empty';
  if (n.length > PLAN_NAME_MAX) return 'name_too_long';
  // The console and the product show the product separately ("Aramo Sign plans"); the name never repeats it.
  if (product_key === 'sign' && /\bsign\b/i.test(n)) return 'name_contains_product';
  return null;
}

export const CATALOG_ACTION_TYPES = ['PLAN_VERSION_PUBLISH', 'PLAN_RETIRE'] as const;

export type CatalogActionType = (typeof CATALOG_ACTION_TYPES)[number];

// UNPROCESSABLE — Sign per-seat pricing: a well-formed edit the plan cannot take (price_unit_not_applicable, 422).
export type CommercialCatalogErrorCode = 'NOT_FOUND' | 'NOT_HUMAN' | 'SCOPE_MISSING' | 'CONFLICT' | 'INVALID_INPUT' | 'UNPROCESSABLE';

export class CommercialCatalogError extends Error {
  constructor(
    readonly code: CommercialCatalogErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'CommercialCatalogError';
  }
}

export interface CatalogOpenRequest {
  id: string;
  action_type: CatalogActionType;
  state: string;
  expires_at: Date | null;
}

export interface CatalogVersionSummary {
  id: string;
  plan_id: string;
  version_number: number;
  status: PlanVersionStatus;
  content_checksum: string;
  note: string | null;
  created_by: string;
  created_at: Date;
  published_at: Date | null;
  retired_at: Date | null;
  terms: CatalogVersionTerms;
  /** Open BASE subscriptions pinned to this version. */
  pinned_subscriptions: number;
  open_requests: CatalogOpenRequest[];
}

export interface CommercialCatalogPlanView {
  id: string;
  key: string;
  product_key: BillableProductKey;
  name: string;
  status: string;
  /** BUSINESS | PERSONAL | null — the console offers per-seat pricing only on a BUSINESS self-service plan. */
  tenant_kind: string | null;
  sales_model: string;
  sellable: boolean;
  display_order: number;
  /** Newest first. */
  versions: CatalogVersionSummary[];
}

export interface CatalogProductView {
  product_key: BillableProductKey;
  plans: CommercialCatalogPlanView[];
}

export interface CatalogChainPreview {
  rule: CommercialChainRule;
  step_role_keys: string[];
  policy_version_id: string;
  policy_version_number: number;
  approval_expiry_hours: number;
}

/** CCP PLAN_CREATE (PC-8) — an open request to create a plan (nothing exists until it is applied). */
export interface CatalogPendingPlanCreate {
  id: string;
  plan_key: string;
  name: string;
  product_key: string;
  tenant_kind: string;
  sales_model: string;
  state: string;
  requested_by: string;
  expires_at: Date | null;
}

export interface CatalogPlanCreateView {
  /** PC-4 — per registered product, the AVAILABLE capability keys a new plan may name. */
  available_keys: Array<{ product_key: BillableProductKey; keys: string[] }>;
  /** Open PLAN_CREATE requests, newest first. */
  pending: CatalogPendingPlanCreate[];
}

export interface CatalogView {
  products: CatalogProductView[];
  /** The chain a publish or retire request gets under the ACTIVE policy; null if none is valid. */
  publish_chain: CatalogChainPreview | null;
  /** CCP PLAN_CREATE — creation options and pending creations (same Finance → Owner chain as publish_chain). */
  plan_create: CatalogPlanCreateView;
  /** A4 D2 — the add-on (metered) units a DRAFT of each product can price (the MeteredUnit registry). */
  metered_units: CatalogMeteredUnitsView[];
}

export interface CatalogMeteredUnitsView {
  product_key: BillableProductKey;
  units: { unit_key: string; name: string; quantity_label: string }[];
}

export interface CatalogPinnedTenant {
  tenant_id: string;
  name: string;
}

export interface CatalogVersionDetail {
  version: CatalogVersionSummary;
  plan: Omit<CommercialCatalogPlanView, 'versions'>;
  content: PlanVersionContent;
  pinned_tenants: CatalogPinnedTenant[];
}

export interface CreateDraftInput {
  from_version_id: string;
  note?: string | null;
}

export interface UpdateDraftInput {
  /** The content checksum the editor read (optimistic concurrency). */
  expected_content_checksum: string;
  edits: CatalogDraftEdits;
  note?: string | null;
}
