import { type CommercialApplyResult } from './commercial-apply.service.contract.js';
import { type CommercialChangeRequestRow } from './commercial-change-request.service.contract.js';
import { type SupportExtensionDecision } from './support-extension.js';
// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of support-extension.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-A8 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.1 row A8; DDR v1.2 §3.2(5); Charter §7
// D5; Q7; Recon Report §1 C1, G1) — the support exception overlay service.
//
// `request` is the support_admin's single entry point (`platform:subscription:support`):
//   1. Refusals (nothing is written): not a user principal, scope missing, invalid input, the
//      platform tenant, an unknown tenant, the named subscription is not the OPEN BASE row of
//      that tenant × product, an open change request already exists (Q14), no valid ACTIVE
//      policy (fail closed).
//   2. Under the shared billing lock `billing:<tenant>` (so two concurrent extensions, and the
//      webhook, serialize) the prior overlays of the tenant × product and the requester's live D9
//      attestation are read and `decideSupportExtension` decides against the ACTIVE policy.
//   3. Within bounds → in THE SAME transaction: a SUPPORT_EXTENSION request of kind EXCEPTION with
//      the zero-step BOUNDED_EXCEPTION chain (its basis = the clause and the counter snapshot),
//      then CommercialApplyService.applyBoundedExceptionInTx (the A6 core): DRAFT → APPLYING →
//      APPLIED, the overlay, the CommercialChangeApplication, and every audit event with
//      is_exception = true (SUPPORT_EXTENSION_EXCEPTION_APPLIED carries the counters).
//   4. CCP-R3 (TD-A8-3 refined) — not eligible (the row is not PAST_DUE, or the requester holds no
//      active D9 attestation) → REFUSED with the stable code SUPPORT_EXTENSION_INELIGIBLE: in the
//      same transaction (under the billing lock) exactly ONE SUPPORT_EXTENSION_REFUSED_INELIGIBLE
//      audit event is written; no change request, no overlay, no escalation to Finance.
//   5. Eligible, a limit breach (LENGTH, FREQUENCY, CUMULATIVE) → ESCALATES: a NORMAL
//      SUPPORT_EXTENSION request is created and submitted (Finance-only chain, Q7) and a
//      SUPPORT_EXTENSION_ESCALATED event records the breaches. NOTHING applies: the approved
//      request is applied later through POST /change-requests/{id}/apply (the A6 path).
//      The generic create refuses a SUPPORT_EXTENSION EXTEND that did not come through here
//      (CCP-R3: the eligibility refusal cannot be bypassed by a direct escalation).
// Removal is a SUPPORT_EXTENSION request with operation REMOVE through the generic change-request
// routes (Finance-only chain), applied by the A6 path; this service only reads overlays for it.
//
// No path here writes TenantSubscription (G1; HALT condition of the A8 row) or any usage row.

export const SUPPORT_EXTENSION_SCOPE = 'platform:subscription:support';

/** CCP-R3 (TD-A8-3 refined) — the stable refusal code of an ineligible support extension. */
export const SUPPORT_EXTENSION_INELIGIBLE = 'SUPPORT_EXTENSION_INELIGIBLE' as const;

/** CCP-R3 — the one audit event an eligibility refusal writes. */
export const SUPPORT_EXTENSION_INELIGIBLE_EVENT = 'SUPPORT_EXTENSION_REFUSED_INELIGIBLE';

export interface SupportExtensionRow {
  id: string;
  tenant_id: string;
  product_key: string;
  subscription_id: string;
  change_request_id: string;
  is_exception: boolean;
  days: number;
  grace_until_at_apply: Date | null;
  base_until: Date;
  extends_until: Date;
  policy_version_id: string;
  applied_by: string;
  applied_at: Date;
  removed_at: Date | null;
  removed_by: string | null;
  remove_change_request_id: string | null;
}

export interface RequestSupportExtensionInput {
  tenant_id: string;
  product_key: string;
  subscription_id: string;
  requested_days: number;
  reason: string;
  idempotency_key: string;
}

/** CCP-B6 — the context recorded when an overlay was applied (read from the request and its audit trail). */
export interface SupportExtensionContext {
  policy_version_number: number | null;
  /** The clause the decision used (null when not recorded). */
  clause: Record<string, number> | null;
  /** The counter snapshot of the decision (null when not recorded). */
  counters: Record<string, number> | null;
  /** The applying actor's role keys at the time (server-side snapshot on the apply event). */
  roles_at_apply: string[];
}

/** CCP-B6 — an open BASE subscription row, as the console needs it to request an extension. */
export interface SupportExtensionSubscriptionRow {
  id: string;
  product_key: string;
  source: string;
  status: string;
  grace_until: Date | null;
  current_period_end: Date | null;
}

export interface SupportExtensionOverview {
  extensions: Array<SupportExtensionRow & { active: boolean; context: SupportExtensionContext }>;
  subscriptions: SupportExtensionSubscriptionRow[];
  /** The ACTIVE policy's support-extension clause; null when no valid ACTIVE policy. */
  policy: { version_id: string; version_number: number; clause: Record<string, number>; approval_expiry_hours: number } | null;
}

export type SupportExtensionOutcome =
  | {
      outcome: 'APPLIED';
      replayed: boolean;
      request: CommercialChangeRequestRow;
      extension: SupportExtensionRow;
      application: CommercialApplyResult['application'];
      /** null on an idempotent replay (the decision is in the request's chain basis). */
      decision: SupportExtensionDecision | null;
    }
  | {
      outcome: 'ESCALATED';
      replayed: boolean;
      request: CommercialChangeRequestRow;
      /** null on an idempotent replay (the decision is on the SUPPORT_EXTENSION_ESCALATED event). */
      decision: SupportExtensionDecision | null;
    };
