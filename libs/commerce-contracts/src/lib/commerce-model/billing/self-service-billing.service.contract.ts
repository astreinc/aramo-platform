import { type LegalDocumentKey } from '../../legal/legal-documents.js';
import { type BillableProductKey } from '../../billing/billable-products.js';

import { type BillingCommandRow } from './billing-command.service.contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of self-service-billing.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-C7 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.2 row C7, §10; Charter :95 "act on them
// only through Stripe commands", :99 "Tenant-side billing self-service stays a tenant-tier,
// owner-only act"; Conversion Rule C-15, C-22, C-23; MP-A2 N-11, N-12) — tenant self-service
// visibility and the owner's upgrade / cancel, per registered product.
//
//   view     GET  — the product's legal-terms state, its open SELF_SERVICE row, every pending
//                   provider change (C-23) and, per action, whether it is available and why not.
//                   The SAME gates as the actions (one evaluator), so the view never offers what
//                   the action refuses.
//   cancel   POST — CANCEL_AT_PERIOD_END only: one locked local transaction writes the owner's
//                   SelfServiceBillingRequest and enqueues the CCP-C1 SUBSCRIPTION_CANCEL
//                   (AT_PERIOD_END) command in the SAME transaction (the outbox). The provider call
//                   happens later, outside any transaction (C1 dispatcher); the change is
//                   pending-provider until the applied provider state confirms it (C1, C-23).
//   upgrade  POST — every gate, then refused FINANCIAL_TREATMENT_UNDEFINED: a provider price
//                   change needs a proration / usage ruling (TD-C1-2; T8 usage rule; Charter L3).
//                   Nothing is written. Decision request DR-C7-1.
//
// Gates, in order (the first that fails is the stable refusal code):
//   1. PRODUCT_NOT_SELF_SERVICE        the product has no self-service registry entry (fail closed).
//   2. SELF_SERVICE_TERMS_NOT_APPROVED the product's terms document has no APPROVED version: the
//                                      designed disabled state (PBD §10: NOT DELIVERED until
//                                      approved legal terms). In force today (sign ToS is DRAFT).
//   3. GOVERNED_SUBSCRIPTION_OPEN      the tenant holds an open governed (MANUAL) row of the product
//                                      (A6, D2/H5; C-15: a self-service path never ends, re-sources
//                                      or re-points a governed row). DB backstop: the request trigger.
//   4. ACTIVATION_PENDING              a held self-service activation is open (A6 hold, C-7/C-8).
//   5. CONVERSION_IN_PROGRESS          an open CONVERSION change request, or a live release (C2).
//   6. NO_SELF_SERVICE_SUBSCRIPTION    no open, provider-linked SELF_SERVICE base row of the product.
//   7. PROVIDER_CHANGE_PENDING         an unconfirmed provider command already targets that row.
//   8. per action: cancel — ALREADY_CANCELING; FINANCIAL_TREATMENT_UNDEFINED inside a commitment
//      term (DR-C2-1: no early cancellation). upgrade — PLAN_NOT_AVAILABLE; then
//      FINANCIAL_TREATMENT_UNDEFINED (DR-C7-1).
// Owner-only authority (sign:billing:manage, ADR-0035 D-3) and the BUSINESS-tenant rule are the
// caller's (the sign-service controller), as for checkout and portal.

export const SELF_SERVICE_ACTIONS = ['CANCEL_AT_PERIOD_END', 'UPGRADE'] as const;

export type SelfServiceAction = (typeof SELF_SERVICE_ACTIONS)[number];

export type SelfServiceRefusal =
  | 'PRODUCT_NOT_SELF_SERVICE'
  | 'SELF_SERVICE_TERMS_NOT_APPROVED'
  | 'GOVERNED_SUBSCRIPTION_OPEN'
  | 'ACTIVATION_PENDING'
  | 'CONVERSION_IN_PROGRESS'
  | 'NO_SELF_SERVICE_SUBSCRIPTION'
  | 'PROVIDER_CHANGE_PENDING'
  | 'ALREADY_CANCELING'
  | 'PLAN_NOT_AVAILABLE'
  | 'FINANCIAL_TREATMENT_UNDEFINED';

export class SelfServiceRefusedError extends Error {
  constructor(
    public readonly reason: SelfServiceRefusal,
    public readonly detail: string | null = null,
  ) {
    super(detail ?? reason);
    this.name = 'SelfServiceRefusedError';
  }
}

/**
 * The per-product self-service registry: which terms document governs the product's self-service
 * actions. Keyed by the CLOSED product registry (BillableProductKey = sign only), so a product without an
 * entry cannot compile in, and a registry value beyond `sign` needs approved pricing first (PBD §7.1).
 */
export interface SelfServiceProductEntry {
  readonly terms_document: LegalDocumentKey;
  // Sign Catalog v2 §4.3 (P-4) — the terms governing a PERSONAL tenant's self-service actions.
  readonly personal_terms_document?: LegalDocumentKey;
}

export const SELF_SERVICE_PRODUCTS: Readonly<Record<BillableProductKey, SelfServiceProductEntry>> = {
  sign: { terms_document: 'sign.terms_of_service', personal_terms_document: 'sign.personal_terms_of_service' },
};

/** Injection token for a test-only fixture registry (never bound in a shipped module). */
export const SELF_SERVICE_PRODUCT_REGISTRY = 'SELF_SERVICE_PRODUCT_REGISTRY';

/** The cancel mode is fixed: an at-period-end cancel (no proration, no refund; DR-C2-1, TD-C1-5). */
export const SELF_SERVICE_CANCEL_STEP = 'cancel_at_period_end';

/** DR-C7-1 — a provider price change waits for its proration / usage ruling. */
export const PRICE_CHANGE_UNDEFINED_DETAIL = 'PRICE_CHANGE: a provider price change needs a proration and usage-transition ruling (TD-C1-2, T8)';

export const COMMITMENT_TERM_DETAIL = 'COMMITMENT_TERM: a cancellation inside the commitment term has no approved financial treatment (DR-C2-1)';

export interface SelfServiceActionState {
  available: boolean;
  reason: SelfServiceRefusal | null;
}

export interface SelfServicePendingChange {
  action: string;
  state: string;
  requested_at: Date;
  confirmed_at: Date | null;
}

export interface SelfServiceView {
  product_key: BillableProductKey;
  terms: { state: 'APPROVED' | 'NOT_APPROVED'; document_key: LegalDocumentKey; version: string | null; url: string | null };
  subscription: { plan_key: string; status: string; current_period_end: Date | null; cancel_at_period_end: boolean; commitment_end: Date | null } | null;
  // C-23 — true while any self-service change of this product is not provider-confirmed.
  pending_provider: boolean;
  pending_changes: SelfServicePendingChange[];
  actions: { cancel: SelfServiceActionState; upgrade: SelfServiceActionState };
}

export interface SelfServiceCancelResult {
  request_id: string;
  action: 'CANCEL_AT_PERIOD_END';
  status: 'PENDING_PROVIDER' | 'CONFIRMED';
  pending_provider: boolean;
  command: BillingCommandRow;
  replayed: boolean;
}
