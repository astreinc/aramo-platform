import { type PlanVersionContent } from '../plan-version.js';

import { type CommercialChangeRequestRow } from './commercial-change-request.service.contract.js';
import { type CommercialCatalogApplicationRow } from './commercial-catalog-apply.service.contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-apply.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

/** Test seam (fault injection): called at each named point inside the apply transaction. */
export const COMMERCIAL_APPLY_FAULT_HOOK = Symbol('COMMERCIAL_APPLY_FAULT_HOOK');

export type CommercialApplyFaultPoint =
  | 'after_subscription_write'
  | 'after_entitlement_write'
  | 'before_applied'
  // CCP-C8-PR (§4.3 failure recovery) — the PREPAID SUBSCRIPTION_OPEN steps.
  | 'c8pr_after_receipt_verified'
  | 'c8pr_after_subscription_insert'
  | 'c8pr_after_contract_insert'
  | 'c8pr_after_obligations_insert'
  | 'c8pr_after_receipt_link';

export type CommercialApplyFaultHook = (point: CommercialApplyFaultPoint, ctx: { change_request_id: string }) => void | Promise<void>;

/** Why an apply attempt failed (the request moves to APPLY_FAILED; retryable). */
export type CommercialApplyFailureCode =
  | 'STRIPE_OWNED' // G1: the row is owned by the provider (billing_subscription_ref set, or SELF_SERVICE)
  | 'TARGET_STALE' // the open row is not the one the approved payload names (or it has ended)
  | 'TARGET_NOT_FOUND' // the named subscription does not exist for this tenant × product
  | 'TARGET_NOT_GOVERNED' // the named row is not a governed (MANUAL) BASE row
  | 'TARGET_NOT_REPLACEABLE' // the prior open row is FREE and the open is not an arranged PERSONAL plan for a PERSONAL tenant (CCP-PERSONAL-ARRANGED-1 P-1)
  | 'PLAN_NOT_FOUND' // no plan with the key for this product
  | 'PLAN_VERSION_MISMATCH' // the version is not a version of that plan
  | 'PLAN_VERSION_NOT_PUBLISHED' // G3: only a PUBLISHED version is pinned
  | 'PLAN_NOT_ASSIGNABLE' // an INACTIVE or FREE plan is never assigned by a change request
  | 'PLAN_TENANT_KIND_MISMATCH' // the plan is for another tenant kind
  | 'NO_CHANGE' // SUBSCRIPTION_CHANGE to the version already pinned
  | 'CAPABILITY_NOT_IN_PRODUCT' // ENTITLEMENT_GRANT / _REVOKE of a capability outside the product bundle
  | 'CAPABILITY_NOT_REVOCABLE' // CCP-A7: ENTITLEMENT_REVOKE of `core` (shared, non-commercial; C-20)
  | 'CAPABILITY_NOT_HELD' // CCP-A7: ENTITLEMENT_REVOKE of a capability not active for the tenant (stale)
  | 'TENANT_NOT_FOUND'
  | 'INVALID_PAYLOAD' // the frozen payload does not meet the A6 schema
  | 'ONE_OPEN_BASE_VIOLATION' // G2 backstop: the partial unique index refused a second open row
  // T8 + Architect dispositions DR-A6-1…4 (2026-10-25); no proration, reset or rollover exists:
  | 'USAGE_EXCEEDS_NEW_LIMIT' // DR-A6-1: consumed + reserved exceed a lowered limit
  | 'USAGE_CROSS_PERIOD' // DR-A6-2: the billing period would move under recorded consumption
  | 'RESERVATION_CONFLICT' // DR-A6-3: valid reservations would stop counting (double consumption)
  | 'FUTURE_EFFECTIVE_DATE' // DR-A6-4: future-dated; never APPLIED early, no scheduler
  | 'USAGE_TREATMENT_UNDEFINED' // an allowance is dropped or its period kind changes (no treatment defined)
  | 'CONTRACT_ALREADY_RECORDED' // the governed row already has a contract
  | 'CONTRACT_REF_TAKEN' // contract_ref is unique across the platform
  | 'CONTRACT_MISMATCH' // the named contract does not govern the row (or a contract-linked END names none)
  | 'EXTENSION_NOT_FOUND'
  | 'EXTENSION_ALREADY_REMOVED'
  // CCP-C8-PR (PR-6 … PR-9, §4.2, §5) — PAYMENT_RECORD and the PREPAID activation gate.
  | 'PAYMENT_ALREADY_RECORDED'
  | 'PAYMENT_REFERENCE_DUPLICATE'
  | 'PAYMENT_NOT_RECORDED'
  | 'PAYMENT_OBLIGATION_MISMATCH'
  | 'PAYMENT_AMOUNT_UNSUPPORTED'
  | 'PAYMENT_RECORD_NOT_GOVERNED'
  | 'PAYMENT_CORRECTION_TARGET_INVALID'
  | 'PAYMENT_TERMS_CHANGE_UNDEFINED'
  | 'UNEXPECTED';

 // any other error (fault, DB error): rolled back, recorded, retryable

export interface CommercialChangeApplicationRow {
  id: string;
  change_request_id: string;
  action_type: string;
  tenant_id: string;
  product_key: string;
  subscription_id: string | null;
  replaced_subscription_id: string | null;
  from_plan_version_id: string | null;
  to_plan_version_id: string | null;
  capabilities: string[];
  capabilities_inserted: string[];
  /** CCP-A7 — what an ENTITLEMENT_REVOKE revoked (empty for every other action). */
  capabilities_revoked: string[];
  attempt: number;
  applied_by: string;
  applied_at: Date;
}

/** CCP-A8 — the bounded-exception evidence recorded on its audit events (Recon Report §1 C1). */
export interface BoundedExceptionEvidence {
  clause: Record<string, unknown>;
  counters: Record<string, unknown>;
}

/**
 * T8 + DR-A6-1 (Architect, 2026-10-25) — compare the terms of a same-period, immediately effective
 * change. The usage ledger counts per (tenant, allowance key, period_start), so with the period
 * kept the existing consumption and reservations carry over exactly (nothing reset or
 * manufactured). Per term:
 *   'undefined'  an allowance of `from` is missing in `to`, or its period kind changes;
 *   'lowered'    a limit is lower (or limited where it was unlimited), or a short-window cap is
 *                added or tightened: admissible only while consumed + reserved fit the new limit;
 *   otherwise    the term is met or exceeded (an upgrade): no usage check needed.
 */
export interface TermChange {
  kind: 'allowance' | 'capacity' | 'window';
  key: string;
  window_kind?: string;
  change: 'undefined' | 'lowered';
  new_limit: number | null;
}

export function changedTerms(from: PlanVersionContent, to: PlanVersionContent): TermChange[] {
  const out: TermChange[] = [];
  const lower = (f: { unlimited: boolean; q: number | null }, t: { unlimited: boolean; q: number | null }): boolean =>
    !t.unlimited && (f.unlimited || f.q === null || t.q === null || t.q < f.q);
  for (const a of from.allowances) {
    const b = to.allowances.find((x) => x.allowance_key === a.allowance_key);
    if (b === undefined || b.period !== a.period) out.push({ kind: 'allowance', key: a.allowance_key, change: 'undefined', new_limit: null });
    else if (lower({ unlimited: a.unlimited, q: a.included_quantity }, { unlimited: b.unlimited, q: b.included_quantity })) {
      out.push({ kind: 'allowance', key: a.allowance_key, change: 'lowered', new_limit: b.included_quantity ?? 0 });
    }
  }
  for (const c of from.capacities) {
    const d = to.capacities.find((x) => x.capacity_key === c.capacity_key);
    if (d === undefined) out.push({ kind: 'capacity', key: c.capacity_key, change: 'lowered', new_limit: 0 });
    else if (lower({ unlimited: c.unlimited, q: c.limit_quantity }, { unlimited: d.unlimited, q: d.limit_quantity })) {
      out.push({ kind: 'capacity', key: c.capacity_key, change: 'lowered', new_limit: d.limit_quantity ?? 0 });
    }
  }
  for (const w of to.allowance_windows) {
    const v = from.allowance_windows.find((x) => x.allowance_key === w.allowance_key && x.window_kind === w.window_kind);
    if (v === undefined || w.limit_quantity < v.limit_quantity) out.push({ kind: 'window', key: w.allowance_key, window_kind: w.window_kind, change: 'lowered', new_limit: w.limit_quantity });
  }
  return out;
}

/**
 * CCP-PERSONAL-ARRANGED-1 P-1 — which 'undefined' terms of a same-period change are refused outright, and
 * which are admissible only on ZERO usage in the current billing period (the caller counts RESERVED +
 * CONSUMED under the allowance key's advisory lock).
 *
 * Typed divergence (CI on PR #1147): recon §2.2 assumed the Free → Standard usage check passes; the
 * published Personal Free version carries `sign.forms` (5 MONTHLY), which the Personal Standard version
 * does not (forms are not built: NOT_AVAILABLE in feature-availability.ts, so no usage of it exists). A
 * dropped allowance therefore has a defined treatment ONLY when the replaced row is FREE (the P-1 FREE
 * replacement) and nothing was used: nothing is stranded. A changed period kind, and every drop on any
 * other replacement (MANUAL, DEVELOPMENT, …), stays USAGE_TREATMENT_UNDEFINED exactly as before.
 */
export function undefinedTermTreatment(
  changes: readonly TermChange[],
  to: PlanVersionContent,
  replacedSource: string | null,
): { refused: TermChange[]; zeroUsageRequired: TermChange[] } {
  const refused: TermChange[] = [];
  const zeroUsageRequired: TermChange[] = [];
  for (const c of changes) {
    if (c.change !== 'undefined') continue;
    const dropped = c.kind === 'allowance' && !to.allowances.some((x) => x.allowance_key === c.key);
    if (replacedSource === 'FREE' && dropped) zeroUsageRequired.push(c);
    else refused.push(c);
  }
  zeroUsageRequired.sort((a, b) => a.key.localeCompare(b.key));
  return { refused, zeroUsageRequired };
}

export interface CommercialApplyResult {
  request: CommercialChangeRequestRow;
  /** The CCP-A6 application (subscription / entitlement); null for a catalog apply. */
  application: CommercialChangeApplicationRow | null;
  /** CCP-B2-backend — the catalog application (plan-version publish / retire); null otherwise. */
  catalog_application: CommercialCatalogApplicationRow | null;
  /** The request was already APPLIED: nothing was written (idempotent replay). */
  replayed: boolean;
}
