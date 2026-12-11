import { apiClient } from '@aramo/fe-foundation';

import type { NewPlanPayload } from './new-plan-model';

// CCP-B2 (Program Build Directive §5.3 row B2) — typed client for the product and plan catalog
// (/platform/commercial/catalog, platform-admin) and for the two change-request calls the
// Catalog screen makes to request a publish or a retire (/platform/commercial/change-requests,
// CCP-A3). Request shapes are byte-aligned with the Pact consumer
// (pact/consumers/platform-web-consumer/src/platform-commercial-catalog.consumer.test.ts).
//
// The console NEVER publishes or retires: it creates a PLAN_VERSION_PUBLISH / PLAN_RETIRE
// change request and submits it (Finance → Owner); CCP-A6 applies an approved one.

export type PlanVersionStatus = 'DRAFT' | 'PUBLISHED' | 'RETIRED';
export type CatalogActionType = 'PLAN_VERSION_PUBLISH' | 'PLAN_RETIRE';

export interface CatalogVersionTerms {
  /** Minor units (USD cents); null when contract-priced. */
  list_price_minor: number | null;
  currency: string | null;
  billing_interval: string | null;
  sales_model: string;
  contract_priced: boolean;
  envelopes_per_month: number | null;
  envelopes_unlimited: boolean;
  envelopes_present: boolean;
  /** Binary bytes. */
  storage_bytes: number | null;
  storage_unlimited: boolean;
  storage_present: boolean;
  /**
   * Sign Feature Parity A3 (D1) / A4 (D2) — the add-on unit prices in the version's content
   * (covered by content_checksum, the fingerprint Finance and the Owner approve). Empty = none sold.
   */
  unit_prices?: { unit_key: string; unit_price_minor: number }[];
  /** Sign Mobile M-A12 A1-3 — the regional list prices in the version's content (e.g. IN / INR). */
  regional_prices?: CatalogRegionalPrice[];
  /**
   * Sign Business per-seat directive §3.4 — the version's pricing unit (content key `price_unit`,
   * covered by content_checksum). ACCOUNT (or absent) = per organization; SEAT = per seat.
   */
  price_unit?: CatalogPriceUnit;
  /**
   * Sign Monthly and Annual-Commitment Pricing v1.0 — every billing term the version sells (MONTHLY first; a
   * version without explicit terms: its one derived term). Absent from an older platform-admin.
   */
  billing_terms?: CatalogBillingTerm[];
  /** True when the version carries explicit billing terms. */
  explicit_terms?: boolean;
  /** SIGN-FREE-PARITY-1 S1 — the DAY cap on envelopes (null = none). Absent from an older platform-admin. */
  envelopes_per_day?: number | null;
  /** SIGN-FREE-PARITY-1 S1 — every allowance key the version carries. */
  allowance_keys?: string[];
  /** SIGN-FREE-PARITY-1 S1 — the plan description in the version content. */
  description?: string | null;
  /** SIGN-FREE-PARITY-1 S5 — the feature entitlements of the version. */
  features?: { feature_key: string; enabled: boolean }[];
}

/** One billing term of a version: its own monthly price (minor units) and commitment. */
export interface CatalogBillingTerm {
  term: 'MONTHLY' | 'ANNUAL_COMMIT';
  list_price_minor: number;
  commitment_months: number | null;
}

/** Per-seat directive §3.1 — how a version's list price is charged. */
export type CatalogPriceUnit = 'ACCOUNT' | 'SEAT';

/** M-A12 A1-3 — one regional list price of a version (minor units of its currency). */
export interface CatalogRegionalPrice {
  country: string;
  currency: string;
  amount_minor: number;
  interval: 'MONTH' | 'YEAR';
}

/** A4 D2 — one add-on (metered) unit a draft can price. */
export interface CatalogMeteredUnit {
  unit_key: string;
  name: string;
  quantity_label: string;
}

export interface CatalogOpenRequest {
  id: string;
  action_type: CatalogActionType;
  state: string;
  expires_at: string | null;
}

export interface CatalogVersion {
  id: string;
  plan_id: string;
  version_number: number;
  status: PlanVersionStatus;
  content_checksum: string;
  note: string | null;
  created_by: string;
  created_at: string;
  published_at: string | null;
  retired_at: string | null;
  terms: CatalogVersionTerms;
  pinned_subscriptions: number;
  open_requests: CatalogOpenRequest[];
}

export interface CatalogPlanSummary {
  id: string;
  key: string;
  product_key: string;
  name: string;
  status: string;
  sales_model: string;
  /** Per-seat directive §3.4 — BUSINESS | PERSONAL; the "Priced per seat" toggle shows for BUSINESS only. */
  tenant_kind?: string;
  sellable: boolean;
  display_order: number;
}

export interface CatalogPlan extends CatalogPlanSummary {
  /** Newest first. */
  versions: CatalogVersion[];
}

export interface CatalogChainPreview {
  rule: string;
  step_role_keys: string[];
  policy_version_id: string;
  policy_version_number: number;
  approval_expiry_hours: number;
}

/** CCP PLAN_CREATE (PC-8) — an open request to create a plan (nothing else exists until it is applied). */
export interface CatalogPendingPlanCreate {
  id: string;
  plan_key: string;
  name: string;
  product_key: string;
  tenant_kind: string;
  sales_model: string;
  state: string;
  requested_by: string;
  expires_at: string | null;
}

export interface Catalog {
  products: { product_key: string; plans: CatalogPlan[] }[];
  publish_chain: CatalogChainPreview | null;
  /** CCP PLAN_CREATE — the capability keys a new plan may name (PC-4) and the pending creations. */
  plan_create?: {
    available_keys: { product_key: string; keys: string[] }[];
    pending: CatalogPendingPlanCreate[];
  };
  /** A4 D2 — the add-on units a draft of each product can price. */
  metered_units?: { product_key: string; units: CatalogMeteredUnit[] }[];
}

export interface CatalogVersionDetail {
  version: CatalogVersion;
  plan: CatalogPlanSummary;
  content: Record<string, unknown>;
  pinned_tenants: { tenant_id: string; name: string }[];
  /** CCP Billing Products — the plan's billing products as this version sees them. */
  billing_products: BillingProductView[];
  /** BP-2 — the channels this plan may sell on. */
  billing_eligible: BillingProvider[];
  /** BP-11 — what the plan sells on today (a publish starts from these). */
  billing_carry_forward: BillingProductLink[];
}

export interface CatalogDraftEdits {
  list_price_minor?: number;
  envelopes_per_month?: number | null;
  storage_bytes?: number | null;
  /** A4 D2 — unit key → minor units (USD cents), or null to stop selling the unit on this draft. */
  unit_prices?: Record<string, number | null>;
  /** M-A12 A1-3 — set (amount_minor) or remove (null) the (country, interval) regional price. */
  regional_prices?: { country: string; interval: 'MONTH' | 'YEAR'; currency: string; amount_minor: number | null }[];
  /** Per-seat directive §3.4 — SEAT prices the draft per seat; ACCOUNT per organization (BUSINESS self-service only). */
  price_unit?: CatalogPriceUnit;
  /** Billing terms — the ANNUAL_COMMIT monthly price (minor units, 12-month commitment), or null to remove it. */
  annual_commit_price_minor?: number | null;
  /** SIGN-FREE-PARITY-1 S1 — edit (a positive integer) or remove (null) the existing DAY cap. */
  envelopes_per_day?: number | null;
  /** SIGN-FREE-PARITY-1 S1 — allowance keys to remove (never sign.envelopes). */
  remove_allowances?: string[];
  /** SIGN-FREE-PARITY-1 S1 — the plan description, or null to clear it. */
  description?: string | null;
  /** SIGN-FREE-PARITY-1 S5 — feature entitlements to set. */
  features?: Record<string, boolean>;
}

export interface CatalogChangeRequest {
  id: string;
  action_type: string;
  state: string;
  required_chain: { rule: string; steps: { step_index: number; role_key: string }[] };
  policy_version_id: string;
}

// CCP Billing Products, One Catalog Across Web and Apps, Directive v1.0 (LOCKED) — one billing product per
// plan and interval on the web (Stripe), the App Store and Google Play, created and priced by the console.
export type BillingProvider = 'STRIPE' | 'APP_STORE' | 'GOOGLE_PLAY' | 'RAZORPAY'; // + India Billing §4.2
export type BillingInterval = 'MONTH' | 'YEAR';
export interface BillingProductLink {
  provider: BillingProvider;
  interval: BillingInterval;
  product_id: string;
}
export type BillingSyncStatus = 'PENDING' | 'SYNCED' | 'NEEDS_ATTENTION' | 'FAILED' | 'NOT_CONFIGURED';
export interface BillingProductView extends BillingProductLink {
  origin: 'CREATED' | 'ADOPTED' | null;
  linked: boolean;
  sync: null | {
    id: string;
    change_request_id: string;
    plan_version_id: string;
    status: BillingSyncStatus;
    attempts: number;
    store_state: string | null;
    last_error: string | null;
    synced_at: string | null;
    next_attempt_at: string;
  };
}
export interface BillingProductsPayload {
  products: BillingProductLink[];
  stop_selling?: BillingProvider[];
  apple_review_screenshot_asset_id?: string;
  /** A1-1 — what the App Store and Google Play show (Apple limits: name 2..30, description ≤ 45). */
  listing?: { name: string; description: string };
  /** A1-2 — countries a store sells in today that this version explicitly stops selling in. */
  stop_countries?: string[];
}
export interface BillingPreviewChannel extends BillingProductLink {
  configured: boolean;
  /** A1-2 — countries the store sells in today that this version has no price for (absent on an older API). */
  stops?: string[];
  error: string | null;
  prices: { country: string; currency: string; amount_minor: number; available: boolean; nearest: number[] }[];
}
export interface BillingMismatchEntry {
  plan_key: string;
  plan_version_id: string;
  provider: BillingProvider;
  interval: BillingInterval;
  product_id: string;
  country: string;
  currency: string;
  catalog_amount_minor: number;
  live_amount_minor: number | null;
  status: 'MATCH' | 'MISMATCH' | 'MISSING_IN_STORE' | 'STORE_PRICE_UNAVAILABLE';
}

const CAT = '/platform/commercial/catalog';
const CR = '/platform/commercial/change-requests';

export const catalogApi = {
  // platform:catalog:read
  getCatalog(): Promise<Catalog> {
    return apiClient.get(CAT);
  },
  getVersion(versionId: string): Promise<CatalogVersionDetail> {
    return apiClient.get(`${CAT}/versions/${encodeURIComponent(versionId)}`);
  },
  // platform:catalog:draft
  /** PLAN-NAMES-1 A2-1 — an Owner renames a plan (its display label); expectedName guards a racing edit (409). */
  renamePlan(planId: string, name: string, expectedName: string): Promise<{ plan: CatalogPlanSummary }> {
    return apiClient.patch(`${CAT}/plans/${encodeURIComponent(planId)}`, { name, expected_name: expectedName });
  },
  createDraft(planId: string, fromVersionId: string): Promise<{ version: CatalogVersion }> {
    return apiClient.post(`${CAT}/plans/${encodeURIComponent(planId)}/drafts`, { from_version_id: fromVersionId });
  },
  updateDraft(versionId: string, expectedChecksum: string, edits: CatalogDraftEdits): Promise<{ version: CatalogVersion }> {
    return apiClient.patch(`${CAT}/versions/${encodeURIComponent(versionId)}`, { expected_content_checksum: expectedChecksum, ...edits });
  },
  /** CCP Billing Products BP-5 — the exact per-channel prices a publish would set. */
  async previewBilling(versionId: string, products: BillingProductLink[]): Promise<BillingPreviewChannel[]> {
    const out = await apiClient.post<{ channels: BillingPreviewChannel[] }>(`${CAT}/versions/${encodeURIComponent(versionId)}/billing-preview`, { products });
    return out.channels;
  },
  /** CCP Billing Products BP-7 — upload the App Store review screenshot (PNG / JPEG, iPhone size). */
  async uploadReviewScreenshot(planId: string, file: { name: string; type: string; base64: string }): Promise<{ id: string; width: number; height: number }> {
    return apiClient.post(`${CAT}/plans/${encodeURIComponent(planId)}/billing-assets/apple-review-screenshot`, { file_name: file.name, content_type: file.type, content_base64: file.base64 });
  },
  /** CCP Billing Products BP-10 — retry a provider sync that did not succeed (owner). */
  async retryBillingSync(syncId: string): Promise<void> {
    await apiClient.post(`${CAT}/billing-sync/${encodeURIComponent(syncId)}/retry`);
  },
  /** CCP Billing Products BP-12 — catalog vs live price on every channel (billing:read). */
  async billingMismatchReport(): Promise<BillingMismatchEntry[]> {
    const out = await apiClient.get<{ billing_products?: BillingMismatchEntry[] }>('/platform/commercial/store-price-reconciliation');
    return out.billing_products ?? [];
  },
  // CCP-A3: the requester scope for these two actions is platform:catalog:draft (service-checked).
  async requestCatalogChange(input: {
    action_type: CatalogActionType;
    plan_version_id: string;
    reason: string;
    evidence: string;
    idempotency_key: string;
    /** CCP Billing Products — a publish carries the plan's billing products (BP-10 / BP-11). */
    billing_products?: BillingProductsPayload;
    /** SIGN-FREE-PARITY-1 S1 — a FREE plan's publish may also move its open subscriptions to the version. */
    adopt_free_subscriptions?: boolean;
  }): Promise<CatalogChangeRequest> {
    // Merge train TD-MERGE-10: CCP-B2-backend gives these payloads a closed key set
    // ({plan_version_id[, provider_price_ref]}), so the evidence travels in the reason, the
    // convention CCP-B5 uses ("<reason>\n\nEvidence: <evidence>").
    const created = await apiClient.post<{ request: CatalogChangeRequest }>(CR, {
      action_type: input.action_type,
      payload: {
        plan_version_id: input.plan_version_id,
        ...(input.billing_products !== undefined ? { billing_products: input.billing_products } : {}),
        ...(input.adopt_free_subscriptions === true ? { adopt_free_subscriptions: true } : {}),
      },
      reason: `${input.reason.trim()}\n\nEvidence: ${input.evidence.trim()}`,
      idempotency_key: input.idempotency_key,
    });
    const submitted = await apiClient.post<{ request: CatalogChangeRequest }>(`${CR}/${encodeURIComponent(created.request.id)}/submit`);
    return submitted.request;
  },
  /**
   * Architect ruling TD-A6-13: an APPROVED (or APPLY_FAILED) catalog request is executed through
   * the governed apply route CCP-A6 added (POST /platform/commercial/change-requests/{id}/apply);
   * the publish/retire apply itself is CCP-B2-backend. The server decides who may apply and
   * reports the resulting state; the console only renders it. Coded against that contract — the
   * B2 worktree base predates A6, so it is mocked in the specs and wired by the lead at merge.
   */
  /**
   * CCP-A6-R (Architect TD-B2-3: apply is requester-only in v1) — whether THIS caller may apply
   * the request now, from the server's `apply_actionable` on the request read. Merge train
   * TD-MERGE-9: the Apply button renders only when this is true.
   */
  /**
   * CCP PLAN_CREATE (catalog row 17) — create and submit a PLAN_CREATE change request (requester scope
   * platform:catalog:draft; Finance → Owner). Nothing is created until the approved request is applied
   * by its requester (POST …/{id}/apply). Same evidence convention as the publish request.
   */
  async requestPlanCreate(input: { payload: NewPlanPayload; reason: string; evidence: string; idempotency_key: string }): Promise<CatalogChangeRequest> {
    const created = await apiClient.post<{ request: CatalogChangeRequest }>(CR, {
      action_type: 'PLAN_CREATE',
      payload: input.payload,
      reason: `${input.reason.trim()}\n\nEvidence: ${input.evidence.trim()}`,
      idempotency_key: input.idempotency_key,
    });
    const submitted = await apiClient.post<{ request: CatalogChangeRequest }>(`${CR}/${encodeURIComponent(created.request.id)}/submit`);
    return submitted.request;
  },
  async isApplyActionable(id: string): Promise<boolean> {
    const out = await apiClient.get<{ apply_actionable?: boolean }>(`${CR}/${encodeURIComponent(id)}`);
    return out.apply_actionable === true;
  },
  async applyChangeRequest(id: string): Promise<CatalogChangeRequest> {
    const out = await apiClient.post<{ request: CatalogChangeRequest }>(`${CR}/${encodeURIComponent(id)}/apply`);
    return out.request;
  },
};
