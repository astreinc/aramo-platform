import { type ApprovalRefusal } from './commercial-approval-eligibility.js';
import { COMMERCIAL_ACTIONS, type CommercialActionType, type CommercialChangeRequestKind, type CommercialChangeRequestState, type CommercialRequiredChain, isA6Applicable, isA7Applicable, isBillingAdjustmentAction, isCatalogApplicable } from './commercial-change-request.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-change-request.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export const COMMERCIAL_CLOCK = Symbol('COMMERCIAL_CLOCK');

export type CommercialClock = () => Date;

export interface CommercialActor {
  user_id: string;
  /** The verified token's actor_kind. */
  actor_kind: string;
  /** The server-resolved effective scopes of this request (JwtAuthGuard). */
  scopes: readonly string[];
}

export interface CommercialCallContext {
  platform_tenant_id: string;
  correlation_id: string;
}

export type CommercialChangeRequestErrorCode =
  | 'NOT_FOUND'
  | 'NOT_HUMAN'
  | 'NOT_REQUESTER'
  | 'REQUESTER_SCOPE_MISSING'
  | 'REQUESTER_AUTHORITY_UNDEFINED'
  | 'REQUESTER_ROLE_MISSING'
  | 'LAST_OWNER'
  | 'KIND_NOT_SUPPORTED'
  | 'INVALID_INPUT'
  | 'TENANT_NOT_FOUND'
  | 'STATE_INVALID'
  | 'OPEN_REQUEST_EXISTS'
  | 'IDEMPOTENCY_KEY_CONFLICT'
  | 'INTEGRITY'
  // CCP-A6 — apply was asked for an action type A6 does not apply.
  | 'ACTION_NOT_APPLICABLE'
  // CCP-A6-R (TD-A6-3) — the requester no longer holds the requester scope at apply time.
  | 'REQUESTER_NO_LONGER_AUTHORIZED'
  // CCP-A6-R (Charter Amendment A1, AD-7) — the apply authority has expired.
  | 'APPLY_EXPIRED'
  // CCP-R3 (TD-A8-3 refined) — a support extension that is not eligible (refused, not escalated).
  | 'SUPPORT_EXTENSION_INELIGIBLE'
  // CCP-C4-P (Amendment A1 RF-3…RF-5) — the refund is not refundable now (details.refusal).
  | 'REFUND_NOT_REFUNDABLE'
  // CCP-ACC-1 (TD-ACC-1 Option B) — the withdrawal of an APPLY_FAILED POLICY_ACTIVATE refused:
  // an apply is executing (its locks are held) | the last attempt is not resolved by its failure
  // record | the activation committed (the request is, or was reconciled to, APPLIED).
  | 'APPLY_IN_PROGRESS'
  | 'APPLY_UNRESOLVED'
  | 'ALREADY_APPLIED'
  // CCP-C8-PR (PAYMENT_RECORD amendment PR-5…PR-9, §4.2, K-1) — a payment refusal at creation
  // (details.refusal: one of PAYMENT_REFUSAL_CODES); audited by one COMMERCIAL_PAYMENT_REFUSED event.
  | 'PAYMENT_REFUSED'
  // CCP PLAN_CREATE (PC-6) — the plan key is taken, or another open PLAN_CREATE names it (details.reason).
  | 'PLAN_KEY_TAKEN';

export class CommercialChangeRequestError extends Error {
  constructor(
    readonly code: CommercialChangeRequestErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'CommercialChangeRequestError';
  }
}

/** One of the seven approval refusals (the refusal is audited before this is thrown). */
export class CommercialApprovalRefusedError extends Error {
  constructor(
    readonly refusal: ApprovalRefusal,
    readonly detail: Record<string, unknown>,
  ) {
    super(`approval refused (${refusal})`);
    this.name = 'CommercialApprovalRefusedError';
  }
}

/** The specific chain cannot be fulfilled by independent eligible humans (A9 gate). */
export class CommercialNotBootstrappedError extends Error {
  constructor(readonly detail: Record<string, unknown>) {
    super('the approval chain cannot be fulfilled by independent eligible humans');
    this.name = 'CommercialNotBootstrappedError';
  }
}

export interface CommercialChangeRequestRow {
  id: string;
  action_type: string;
  kind: string;
  state: string;
  tenant_id: string | null;
  product_key: string | null;
  payload: unknown;
  payload_checksum: string;
  required_chain: unknown;
  policy_version_id: string;
  policy_checksum: string;
  requested_by: string;
  reason: string;
  idempotency_key: string;
  created_at: Date;
  submitted_at: Date | null;
  expires_at: Date | null;
  approved_at: Date | null;
  rejected_at: Date | null;
  rejected_by: string | null;
  rejection_reason: string | null;
  withdrawn_at: Date | null;
  expired_at: Date | null;
  apply_attempts: number;
  applied_at: Date | null;
  updated_at: Date;
}

export interface CommercialApprovalRow {
  id: string;
  change_request_id: string;
  step_index: number;
  approver_user_id: string;
  step_role_key: string;
  step_scope_keys: string[];
  approver_role_keys: string[];
  attestation_id: string;
  comment: string | null;
  created_at: Date;
}

/** CCP-A9: the outcome of the role-change apply that follows the completing approval. */
export interface RoleChangeApplyOutcome {
  applied: boolean;
  request: CommercialChangeRequestRow;
  /** null when applied; else the refusal reason (the request stays APPROVED). */
  reason: string | null;
  detail: Record<string, unknown>;
}

export interface CreateChangeRequestInput {
  action_type: CommercialActionType;
  kind?: CommercialChangeRequestKind;
  tenant_id?: string | null;
  product_key?: string | null;
  payload: unknown;
  reason: string;
  idempotency_key: string;
}

export interface StepView {
  step_index: number;
  role_key: string;
  scope_keys: string[];
  status: 'APPROVED' | 'NEXT' | 'WAITING';
  approval: CommercialApprovalRow | null;
  /** The caller's verdict for this step (null once the step is approved). */
  caller: { eligible: boolean; refusal: ApprovalRefusal | null } | null;
}

export interface ChangeRequestView {
  request: CommercialChangeRequestRow;
  approvals: CommercialApprovalRow[];
  chain: CommercialRequiredChain;
  /** PENDING_APPROVAL past expires_at, not yet transitioned (it will be on the next act). */
  is_expired: boolean;
  steps: StepView[];
  /** Chain satisfiability now (A9 gate) for an open PENDING request; null otherwise. */
  chain_satisfiable: boolean | null;
  /**
   * CCP-A6-R (TD-B2-3 narrows TD-A6-3: apply is REQUESTER-ONLY in v1) — whether the CALLER may
   * apply this request now: the caller is its requester (a person holding the requester scope),
   * the request is APPROVED or APPLY_FAILED, and its action is applied by the governed apply. A UI
   * hint only: the apply re-checks every condition in its own transaction.
   */
  apply_actionable: boolean;
}

export interface ListChangeRequestsQuery {
  state?: CommercialChangeRequestState;
  requested_by?: string;
  eligible_for_me?: boolean;
  limit?: number;
  cursor?: string;
}

export class CommercialChangeRequestCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommercialChangeRequestCursorError';
  }
}

/** CCP PLAN_CREATE (PC-6) — the per-plan-key lock shared by create and apply (commercial-catalog-apply.service.ts). */
export const PLAN_CREATE_KEY_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('ccp:plan_create:' || $1::text, 0))`;

/** CCP-ACC-1 — how long a withdrawal waits on the apply's locks before refusing APPLY_IN_PROGRESS. */
export const WITHDRAW_LOCK_TIMEOUT_MS = 3_000;

/** CCP-A6-R — the caller-side apply hint (requester-only in v1; TD-B2-3). */
export function applyActionable(actor: CommercialActor, req: Pick<CommercialChangeRequestRow, 'action_type' | 'state' | 'requested_by'>): boolean {
  if (actor.actor_kind !== 'user' || actor.user_id !== req.requested_by) return false;
  if (req.state !== 'APPROVED' && req.state !== 'APPLY_FAILED') return false;
  // CCP-B5-R (TD-B5-1): POLICY_ACTIVATE — its requester authority is a role (finance_admin,
  // TD-A3-5), re-read live by the apply; the hint is requester + state.
  if (req.action_type === 'POLICY_ACTIVATE') return true;
  // Merge train TD-MERGE-26 / -30: the CCP-A7 revoke and the CCP-A8 NORMAL support extension are
  // applied by the same route (requester-only; a bounded EXCEPTION is APPLIED at creation).
  // CCP-B3 (pre-execution C-2; TD-B3) — the CCP-C2 conversion apply (`…/convert`) is requester-only
  // under the same rule, so the hint covers CONVERSION too.
  // CCP-C4 — the billing adjustments (`…/billing-adjustment`) are requester-only under the same rule.
  // CCP-C8-PR (PR-2, PR-4) — PAYMENT_RECORD is applied by the same route (requester-only).
  if (!isA6Applicable(req.action_type) && !isCatalogApplicable(req.action_type) && !isA7Applicable(req.action_type) && req.action_type !== 'SUPPORT_EXTENSION' && req.action_type !== 'CONVERSION' && !isBillingAdjustmentAction(req.action_type) && req.action_type !== 'PAYMENT_RECORD' && req.action_type !== 'BILLING_REGION_CHANGE') return false;
  const scope = COMMERCIAL_ACTIONS[req.action_type as CommercialActionType].requester_scope;
  return scope !== null && actor.scopes.includes(scope);
}
