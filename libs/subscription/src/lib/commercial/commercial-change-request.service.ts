import { createHash } from 'node:crypto';

import { Inject, Injectable, Optional } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import type { BillableProductKey } from '@aramo/commerce-contracts';

import { BILLING_PRODUCTS_KEY, type BillingProductsPayload } from '../billing/sync/billing-product.js';
import { BillingProductsService } from '../billing/sync/billing-products.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { takeBillingLock } from '../billing/governed-subscription.js';
import type { ProviderPaymentPicture } from '../billing/billing-provider.port.js';

import { CommercialAuditRepository } from './commercial-audit.repository.js';
import {
  type ApprovalRefusal,
  CommercialApplyRefusedError,
  type EligibilityActor,
  type EligibilityResult,
  assertChainStillSatisfiableAtApply,
  checkApprovalEligibility,
  checkChainSatisfiable,
} from './commercial-approval-eligibility.js';
import {
  COMMERCIAL_ACTIONS,
  COMMERCIAL_OPEN_STATES,
  COMMERCIAL_ROLE_CHANGE_ACTIONS,
  COMMERCIAL_REQUEST_PRODUCT_KEYS,
  CommercialPayloadError,
  PLAN_TARGET_CHECKSUM_KEY,
  POLICY_TARGET_CHECKSUM_KEY,
  type CommercialActionType,
  type CommercialChangeRequestKind,
  type CommercialChangeRequestState,
  type CommercialRequiredChain,
  isA6Applicable,
  isA7Applicable,
  isApplyExpirable,
  isBillingAdjustmentAction,
  isCatalogApplicable,
  parseRequiredChain,
  payloadChecksum,
  resolveRequiredChain,
  subjectUserOf,
  subscriptionOpenRefusal,
  validatePayload,
} from './commercial-change-request.js';
import { approvalExpiresAt } from './commercial-policy-boundaries.js';
import { canonicalJson } from './commercial-policy.js';
import { CommercialPolicyRepository } from './commercial-policy.repository.js';
import { CommercialOperatorRepository, D9_STATEMENT_VERSION, type LiveOperator } from './commercial-operator.repository.js';
import { POLICY_LOCK_SQL } from './commercial-policy-activation.js';
import { refundPolicyRefBindingError } from './refund-execution-gate.js';
import { RefundRemainderGate, RefundRemainderRefusedError, refundBindingOf } from './refund-remainder.gate.js';
import { type PaymentRecordPayload, type PaymentTermsBlock } from './commercial-payment-terms.js';
import { requirePlatformRoles } from './commercial-org-directory.port.js';
import { PaymentRecordRefusedError, initialReceiptFor, resolvePaymentRecordChain, resolvePaymentRecordInTx } from './commercial-payment-record.js';
import { PLAN_CREATE_OPEN, PLAN_KEY_TAKEN } from './commercial-plan-create.js';
import {
  COMMERCIAL_PLATFORM_ROLE_SYNC,
  commercialRoleSyncBackoffMs,
  type CommercialPlatformRoleSync,
  type CommercialRoleSyncState,
} from './commercial-platform-role-sync.port.js';
import { PLATFORM_OWNER_ROLE_KEY, RoleChangeApplyError, effectivePlatformOwners, isPlatformLastOwnerViolation, readPlatformSubject } from './commercial-role-change.js';

// CCP-A3 (PBD §5.1 row A3) — the change-request and approval service. Every write runs in
// ONE subscription transaction that locks the request row (`SELECT … FOR UPDATE`), reads
// the actor's roles, scopes and D9 attestation LIVE (NC-4), decides with the pure engine
// (commercial-approval-eligibility.ts) and appends a CommercialAuditEvent for every
// request and approval act — including refused approval attempts, whose audit row is the
// only thing such a transaction writes.
//
// A3 applies nothing (A6). No domain data mutates. `assertApplyEligible` is the NC-5
// apply-time re-check A6 calls inside its own transaction; it is read-only.
//
// CCP-A9 (PBD §5.1 row A9; TD-A3-5; Q2): governance requests (POLICY_ACTIVATE by a
// finance_admin; ROLE_GRANT / ROLE_REVOKE by a platform_owner, approved by a DIFFERENT
// platform_owner) can now be created; the requester's role and D9 attestation are read live
// in the create transaction. A governed role change is APPLIED by `applyRoleChange` in its
// own transaction right after the approval that completes the chain commits — the narrow A9
// apply path (TD-A9-1): the NC-5 apply-time re-check, the organization's precheck, then
// APPROVED → APPLYING → APPLIED with the role sync PENDING; the platform role itself is changed
// by org-service after the commit (COMMERCE-OWNER-1 D-3 + RQ-1, S4d: `syncRoleChange`, retried by
// the commerce worker). A refused apply rolls back, leaves the request APPROVED with its
// signatures untouched and records one COMMERCIAL_CHANGE_REQUEST_APPLY_REFUSED event.
//
// CCP-B5-R (TD-B5-1, Architect APPROVED 2026-10-25): an approved POLICY_ACTIVATE is no longer
// applied by the approval. Its REQUESTER applies it through the governed apply command
// (CommercialApplyService.apply → CommercialPolicyApplyService): APPROVED → APPLYING → APPLIED in
// the transaction that activates the version, APPLY_FAILED (retryable) in a separate one. The
// B5 `effect_applied_at` read field is dropped: `applied_at` is the record.
//
// Charter Amendment A1 AD-4 (CCP-B5-R): every applyable action type expires lazily
// (isApplyExpirable) — at apply, at slot contention and on reads.

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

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

const SUBJECT = (id: string): string => `commercial_change_request:${id}`;
/** CCP PLAN_CREATE (PC-6) — the per-plan-key lock shared by create and apply (commercial-catalog-apply.service.ts). */
export const PLAN_CREATE_KEY_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('ccp:plan_create:' || $1::text, 0))`;
const ELIGIBLE_FOR_ME_SCAN = 500;
/** CCP-ACC-1 — how long a withdrawal waits on the apply's locks before refusing APPLY_IN_PROGRESS. */
export const WITHDRAW_LOCK_TIMEOUT_MS = 3_000;

function isLockTimeout(e: unknown): boolean {
  const err = e as { code?: string; meta?: { code?: string }; message?: string };
  const blob = `${err?.code ?? ''} ${err?.meta?.code ?? ''} ${String(err?.message ?? '')}`;
  return blob.includes('55P03') || /lock timeout|canceling statement due to lock timeout/i.test(blob);
}

/** CCP-A9: the typed reason of a refused role-change apply. */
/** The role-sync call of a governed ROLE_GRANT / ROLE_REVOKE: one role added or removed, keyed by the request. */
function roleSyncInput(req: CommercialChangeRequestRow, ctx: CommercialCallContext, actor_user_id: string | null, dry_run: boolean) {
  const p = req.payload as { subject_user_id: string; role_key: string };
  const grant = req.action_type === 'ROLE_GRANT';
  return {
    platform_tenant_id: ctx.platform_tenant_id,
    user_id: p.subject_user_id,
    add: grant ? [p.role_key] : [],
    remove: grant ? [] : [p.role_key],
    change_request_id: req.id,
    actor_user_id,
    request_id: ctx.correlation_id.slice(0, 128),
    dry_run,
  };
}

function boundedError(e: unknown): string {
  return String((e as Error)?.message ?? e).slice(0, 500);
}

function classifyApplyRefusal(e: unknown): { reason: string; detail: Record<string, unknown> } {
  if (e instanceof CommercialApplyRefusedError) return { reason: e.reason, detail: e.detail };
  if (e instanceof RoleChangeApplyError) return { reason: e.reason, detail: e.detail };
  if (e instanceof CommercialChangeRequestError) return { reason: e.code, detail: e.details };
  if (isPlatformLastOwnerViolation(e)) return { reason: 'PLATFORM_LAST_OWNER', detail: {} };
  if (isUniqueViolation(e, 'human')) return { reason: 'ATTESTATION_CONFLICT', detail: { reason: 'human_ref_in_use' } };
  return { reason: 'APPLY_ERROR', detail: { message: String((e as Error)?.message ?? e).slice(0, 500) } };
}

function isUniqueViolation(e: unknown, target: string): boolean {
  const err = e as { code?: string; meta?: { target?: unknown; constraint?: unknown }; message?: string };
  if (err?.code !== 'P2002') return false;
  const blob = JSON.stringify(err.meta ?? {}) + String(err.message ?? '');
  return blob.includes(target);
}

@Injectable()
export class CommercialChangeRequestService {
  private readonly now: CommercialClock;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: CommercialAuditRepository,
    private readonly policies: CommercialPolicyRepository,
    private readonly operators: CommercialOperatorRepository,
    @Optional() @Inject(COMMERCIAL_CLOCK) clock?: CommercialClock,
    // CCP-C4-P (Amendment A1 RF-4/RF-5) — the refundable-remainder gate for REFUND creation. Unbound:
    // a REFUND cannot be created (REFUND_REMAINDER_UNVERIFIABLE, fail closed).
    @Optional() @Inject(RefundRemainderGate) private readonly refundGate?: RefundRemainderGate,
    // CCP Billing Products Directive v1.0 (LOCKED) — the publish-time billing-product rules (BP-2 / BP-3 /
    // BP-5 / BP-7 / BP-11). Unbound: a request carrying billing_products is refused (fail closed).
    @Optional() @Inject(BillingProductsService) private readonly billingProducts?: BillingProductsService,
    // COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + RQ-1 (S4d) — the identity side of the governed role change:
    // org-service's roles/replace (governed platform mode). commerce-service binds the signed client; unbound =
    // the apply is refused (fail closed).
    @Optional() @Inject(COMMERCIAL_PLATFORM_ROLE_SYNC) private readonly roleSync?: CommercialPlatformRoleSync,
  ) {
    this.now = clock ?? (() => new Date());
  }

  // ---- create ---------------------------------------------------------------------------

  /** DRAFT creation. Idempotent on `idempotency_key` (same requester + same request). */
  async create(
    actor: CommercialActor,
    input: CreateChangeRequestInput,
    ctx: CommercialCallContext,
    /** CCP-R3 — set only by SupportExtensionService after its eligibility decision. */
    opts: { support_extension_decided?: boolean } = {},
  ): Promise<{ request: CommercialChangeRequestRow; replayed: boolean }> {
    if (actor.actor_kind !== 'user') throw new CommercialChangeRequestError('NOT_HUMAN', 'only a user principal can request a commercial change');
    const def = COMMERCIAL_ACTIONS[input.action_type];
    const kind = input.kind ?? 'NORMAL';
    if (kind !== 'NORMAL') {
      // EXCEPTION is created by the CCP-A8 bounded path, MIGRATION by the CCP-A11 backfill.
      throw new CommercialChangeRequestError('KIND_NOT_SUPPORTED', `kind ${kind} is not created through this path`, { kind });
    }
    if (def.requester_scope === null && def.requester_role === null) {
      throw new CommercialChangeRequestError('REQUESTER_AUTHORITY_UNDEFINED', `no requester authority is defined for ${input.action_type} yet`, { action_type: input.action_type });
    }
    if (def.requester_scope !== null && !actor.scopes.includes(def.requester_scope)) {
      throw new CommercialChangeRequestError('REQUESTER_SCOPE_MISSING', `requesting ${input.action_type} requires ${def.requester_scope}`, { missing_scopes: [def.requester_scope] });
    }
    const tenant_id = input.tenant_id ?? null;
    const product_key = input.product_key ?? null;
    if (def.tenant_scoped) {
      if (tenant_id === null || product_key === null) throw new CommercialChangeRequestError('INVALID_INPUT', `${input.action_type} requires tenant_id and product_key`, { reason: 'tenant_product_required' });
      if (!(COMMERCIAL_REQUEST_PRODUCT_KEYS as readonly string[]).includes(product_key)) {
        throw new CommercialChangeRequestError('INVALID_INPUT', `unknown product_key ${product_key}`, { reason: 'unknown_product_key' });
      }
      if (tenant_id === ctx.platform_tenant_id) throw new CommercialChangeRequestError('INVALID_INPUT', 'the platform tenant is not a commercial tenant', { reason: 'platform_tenant' });
    } else if (tenant_id !== null || product_key !== null) {
      throw new CommercialChangeRequestError('INVALID_INPUT', `${input.action_type} carries no tenant_id or product_key`, { reason: 'tenant_product_not_allowed' });
    }
    const validated = (() => {
      try {
        return validatePayload(input.action_type, input.payload);
      } catch (e) {
        const reason = e instanceof CommercialPayloadError ? e.reason : 'invalid_payload';
        const errors = ((e as { errors?: unknown }).errors ?? []) as string[];
        // CCP-C4-P — the stable codes of a refused REFUND payload (the error-line prefixes).
        const codes = [...new Set(errors.map((x) => /^([A-Z][A-Z_]+):/.exec(String(x))?.[1]).filter((x): x is string => x !== undefined))];
        throw new CommercialChangeRequestError('INVALID_INPUT', (e as Error).message, { reason, errors, ...(codes.length > 0 ? { codes } : {}) });
      }
    })();
    // CCP-R3 (TD-A8-3 refined): a SUPPORT_EXTENSION EXTEND is created only by the CCP-A8 service,
    // after its eligibility check (an ineligible request is refused, never escalated). A direct
    // create would escalate it to Finance without that check, so it is refused.
    if (input.action_type === 'SUPPORT_EXTENSION' && validated['operation'] === 'EXTEND' && opts.support_extension_decided !== true) {
      throw new CommercialChangeRequestError('INVALID_INPUT', 'a support extension is requested through POST /platform/commercial/support-extensions', { reason: 'support_extension_dedicated_route' });
    }
    // CCP-B5 (pre-execution C-3): every POLICY_ACTIVATE carries the NC-5 snapshot of its
    // target's content; filled from the target row when the client omits it (re-verified
    // inside the create transaction, validateGovernanceTarget).
    // Amendment A3 D1: every new PLAN_VERSION_PUBLISH carries the snapshot of the version's content
    // checksum (the fingerprint Finance and the Owner approve, unit prices included); the catalog
    // apply refuses a version whose content changed after it (VERSION_CONTENT_CHANGED).
    const payload =
      input.action_type === 'POLICY_ACTIVATE'
        ? await this.withPolicyTargetSnapshot(validated)
        : input.action_type === 'PLAN_VERSION_PUBLISH'
          ? await this.withPlanVersionTargetSnapshot(validated)
          : validated;
    if (input.action_type === 'PLAN_VERSION_PUBLISH') await this.assertBillingProducts(payload);
    const checksum = payloadChecksum(payload);
    const fingerprint = { action_type: input.action_type, kind, tenant_id, product_key, payload_checksum: checksum, reason: input.reason, requested_by: actor.user_id };

    const replay = await this.replayOf(input.idempotency_key, fingerprint);
    if (replay !== null) return { request: replay, replayed: true };
    const policy = await this.policies.getActivePolicy();
    // CCP-DG (Charter Amendment A2 RX-8) — a REFUND created under a policy that declares the refund
    // keys must name exactly that policy's refund_policy_ref (the version it snapshots). Refused before
    // any provider read. Under a policy without the keys the payload ref is a proposal only.
    if (input.action_type === 'REFUND') {
      const unbound = refundPolicyRefBindingError(policy.content, (payload as Record<string, unknown>)['refund_policy_ref']);
      if (unbound !== null) {
        throw new CommercialChangeRequestError('INVALID_INPUT', 'refund_policy_ref must equal the refund policy reference of the active commercial policy', {
          reason: 'refund_policy_ref_mismatch',
          codes: ['REFUND_POLICY_REF_MISMATCH'],
          policy_version_id: policy.version_id,
          ...unbound,
        });
      }
    }
    // CCP-C4-P — a REFUND reads the provider's payment picture BEFORE the create transaction (never a
    // provider call inside it); the remainder is decided inside it, under the billing lock.
    const refundPicture =
      input.action_type === 'REFUND' ? await this.readRefundPicture(String((payload as Record<string, unknown>)['provider_invoice_ref'])) : null;
    let chain = resolveRequiredChain(input.action_type, payload, policy.content);
    const now = this.now();
    const id = uuidv7();
    try {
      const request = await this.tx(async (tx) => {
        if (def.tenant_scoped) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ccp:change_request:${tenant_id}:${product_key}`}, 0))`;
          // D-7(b) — the tenant's existence is org-service's (COMMERCIAL_ORG_DIRECTORY).
          if (!(await this.operators.orgDirectory().tenants([tenant_id as string])).has(tenant_id as string)) throw new CommercialChangeRequestError('TENANT_NOT_FOUND', 'tenant not found', { tenant_id });
          await this.expireOpenFor(tx, tenant_id as string, product_key as string, now, ctx);
          const open = await tx.commercialChangeRequest.findFirst({
            where: { tenant_id, product_key, state: { in: [...COMMERCIAL_OPEN_STATES] } },
            select: { id: true, state: true },
          });
          if (open !== null) {
            throw new CommercialChangeRequestError('OPEN_REQUEST_EXISTS', 'an open change request already exists for this tenant and product', { open_request_id: open.id, open_state: open.state });
          }
          // CCP-PERSONAL-ARRANGED-1 (P-4) — fail early, at creation, under the tenant lock.
          if (input.action_type === 'SUBSCRIPTION_OPEN') await this.assertSubscriptionOpenAdmissible(tx, tenant_id as string, product_key as string, payload);
        }
        if (refundPicture !== null) {
          // CCP-C4-P (RF-3…RF-5) — under the tenant's billing lock: binding + remainder (outstanding
          // reservations on the same payment counted once).
          await takeBillingLock(tx, tenant_id as string);
          try {
            await (this.refundGate as RefundRemainderGate).assertInTx(tx, refundPicture, refundBindingOf(tenant_id as string, product_key as BillableProductKey, payload as Record<string, unknown>));
          } catch (e) {
            if (e instanceof RefundRemainderRefusedError) throw new CommercialChangeRequestError('REFUND_NOT_REFUNDABLE', `refund refused: ${e.refusal}`, { refusal: e.refusal, ...e.detail });
            throw e;
          }
        }
        const requester = await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id, def.requester_role !== null);
        // CCP-A9-FIX (TD-A9-7; A0-C4, PBD §12, A1-3): the requester of EVERY commercial action is
        // one of the distinct independent humans of the chain, so it holds an active D9
        // attestation — not only the governance actions (CCP-A9 TD-A3-5).
        if (!requester.attested) throw new CommercialChangeRequestError('NOT_HUMAN', 'the requester holds no active one-account-per-human attestation', { reason: 'not_human' });
        if (def.requester_role !== null) {
          // CCP-A9 (TD-A3-5): live role (A1-3: the requester is one of the distinct independent
          // humans of the chain; the D9 attestation is checked above for every action).
          if (!requester.role_keys.includes(def.requester_role)) {
            throw new CommercialChangeRequestError('REQUESTER_ROLE_MISSING', `requesting ${input.action_type} requires the ${def.requester_role} role`, { required_role: def.requester_role });
          }
          await this.validateGovernanceTarget(tx, input.action_type, payload, ctx);
        }
        // CCP PLAN_CREATE (PC-6) — under a per-key lock: refused if the plan key exists or another open
        // PLAN_CREATE names it. The apply re-checks under the same lock; Plan_key_key is the backstop.
        if (input.action_type === 'PLAN_CREATE') await this.assertPlanKeyFree(tx, String((payload as Record<string, unknown>)['plan_key']));
        // CCP-C8-PR — PAYMENT_RECORD: the PR-3 chain resolved ONCE here (live roles + roster) and the
        // PR-5…PR-9 / §4.2 checks under the billing lock. A SUBSCRIPTION_OPEN recording a PREPAID contract
        // needs its applied INITIAL receipt first (K-1; re-checked and linked at apply, PR-7).
        const refusal = await this.paymentChecks(tx, input.action_type, tenant_id, product_key, payload);
        if (refusal !== null) {
          await this.audit.append(
            {
              actor: { id: actor.user_id, type: 'user', role_keys: requester.role_keys },
              event_type: 'COMMERCIAL_PAYMENT_REFUSED',
              tenant_id,
              subject: `payment_record:${tenant_id}:${product_key}`,
              policy_version_id: policy.version_id,
              payload: {
                action_type: input.action_type,
                refusal: refusal.code,
                detail: refusal.detail,
                // PR-8: an unsupported amount fails closed with a typed decision request.
                ...(refusal.code === 'PAYMENT_AMOUNT_UNSUPPORTED' ? { decision_request: { type: 'PAYMENT_AMOUNT_UNSUPPORTED', reason: refusal.detail['reason'] ?? null, rule: 'PR-8 exact single-receipt settlement only' } } : {}),
              },
              correlation_id: ctx.correlation_id,
            },
            tx,
          );
          return { refused: refusal } as const;
        }
        if (input.action_type === 'PAYMENT_RECORD') {
          const roster = await this.operators.readRoster(tx, ctx.platform_tenant_id, { lock: true });
          const resolved = resolvePaymentRecordChain(payload, { user_id: actor.user_id, role_keys: requester.role_keys }, roster, now);
          if (resolved === null) {
            throw new CommercialChangeRequestError('REQUESTER_AUTHORITY_UNDEFINED', 'PAYMENT_RECORD is requested by a commercial_ops or finance_admin (PR-2)', { action_type: input.action_type, reason: 'payment_requester_role' });
          }
          chain = resolved;
        }
        const row = await tx.commercialChangeRequest.create({
          data: {
            id,
            action_type: input.action_type,
            kind,
            state: 'DRAFT',
            tenant_id,
            product_key,
            payload: payload as object,
            payload_checksum: checksum,
            required_chain: chain as unknown as object,
            policy_version_id: policy.version_id,
            policy_checksum: policy.checksum,
            requested_by: actor.user_id,
            reason: input.reason,
            idempotency_key: input.idempotency_key,
            created_at: now,
            updated_at: now,
          },
        });
        await this.audit.append(
          {
            actor: { id: actor.user_id, type: 'user', role_keys: requester.role_keys },
            event_type: 'COMMERCIAL_CHANGE_REQUEST_CREATED',
            tenant_id,
            subject: SUBJECT(id),
            change_request_id: id,
            policy_version_id: policy.version_id,
            payload: {
              action_type: input.action_type,
              kind,
              product_key,
              payload_checksum: checksum,
              policy_checksum: policy.checksum,
              chain_rule: chain.rule,
              chain_basis: chain.basis,
              steps: chain.steps.map((s) => s.role_key),
            },
            correlation_id: ctx.correlation_id,
          },
          tx,
        );
        return row as CommercialChangeRequestRow;
      });
      if ('refused' in request) {
        const r = request.refused;
        throw new CommercialChangeRequestError('PAYMENT_REFUSED', `payment refused: ${r.code}`, { refusal: r.code, ...r.detail });
      }
      return { request, replayed: false };
    } catch (e) {
      if (isUniqueViolation(e, 'idempotency_key')) {
        const again = await this.replayOf(input.idempotency_key, fingerprint);
        if (again !== null) return { request: again, replayed: true };
      }
      if (isUniqueViolation(e, 'one_open_per_tenant_product') || isUniqueViolation(e, 'tenant_id')) {
        throw new CommercialChangeRequestError('OPEN_REQUEST_EXISTS', 'an open change request already exists for this tenant and product', {});
      }
      throw e;
    }
  }

  /**
   * CCP-C8-PR — the create-time payment checks, inside the create transaction (Q14 slot held), under
   * the tenant's billing lock. Returns the refusal (audited by the caller, nothing created) or null.
   */
  private async paymentChecks(
    tx: Tx,
    action_type: CommercialActionType,
    tenant_id: string | null,
    product_key: string | null,
    payload: Record<string, unknown>,
  ): Promise<PaymentRecordRefusedError | null> {
    const contract = payload['contract'] as { contract_ref?: string; payment_terms?: PaymentTermsBlock } | undefined;
    const prepaidOpen = action_type === 'SUBSCRIPTION_OPEN' && contract?.payment_terms?.billing_mode === 'PREPAID';
    if (action_type !== 'PAYMENT_RECORD' && !prepaidOpen) return null;
    await takeBillingLock(tx, tenant_id as string);
    try {
      if (action_type === 'PAYMENT_RECORD') await resolvePaymentRecordInTx(tx, tenant_id as string, product_key as string, payload as unknown as PaymentRecordPayload);
      else await initialReceiptFor(tx, tenant_id as string, product_key as string, contract?.contract_ref as string, contract?.payment_terms as PaymentTermsBlock, false);
      return null;
    } catch (e) {
      if (e instanceof PaymentRecordRefusedError) return e;
      throw e;
    }
  }

  /**
   * CCP-PERSONAL-ARRANGED-1 (P-4) — a SUBSCRIPTION_OPEN that the apply would refuse for the tenant's kind,
   * or a FREE replacement that is not for a PERSONAL tenant or names no arrangement, is refused at creation
   * (details.reason, subscriptionOpenRefusal). Read-only; the apply re-checks every condition (NC-5).
   */
  private async assertSubscriptionOpenAdmissible(tx: Tx, tenant_id: string, product_key: string, payload: Record<string, unknown>): Promise<void> {
    // D-7(b) — the tenant's kind is org-service's (COMMERCIAL_ORG_DIRECTORY).
    const tenant_kind = (await this.operators.orgDirectory().tenants([tenant_id])).get(tenant_id)?.kind ?? null;
    const plan = await tx.plan.findUnique({ where: { key: String(payload['plan_key']) }, select: { tenant_kind: true, product_key: true } });
    const replaces = payload['replaces_subscription_id'];
    const replaced =
      typeof replaces === 'string'
        ? await tx.tenantSubscription.findFirst({ where: { id: replaces, tenant_id, product_key }, select: { source: true } })
        : null;
    const reason = subscriptionOpenRefusal({
      tenant_kind,
      plan_tenant_kind: plan === null || plan.product_key !== product_key ? undefined : plan.tenant_kind,
      replaced_source: replaced?.source ?? null,
      arrangement: payload['arrangement'],
    });
    if (reason === null) return;
    const messages: Record<typeof reason, string> = {
      plan_tenant_kind_mismatch: 'the plan is for a different kind of organization',
      free_replacement_not_personal: 'a Free subscription is replaced only for a Personal account',
      arrangement_required: 'replacing a Free subscription requires an arrangement (COMP or AGREED)',
      comp_not_personal: 'a no-charge (COMP) arrangement is for a Personal account only',
    };
    throw new CommercialChangeRequestError('INVALID_INPUT', messages[reason], {
      reason,
      tenant_kind,
      plan_tenant_kind: plan?.tenant_kind ?? null,
      replaced_source: replaced?.source ?? null,
    });
  }

  /** CCP PLAN_CREATE (PC-6) — the create-time duplicate-key refusal, inside the create transaction. */
  private async assertPlanKeyFree(tx: Tx, plan_key: string): Promise<void> {
    await tx.$executeRawUnsafe(PLAN_CREATE_KEY_LOCK_SQL, plan_key);
    const plan = await tx.plan.findUnique({ where: { key: plan_key }, select: { id: true } });
    if (plan !== null) throw new CommercialChangeRequestError('PLAN_KEY_TAKEN', `a plan with key ${plan_key} already exists`, { reason: PLAN_KEY_TAKEN, plan_key, plan_id: plan.id });
    // Open = COMMERCIAL_OPEN_STATES, except a PENDING_APPROVAL past its expiry (lazily expired: it can
    // never be approved, so it holds no key).
    const now = this.now();
    const open = (
      await tx.commercialChangeRequest.findMany({
        where: { action_type: 'PLAN_CREATE', state: { in: [...COMMERCIAL_OPEN_STATES] }, payload: { path: ['plan_key'], equals: plan_key } },
        select: { id: true, state: true, expires_at: true },
      })
    ).find((r) => !(r.state === 'PENDING_APPROVAL' && r.expires_at !== null && r.expires_at.getTime() <= now.getTime()));
    if (open !== undefined) {
      throw new CommercialChangeRequestError('PLAN_KEY_TAKEN', `an open plan creation request already names key ${plan_key}`, { reason: PLAN_CREATE_OPEN, plan_key, open_request_id: open.id, open_state: open.state });
    }
  }

  private async readRefundPicture(invoice_ref: string): Promise<ProviderPaymentPicture> {
    if (this.refundGate === undefined) throw new CommercialChangeRequestError('REFUND_NOT_REFUNDABLE', 'refund refused: REFUND_REMAINDER_UNVERIFIABLE', { refusal: 'REFUND_REMAINDER_UNVERIFIABLE', basis: 'gate_not_bound' });
    try {
      return await this.refundGate.readPicture(invoice_ref);
    } catch (e) {
      if (e instanceof RefundRemainderRefusedError) throw new CommercialChangeRequestError('REFUND_NOT_REFUNDABLE', `refund refused: ${e.refusal}`, { refusal: e.refusal, ...e.detail });
      throw e;
    }
  }

  private async replayOf(key: string, fp: Record<string, unknown>): Promise<CommercialChangeRequestRow | null> {
    const existing = (await this.prisma.commercialChangeRequest.findUnique({ where: { idempotency_key: key } })) as CommercialChangeRequestRow | null;
    if (existing === null) return null;
    const same =
      existing.action_type === fp['action_type'] &&
      existing.kind === fp['kind'] &&
      existing.tenant_id === fp['tenant_id'] &&
      existing.product_key === fp['product_key'] &&
      existing.payload_checksum === fp['payload_checksum'] &&
      existing.reason === fp['reason'] &&
      existing.requested_by === fp['requested_by'];
    if (!same) throw new CommercialChangeRequestError('IDEMPOTENCY_KEY_CONFLICT', 'the idempotency key was used for a different request', { change_request_id: existing.id });
    return existing;
  }

  // ---- submit / withdraw ----------------------------------------------------------------

  async submit(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<CommercialChangeRequestRow> {
    return this.tx(async (tx) => {
      const req = await this.lock(tx, id);
      this.requireRequester(actor, req);
      if (req.state !== 'DRAFT') throw new CommercialChangeRequestError('STATE_INVALID', `cannot submit a ${req.state} request`, { state: req.state });
      // The request's OWN policy version (NC-5), never the currently ACTIVE one.
      const policy = await this.policies.getVersionPolicy(req.policy_version_id, tx);
      if (policy.checksum !== req.policy_checksum) throw new CommercialChangeRequestError('INTEGRITY', 'policy snapshot checksum mismatch', { reason: 'policy_checksum' });
      const now = this.now();
      const expires_at = approvalExpiresAt(policy.content, now);
      const row = (await tx.commercialChangeRequest.update({
        where: { id },
        data: { state: 'PENDING_APPROVAL', submitted_at: now, expires_at, updated_at: now },
      })) as CommercialChangeRequestRow;
      await this.appendEvent(tx, actor, req, 'COMMERCIAL_CHANGE_REQUEST_SUBMITTED', { expires_at: expires_at.toISOString(), approval_expiry_hours: policy.content.approval_expiry_hours }, ctx);
      return row;
    });
  }

  async withdraw(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<CommercialChangeRequestRow> {
    // CCP-ACC-1 — an APPLY_FAILED (or already withdrawn-from-failed) POLICY_ACTIVATE takes the
    // reconciling path; every other request keeps the A3 rule (DRAFT / PENDING_APPROVAL only).
    const head = (await this.prisma.commercialChangeRequest.findUnique({ where: { id }, select: { action_type: true, state: true } })) as { action_type: string; state: string } | null;
    if (head !== null && head.action_type === 'POLICY_ACTIVATE' && (head.state === 'APPLY_FAILED' || head.state === 'APPLYING' || head.state === 'APPLIED' || head.state === 'WITHDRAWN' || head.state === 'APPROVED')) {
      const r = await this.withdrawFailedActivation(actor, id, ctx);
      if (r !== null) return r;
    }
    const out = await this.tx(async (tx) => {
      const req = await this.lock(tx, id);
      this.requireRequester(actor, req);
      const now = this.now();
      if (await this.expireIfDue(tx, req, now, ctx)) return { expired: true as const, row: null };
      if (req.state !== 'DRAFT' && req.state !== 'PENDING_APPROVAL') {
        throw new CommercialChangeRequestError('STATE_INVALID', `cannot withdraw a ${req.state} request`, { state: req.state });
      }
      const row = (await tx.commercialChangeRequest.update({ where: { id }, data: { state: 'WITHDRAWN', withdrawn_at: now, updated_at: now } })) as CommercialChangeRequestRow;
      await this.appendEvent(tx, actor, req, 'COMMERCIAL_CHANGE_REQUEST_WITHDRAWN', { from_state: req.state }, ctx);
      return { expired: false as const, row };
    });
    if (out.expired) throw new CommercialChangeRequestError('STATE_INVALID', 'the request has expired', { state: 'EXPIRED' });
    return out.row as CommercialChangeRequestRow;
  }

  // ---- CCP-ACC-1: withdrawal of a failed policy activation ---------------------------------

  /**
   * TD-ACC-1 Option B (Architect final ruling 2026-10-25). The ORIGINAL requester — a person who
   * still holds finance_admin with a live D9 attestation — may withdraw an APPLY_FAILED
   * POLICY_ACTIVATE once reconciliation, under the SAME locks the apply takes (the policy advisory
   * lock, then the request row; lock_timeout bounded), proves that nothing can still commit:
   *   - a lock still held by an executing apply → APPLY_IN_PROGRESS (refused, nothing written);
   *   - the request is APPLYING (never committed by the deferred trigger; defensive) → APPLY_IN_PROGRESS;
   *   - the activation committed (APPLIED, or APPLY_FAILED with this request's activation evidence on
   *     the ACTIVE target) → reconciled to APPLIED, never withdrawn → ALREADY_APPLIED;
   *   - activation evidence without an ACTIVE target, or no failure record for the last attempt →
   *     APPLY_UNRESOLVED (fail closed);
   *   - otherwise APPLY_FAILED → WITHDRAWN (terminal) with withdrawn_at and ONE
   *     COMMERCIAL_CHANGE_REQUEST_WITHDRAWN event; the policy slot is released by that commit.
   * The apply deadline is evaluated first, unchanged (AD-2: a v1 snapshot has none; withdrawal never
   * extends it). A repeated withdrawal of a withdrawn-from-failed request is a replay (no event).
   * Signatures, payload, checksum and the failure events are never touched.
   * Returns null when the request is not on this path (an APPROVED request: the A3 rule refuses it).
   */
  private async withdrawFailedActivation(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<CommercialChangeRequestRow | null> {
    if (actor.actor_kind !== 'user') throw new CommercialChangeRequestError('NOT_HUMAN', 'only a person can withdraw a commercial change request');
    let after: { kind: 'expired' | 'reconciled'; row: CommercialChangeRequestRow } | null = null;
    let row: CommercialChangeRequestRow | null;
    try {
      row = await this.tx(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${WITHDRAW_LOCK_TIMEOUT_MS}ms'`);
        await tx.$executeRawUnsafe(POLICY_LOCK_SQL);
        const req = await this.lock(tx, id);
        if (req.action_type !== 'POLICY_ACTIVATE') return null;
        this.requireRequester(actor, req);
        if (req.state === 'APPROVED') return null;
        if (req.state === 'WITHDRAWN') {
          const prior = await tx.commercialAuditEvent.findFirst({ where: { change_request_id: id, event_type: 'COMMERCIAL_CHANGE_REQUEST_WITHDRAWN' }, select: { payload: true } });
          if ((prior?.payload as { from_state?: unknown } | undefined)?.from_state === 'APPLY_FAILED') return req; // replay
          return null;
        }
        // The requester's CURRENT authority (TD-A6-3): finance_admin + D9, read live in this transaction.
        const live = await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id, true);
        if (!live.attested || !live.role_keys.includes('finance_admin')) {
          throw new CommercialChangeRequestError('REQUESTER_NO_LONGER_AUTHORIZED', 'the requester no longer holds the authority to withdraw this activation request', { required_role: 'finance_admin', attested: live.attested, live_role_keys: live.role_keys });
        }
        if (req.state === 'APPLIED') throw new CommercialChangeRequestError('ALREADY_APPLIED', 'the activation committed; the request is APPLIED and cannot be withdrawn', { state: 'APPLIED' });
        if (req.state === 'APPLYING') throw new CommercialChangeRequestError('APPLY_IN_PROGRESS', 'an apply of this request is in progress', { state: 'APPLYING' });
        // Charter Amendment A1 (AD-2, AD-4) — the deadline is evaluated, never extended.
        if (await this.expireApplyIfDue(tx, req, this.now(), ctx)) {
          after = { kind: 'expired', row: (await tx.commercialChangeRequest.findUniqueOrThrow({ where: { id } })) as CommercialChangeRequestRow };
          return after.row;
        }
        const target = String((req.payload as Record<string, unknown>)['policy_version_id'] ?? '');
        const evidence = await tx.$queryRawUnsafe<Array<{ n: number }>>(
          `SELECT count(*)::int AS n FROM subscription."CommercialPolicyAuditEvent" WHERE event_type = 'COMMERCIAL_POLICY_VERSION_ACTIVATED' AND subject_id = $1 AND event_payload->>'change_request_id' = $2`,
          target,
          id,
        );
        const committed = (evidence[0]?.n ?? 0) > 0;
        if (committed) {
          const status = (await tx.$queryRawUnsafe<Array<{ status: string }>>(`SELECT status FROM subscription."CommercialPolicyVersion" WHERE id = $1::uuid`, target))[0]?.status;
          if (status !== 'ACTIVE') throw new CommercialChangeRequestError('APPLY_UNRESOLVED', 'this request activated its target, which is no longer ACTIVE; it is not withdrawn', { policy_version_id: target, status: status ?? null });
          // Committed, response failed: reconcile to APPLIED (never withdrawn).
          const now = this.now();
          await tx.commercialChangeRequest.update({ where: { id }, data: { state: 'APPLYING', apply_attempts: req.apply_attempts + 1, updated_at: now } });
          const done = (await tx.commercialChangeRequest.update({ where: { id }, data: { state: 'APPLIED', applied_at: now, updated_at: now } })) as CommercialChangeRequestRow;
          await this.appendEvent(tx, actor, req, 'COMMERCIAL_CHANGE_REQUEST_APPLIED', { outcome: 'APPLIED', reconciled: true, reason: 'activation_committed', policy_version_id: target }, ctx, live.role_keys);
          after = { kind: 'reconciled', row: done };
          return done;
        }
        // The last attempt must be resolved by its failure record (one APPLY_FAILED event for it).
        const failures = await tx.$queryRawUnsafe<Array<{ n: number }>>(
          `SELECT count(*)::int AS n FROM subscription."CommercialAuditEvent" WHERE change_request_id = $1::uuid AND event_type = 'COMMERCIAL_CHANGE_REQUEST_APPLY_FAILED' AND (payload->>'attempt')::int = $2`,
          id,
          req.apply_attempts,
        );
        if ((failures[0]?.n ?? 0) !== 1) throw new CommercialChangeRequestError('APPLY_UNRESOLVED', 'the last apply attempt has no failure record; the request is not withdrawn', { apply_attempts: req.apply_attempts });
        const now = this.now();
        const done = (await tx.commercialChangeRequest.update({ where: { id }, data: { state: 'WITHDRAWN', withdrawn_at: now, updated_at: now } })) as CommercialChangeRequestRow;
        await this.appendEvent(tx, actor, req, 'COMMERCIAL_CHANGE_REQUEST_WITHDRAWN', { from_state: 'APPLY_FAILED', apply_attempts: req.apply_attempts, policy_version_id: target }, ctx, live.role_keys);
        return done;
      });
    } catch (e) {
      if (isLockTimeout(e)) throw new CommercialChangeRequestError('APPLY_IN_PROGRESS', 'an apply or another change of this activation is in progress; try again', { reason: 'lock_held' });
      throw e;
    }
    const a = after as { kind: 'expired' | 'reconciled'; row: CommercialChangeRequestRow } | null;
    if (a?.kind === 'expired') throw new CommercialChangeRequestError('APPLY_EXPIRED', 'the apply authority of this request has expired; it is APPLY_EXPIRED', { state: 'APPLY_EXPIRED', expired_by_this_attempt: true });
    if (a?.kind === 'reconciled') throw new CommercialChangeRequestError('ALREADY_APPLIED', 'the activation had committed; the request was reconciled to APPLIED and is not withdrawn', { state: 'APPLIED', reconciled: true });
    return row;
  }

  // ---- approve / reject -----------------------------------------------------------------

  /**
   * Approves `step_index`. Order inside the transaction: lock the request; integrity
   * (payload checksum); expiry (an expired request transitions to EXPIRED); the A9 chain
   * gate for a PENDING request (409 CCP_NOT_BOOTSTRAPPED); the seven refusals with live
   * eligibility; then the append-only approval row, and APPROVED when the last step fills.
   */
  async approve(
    actor: CommercialActor,
    id: string,
    input: { step_index: number; comment?: string | null },
    ctx: CommercialCallContext,
  ): Promise<{ request: CommercialChangeRequestRow; approval: CommercialApprovalRow; apply: RoleChangeApplyOutcome | null }> {
    const out = await this.tx(async (tx) => {
      const req = await this.lock(tx, id);
      this.verifyIntegrity(req);
      const now = this.now();
      const live = await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id, true);
      if (await this.expireIfDue(tx, req, now, ctx)) {
        const detail = { expires_at: req.expires_at?.toISOString() ?? null };
        await this.appendEvent(tx, actor, req, 'COMMERCIAL_APPROVAL_REFUSED', { refusal: 'EXPIRED', detail, requested_step: input.step_index }, ctx, live.role_keys);
        return { kind: 'refused' as const, refusal: 'EXPIRED' as ApprovalRefusal, detail };
      }
      const current = req;
      const chain = parseRequiredChain(current.required_chain);
      const approvals = await this.approvalsOf(tx, id);
      const subject = subjectUserOf(current.action_type, current.payload);
      const humans = await this.humanFacts(tx, current, approvals);

      if (current.state === 'PENDING_APPROVAL') {
        const roster = await this.operators.readRoster(tx, ctx.platform_tenant_id, { lock: true });
        const exclude = new Set<string>([current.requested_by, ...approvals.map((a) => a.approver_user_id), ...(subject === null ? [] : [subject])]);
        const gate = checkChainSatisfiable(chain.steps.slice(approvals.length), roster, exclude, humans.exclude_refs);
        if (!gate.satisfiable) {
          const detail = { action_type: current.action_type, chain_rule: chain.rule, unfillable_steps: gate.unfillable_steps, filled_steps: approvals.length };
          await this.appendEvent(tx, actor, current, 'COMMERCIAL_APPROVAL_REFUSED', { refusal: 'CCP_NOT_BOOTSTRAPPED', ...detail, requested_step: input.step_index }, ctx, live.role_keys);
          return { kind: 'not_bootstrapped' as const, detail };
        }
      }

      const verdict = checkApprovalEligibility(
        { state: current.state, requested_by: current.requested_by, expires_at: current.expires_at, required_chain: chain, subject_user_id: subject, ...humans.refs },
        humans.approvals,
        this.eligibilityActor(actor, live),
        now,
        input.step_index,
      );
      if (!verdict.eligible) {
        await this.appendEvent(tx, actor, current, 'COMMERCIAL_APPROVAL_REFUSED', { refusal: verdict.refusal, detail: verdict.detail, requested_step: input.step_index }, ctx, live.role_keys);
        return { kind: 'refused' as const, refusal: verdict.refusal, detail: verdict.detail };
      }
      const approval = (await tx.commercialApproval.create({
        data: {
          id: uuidv7(),
          change_request_id: id,
          step_index: verdict.step_index,
          approver_user_id: actor.user_id,
          step_role_key: verdict.step.role_key,
          step_scope_keys: verdict.step.scope_keys,
          approver_role_keys: [...live.role_keys],
          attestation_id: live.attestation_id as string,
          comment: input.comment ?? null,
          created_at: now,
        },
      })) as CommercialApprovalRow;
      await this.appendEvent(tx, actor, current, 'COMMERCIAL_APPROVAL_RECORDED', { approval_id: approval.id, step_index: approval.step_index, step_role_key: approval.step_role_key, attestation_id: approval.attestation_id }, ctx, live.role_keys);
      let row = current;
      if (verdict.step_index === chain.steps.length - 1) {
        row = (await tx.commercialChangeRequest.update({ where: { id }, data: { state: 'APPROVED', approved_at: now, updated_at: now } })) as CommercialChangeRequestRow;
        await this.appendEvent(tx, actor, current, 'COMMERCIAL_CHANGE_REQUEST_APPROVED', { approvals: chain.steps.length, chain_rule: chain.rule }, ctx, live.role_keys);
      }
      return { kind: 'approved' as const, request: row, approval };
    });
    if (out.kind === 'not_bootstrapped') throw new CommercialNotBootstrappedError(out.detail);
    if (out.kind === 'refused') throw new CommercialApprovalRefusedError(out.refusal, out.detail);
    // CCP-A9: a completed role change applies in its own transaction (TD-A9-1); COMMERCE-OWNER-1 S4d: the platform
    // role follows through org-service after the commit (D-3).
    if (out.request.state === 'APPROVED' && (COMMERCIAL_ROLE_CHANGE_ACTIONS as readonly string[]).includes(out.request.action_type)) {
      const apply = await this.applyRoleChange(actor, id, ctx);
      return { request: apply.request, approval: out.approval, apply };
    }
    // CCP-B5-R (TD-B5-1): a completed POLICY_ACTIVATE stays APPROVED here; its requester applies it.
    return { request: out.request, approval: out.approval, apply: null };
  }

  // ---- CCP-A9 role-change apply (narrow apply path, TD-A9-1) ----------------------------

  /**
   * Applies an APPROVED ROLE_GRANT / ROLE_REVOKE. COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + ruling RQ-1 (S4d): the
   * request is commerce's, the platform role org-service's, so PO ruling H2's single transaction is two steps.
   * In ONE subscription transaction: lock the request, integrity, the apply deadline, the NC-5 apply-time re-check
   * of every signature against the snapshotted chain and the live roster, the organization's PRECHECK (roles/replace
   * dry run: membership, catalog, the last-effective-platform_owner trigger — nothing kept), APPROVED → APPLYING,
   * the D9 attestation of a not-yet-attested grant subject, APPLYING → APPLIED, the role sync PENDING
   * (CommercialRoleSync) and the audit event. Any refusal rolls the whole transaction back: the request stays
   * APPROVED, the approval rows are untouched, and one COMMERCIAL_CHANGE_REQUEST_APPLY_REFUSED event is written in a
   * separate transaction. After the commit the role is synced (`syncRoleChange`); its state is in `detail.role_sync`
   * (DONE, PENDING — the commerce worker retries — or REFUSED — the ROLE_SYNC_REFUSED alert).
   */
  async applyRoleChange(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<RoleChangeApplyOutcome> {
    let row: CommercialChangeRequestRow | { expired: CommercialChangeRequestRow };
    try {
      row = await this.tx(async (tx): Promise<CommercialChangeRequestRow | { expired: CommercialChangeRequestRow }> => {
        const req = await this.lock(tx, id);
        this.verifyIntegrity(req);
        if (!(COMMERCIAL_ROLE_CHANGE_ACTIONS as readonly string[]).includes(req.action_type)) {
          throw new CommercialChangeRequestError('STATE_INVALID', `${req.action_type} is not applied by the role-change path`, { action_type: req.action_type });
        }
        // Charter Amendment A1 (AD-4, AD-7; CCP-B5-R) — the apply deadline, before anything else:
        // an APPLY_EXPIRED request is refused; one at or past its deadline is expired NOW (its one
        // APPLY_EXPIRED event is the record) and that commits.
        if (req.state === 'APPLY_EXPIRED') throw new CommercialChangeRequestError('APPLY_EXPIRED', 'the apply authority of this approved request has expired', { state: req.state });
        if (await this.expireApplyIfDue(tx, req, this.now(), ctx)) return { expired: (await tx.commercialChangeRequest.findUniqueOrThrow({ where: { id } })) as CommercialChangeRequestRow };
        const approvals = await this.approvalsOf(tx, id);
        const roster = await this.operators.readRoster(tx, ctx.platform_tenant_id, { user_ids: approvals.map((a) => a.approver_user_id), lock: true });
        const p = req.payload as { subject_user_id: string; role_key: string; human_ref_hash?: string };
        const humans = await this.humanFacts(tx, req, approvals);
        assertChainStillSatisfiableAtApply(
          { id, state: req.state, requested_by: req.requested_by, subject_user_id: p.subject_user_id, required_chain: parseRequiredChain(req.required_chain), approvals: humans.approvals, ...humans.refs },
          roster,
        );
        // COMMERCE-OWNER-1 S4d (RQ-1 step 1) — org-service's precheck: the same rules and trigger, nothing kept.
        const grant = req.action_type === 'ROLE_GRANT';
        const pre = await this.requireRoleSync().replace(roleSyncInput(req, ctx, actor.user_id, true));
        if (!pre.changed) {
          throw new RoleChangeApplyError(grant ? 'ROLE_ALREADY_HELD' : 'ROLE_NOT_HELD', { user_id: p.subject_user_id, role_key: p.role_key });
        }
        const now = this.now();
        await tx.commercialChangeRequest.update({ where: { id }, data: { state: 'APPLYING', apply_attempts: { increment: 1 }, updated_at: now } });
        let attestation_id: string | null = null;
        if (grant) {
          const existing = await tx.commercialOperatorAttestation.findFirst({ where: { user_id: p.subject_user_id, revoked_at: null }, select: { id: true } });
          if (existing === null) {
            if (p.human_ref_hash === undefined) throw new RoleChangeApplyError('ATTESTATION_CONFLICT', { reason: 'human_ref_missing' });
            // D9 (TD-A3-3 closed): attested by the distinct platform_owner who signed the grant.
            const attester = approvals[approvals.length - 1]?.approver_user_id as string;
            const a = await tx.commercialOperatorAttestation.create({
              data: { id: uuidv7(), user_id: p.subject_user_id, human_ref_hash: p.human_ref_hash, statement_version: D9_STATEMENT_VERSION, method: 'PLATFORM_OWNER', attested_by: attester, attested_at: now },
            });
            attestation_id = a.id;
            await this.audit.append(
              {
                actor: { id: attester, type: 'user', role_keys: roster.find((r) => r.user_id === attester)?.role_keys ?? [] },
                event_type: 'COMMERCIAL_OPERATOR_ATTESTATION_RECORDED',
                subject: `commercial_operator_attestation:${a.id}`,
                change_request_id: id,
                policy_version_id: req.policy_version_id,
                payload: { user_id: p.subject_user_id, method: 'PLATFORM_OWNER', statement_version: D9_STATEMENT_VERSION },
                correlation_id: ctx.correlation_id,
              },
              tx,
            );
          }
        }
        const done = (await tx.commercialChangeRequest.update({ where: { id }, data: { state: 'APPLIED', applied_at: now, updated_at: now } })) as CommercialChangeRequestRow;
        // RQ-1 step 2 — the identity side follows the commit: PENDING until org-service confirms it.
        await tx.commercialRoleSync.create({ data: { change_request_id: id, role_sync_state: 'PENDING', created_at: now, updated_at: now } });
        await this.appendEvent(
          tx,
          actor,
          req,
          'COMMERCIAL_CHANGE_REQUEST_APPLIED',
          { change: grant ? 'GRANT' : 'REVOKE', subject_user_id: p.subject_user_id, role_key: p.role_key, attestation_id, role_sync: 'PENDING' },
          ctx,
        );
        return done;
      });
    } catch (e) {
      const { reason, detail } = classifyApplyRefusal(e);
      const req = await this.tx(async (tx) => {
        const current = await this.lock(tx, id);
        await this.appendEvent(tx, actor, current, 'COMMERCIAL_CHANGE_REQUEST_APPLY_REFUSED', { reason, detail }, ctx);
        return current;
      });
      return { applied: false, request: req, reason, detail };
    }
    if ('expired' in row) return { applied: false, request: row.expired, reason: 'APPLY_EXPIRED', detail: { state: 'APPLY_EXPIRED', expired_by_this_attempt: true } };
    // RQ-1 step 3 — the platform role, through org-service (idempotent on the change request id).
    const sync = await this.syncRoleChange(id, { actor_user_id: actor.user_id, correlation_id: ctx.correlation_id, platform_tenant_id: ctx.platform_tenant_id });
    return { applied: true, request: row, reason: null, detail: { role_sync: sync.state, ...(sync.error === null ? {} : { role_sync_error: sync.error }) } };
  }

  /**
   * COMMERCE-OWNER-1 S4d (D-3, RQ-1 step 3) — one attempt at the identity side of an APPLIED governed role change.
   * PENDING only (DONE / REFUSED are terminal and returned as they are). org-service applies the change against the
   * subject's live platform roles, idempotent on the change request id: success → DONE; a permanent refusal (the
   * binding throws RoleChangeApplyError) → REFUSED, one COMMERCIAL_ROLE_SYNC_REFUSED event and the ROLE_SYNC_REFUSED
   * operational alert at the next scan, never reverted automatically; anything else → still PENDING with the attempt
   * counted (the retry worker calls this again after the backoff). The request and the worker may race on one row:
   * each outcome is a conditional update of a PENDING row, so only one of them records it.
   */
  async syncRoleChange(
    id: string,
    by: { actor_user_id: string | null; correlation_id: string; platform_tenant_id: string },
  ): Promise<{ state: CommercialRoleSyncState; error: string | null }> {
    const sync = await this.prisma.commercialRoleSync.findUnique({ where: { change_request_id: id } });
    if (sync === null) throw new CommercialChangeRequestError('NOT_FOUND', 'no role sync is recorded for this change request', { id });
    if (sync.role_sync_state !== 'PENDING') return { state: sync.role_sync_state as CommercialRoleSyncState, error: sync.role_sync_last_error };
    const req = (await this.prisma.commercialChangeRequest.findUniqueOrThrow({ where: { id } })) as CommercialChangeRequestRow;
    const ctx: CommercialCallContext = { platform_tenant_id: by.platform_tenant_id, correlation_id: by.correlation_id };
    let outcome: { state: CommercialRoleSyncState; error: string | null; payload: Record<string, unknown> };
    try {
      const r = await this.requireRoleSync().replace(roleSyncInput(req, ctx, by.actor_user_id, false));
      outcome = { state: 'DONE', error: null, payload: { changed: r.changed, role_keys: r.role_keys } };
    } catch (e) {
      if (e instanceof RoleChangeApplyError) {
        outcome = { state: 'REFUSED', error: `${e.reason}`, payload: { reason: e.reason, detail: e.detail } };
      } else {
        outcome = { state: 'PENDING', error: boundedError(e), payload: {} };
      }
    }
    const now = this.now();
    const recorded = await this.tx(async (tx) => {
      const n = await tx.commercialRoleSync.updateMany({
        where: { change_request_id: id, role_sync_state: 'PENDING' },
        data: { role_sync_state: outcome.state, role_sync_attempts: { increment: 1 }, role_sync_last_error: outcome.error, role_sync_at: now, updated_at: now },
      });
      if (n.count === 0) return false;
      if (outcome.state !== 'PENDING') {
        const event_type = outcome.state === 'DONE' ? 'COMMERCIAL_ROLE_SYNC_DONE' : 'COMMERCIAL_ROLE_SYNC_REFUSED';
        if (by.actor_user_id !== null) await this.appendEvent(tx, { user_id: by.actor_user_id, actor_kind: 'user', scopes: [] }, req, event_type, outcome.payload, ctx);
        else {
          // The retry worker: no human acted (the change was approved and applied before).
          await this.audit.append(
            {
              actor: { id: null, type: 'system', role_keys: [] },
              event_type,
              tenant_id: req.tenant_id,
              subject: SUBJECT(req.id),
              change_request_id: req.id,
              policy_version_id: req.policy_version_id,
              payload: { action_type: req.action_type, ...outcome.payload },
              correlation_id: ctx.correlation_id,
            },
            tx,
          );
        }
      }
      return true;
    });
    if (!recorded) {
      const current = await this.prisma.commercialRoleSync.findUniqueOrThrow({ where: { change_request_id: id } });
      return { state: current.role_sync_state as CommercialRoleSyncState, error: current.role_sync_last_error };
    }
    return { state: outcome.state, error: outcome.error };
  }

  /**
   * COMMERCE-OWNER-1 S4d (RQ-1 step 4) — the retry worker's pass: every PENDING role sync whose backoff has elapsed
   * (commercialRoleSyncBackoffMs of its attempts, from its last attempt — or its creation), oldest first, at most
   * `limit`, one attempt each. The worker's actor is the system.
   */
  async retryPendingRoleSyncs(now: Date, ctx: { platform_tenant_id: string; correlation_id: string }, limit = 20): Promise<{ attempted: number; done: number; refused: number; pending: number }> {
    const rows = await this.prisma.commercialRoleSync.findMany({ where: { role_sync_state: 'PENDING' }, orderBy: [{ updated_at: 'asc' }, { change_request_id: 'asc' }], take: Math.max(limit * 5, limit) });
    const due = rows.filter((r) => (r.role_sync_at ?? r.created_at).getTime() + commercialRoleSyncBackoffMs(Math.max(1, r.role_sync_attempts)) <= now.getTime()).slice(0, limit);
    const tally = { attempted: 0, done: 0, refused: 0, pending: 0 };
    for (const r of due) {
      tally.attempted += 1;
      const out = await this.syncRoleChange(r.change_request_id, { actor_user_id: null, correlation_id: ctx.correlation_id, platform_tenant_id: ctx.platform_tenant_id });
      if (out.state === 'DONE') tally.done += 1;
      else if (out.state === 'REFUSED') tally.refused += 1;
      else tally.pending += 1;
    }
    return tally;
  }

  private requireRoleSync(): CommercialPlatformRoleSync {
    if (this.roleSync === undefined) throw new Error('the organization role-change command is not bound (org-service applies platform roles)');
    return this.roleSync;
  }

  /** CCP-B5: fills the NC-5 target snapshot of a POLICY_ACTIVATE payload when it is absent. */
  private async withPolicyTargetSnapshot(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (payload[POLICY_TARGET_CHECKSUM_KEY] !== undefined) return payload;
    const row = await this.prisma.commercialPolicyVersion.findUnique({ where: { id: payload['policy_version_id'] as string }, select: { content_checksum: true } });
    return row === null ? payload : { ...payload, [POLICY_TARGET_CHECKSUM_KEY]: row.content_checksum };
  }

  /** CCP Billing Products — refuse a publish whose billing products break BP-2 / BP-3 / BP-5 / BP-7 / BP-11. */
  private async assertBillingProducts(payload: Record<string, unknown>): Promise<void> {
    const bp = payload[BILLING_PRODUCTS_KEY] as BillingProductsPayload | undefined;
    if (this.billingProducts === undefined) {
      if (bp !== undefined) throw new CommercialChangeRequestError('INVALID_INPUT', 'billing products cannot be verified here', { reason: 'billing_products_unverifiable' });
      return;
    }
    const errors = await this.billingProducts.validateForPublish(String(payload['plan_version_id']), bp);
    if (errors.length > 0) {
      throw new CommercialChangeRequestError('INVALID_INPUT', errors.map((e) => e.message).join('; '), { reason: 'billing_products_rule', codes: [...new Set(errors.map((e) => e.code))], errors: errors.map((e) => e.message) });
    }
  }

  /** Amendment A3 D1: fills the content-checksum snapshot of a PLAN_VERSION_PUBLISH payload when it is absent. */
  private async withPlanVersionTargetSnapshot(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (payload[PLAN_TARGET_CHECKSUM_KEY] !== undefined) return payload;
    const row = await this.prisma.planVersion.findUnique({ where: { id: payload['plan_version_id'] as string }, select: { content_checksum: true } });
    return row === null ? payload : { ...payload, [PLAN_TARGET_CHECKSUM_KEY]: row.content_checksum };
  }

  /** CCP-A9: the target checks of a governance request, inside the create transaction. */
  private async validateGovernanceTarget(tx: Tx, action_type: CommercialActionType, payload: Record<string, unknown>, ctx: CommercialCallContext): Promise<void> {
    const invalid = (reason: string, message: string, extra: Record<string, unknown> = {}): never => {
      throw new CommercialChangeRequestError('INVALID_INPUT', message, { reason, ...extra });
    };
    if (action_type === 'POLICY_ACTIVATE') {
      // CCP-B5: serialised with draft edits and other activation requests (one policy lock).
      await tx.$executeRawUnsafe(POLICY_LOCK_SQL);
      const rows = await tx.$queryRawUnsafe<Array<{ status: string; content_checksum: string }>>(
        `SELECT status, content_checksum FROM subscription."CommercialPolicyVersion" WHERE id = $1::uuid`,
        payload['policy_version_id'],
      );
      const status = rows[0]?.status;
      if (status === undefined) invalid('policy_version_not_found', 'the policy version does not exist');
      if (status === 'ACTIVE') invalid('policy_version_already_active', 'the policy version is already ACTIVE');
      // CCP-B5 (pre-execution C-3): the snapshot must be the target's content right now.
      if (rows[0]?.content_checksum !== payload[POLICY_TARGET_CHECKSUM_KEY]) {
        invalid('policy_version_changed', 'the policy version changed after it was read; review it again', { current_checksum: rows[0]?.content_checksum ?? null });
      }
      // Handoff §5.6: only one policy request open at a time. CCP-B5-R: open = COMMERCIAL_OPEN_STATES
      // (an approved, applying or failed activation holds the slot until it is APPLIED, or
      // APPLY_EXPIRED — expired lazily here first, Charter Amendment A1 AD-5 / AD-7).
      await this.expireOpenPolicyActivations(tx, ctx);
      const open = await tx.commercialChangeRequest.findFirst({ where: { action_type: 'POLICY_ACTIVATE', state: { in: [...COMMERCIAL_OPEN_STATES] } }, select: { id: true, state: true } });
      if (open !== null) {
        throw new CommercialChangeRequestError('OPEN_REQUEST_EXISTS', 'a policy activation request is already open', { open_request_id: open.id, open_state: open.state, reason: 'open_policy_request_exists' });
      }
      return;
    }
    const subject_user_id = payload['subject_user_id'] as string;
    const role_key = payload['role_key'] as string;
    const subject = await readPlatformSubject(requirePlatformRoles(this.operators.orgDirectory()), tx, ctx.platform_tenant_id, subject_user_id, true);
    if (!subject.is_platform_member) invalid('subject_not_platform_member', 'the subject is not an active platform administrator (a new admin arrives only through the invite)');
    if (action_type === 'ROLE_GRANT') {
      if (subject.role_keys.includes(role_key)) invalid('role_already_held', `the subject already holds ${role_key}`);
      const ref = payload['human_ref_hash'] as string | undefined;
      if (subject.attestation_id === null && ref === undefined) invalid('human_ref_required', 'the subject has no D9 attestation; human_ref_hash is required');
      if (subject.attestation_id !== null && ref !== undefined) invalid('subject_already_attested', 'the subject is already attested; omit human_ref_hash');
      if (ref !== undefined) {
        const used = await tx.commercialOperatorAttestation.findFirst({ where: { human_ref_hash: ref, revoked_at: null }, select: { id: true } });
        if (used !== null) invalid('human_ref_in_use', 'the human reference is attested for another account (D9)');
      }
      return;
    }
    if (!subject.role_keys.includes(role_key)) invalid('role_not_held', `the subject does not hold ${role_key}`);
    if (role_key === PLATFORM_OWNER_ROLE_KEY) {
      const others = (await effectivePlatformOwners(requirePlatformRoles(this.operators.orgDirectory()), tx, ctx.platform_tenant_id)).filter((u) => u !== subject_user_id);
      if (others.length === 0) throw new CommercialChangeRequestError('LAST_OWNER', 'the platform must keep at least one active platform_owner', { reason: 'platform_last_owner' });
    }
  }

  /** Rejection by a checker eligible for the next unfilled step (same seven refusals). */
  async reject(actor: CommercialActor, id: string, input: { reason: string }, ctx: CommercialCallContext): Promise<CommercialChangeRequestRow> {
    const out = await this.tx(async (tx) => {
      const req = await this.lock(tx, id);
      const now = this.now();
      const live = await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id, true);
      if (await this.expireIfDue(tx, req, now, ctx)) {
        const detail = { expires_at: req.expires_at?.toISOString() ?? null };
        await this.appendEvent(tx, actor, req, 'COMMERCIAL_REJECTION_REFUSED', { refusal: 'EXPIRED', detail }, ctx, live.role_keys);
        return { kind: 'refused' as const, refusal: 'EXPIRED' as ApprovalRefusal, detail };
      }
      const current = req;
      const chain = parseRequiredChain(current.required_chain);
      const approvals = await this.approvalsOf(tx, id);
      const humans = await this.humanFacts(tx, current, approvals);
      const verdict = checkApprovalEligibility(
        { state: current.state, requested_by: current.requested_by, expires_at: current.expires_at, required_chain: chain, subject_user_id: subjectUserOf(current.action_type, current.payload), ...humans.refs },
        humans.approvals,
        this.eligibilityActor(actor, live),
        now,
      );
      if (!verdict.eligible) {
        await this.appendEvent(tx, actor, current, 'COMMERCIAL_REJECTION_REFUSED', { refusal: verdict.refusal, detail: verdict.detail }, ctx, live.role_keys);
        return { kind: 'refused' as const, refusal: verdict.refusal, detail: verdict.detail };
      }
      const row = (await tx.commercialChangeRequest.update({
        where: { id },
        data: { state: 'REJECTED', rejected_at: now, rejected_by: actor.user_id, rejection_reason: input.reason, updated_at: now },
      })) as CommercialChangeRequestRow;
      await this.appendEvent(tx, actor, current, 'COMMERCIAL_CHANGE_REQUEST_REJECTED', { step_index: verdict.step_index, reason: input.reason }, ctx, live.role_keys);
      return { kind: 'rejected' as const, row };
    });
    if (out.kind === 'refused') throw new CommercialApprovalRefusedError(out.refusal, out.detail);
    return out.row;
  }

  // ---- apply-time re-check (NC-5; called by CCP-A6) -------------------------------------

  /**
   * Read-only. Inside the caller's apply transaction (pass `tx`), after locking the request:
   * re-checks every recorded approval against the request's SNAPSHOTTED chain and the live
   * roster. Throws CommercialApplyRefusedError on lost eligibility; writes nothing.
   */
  async assertApplyEligible(id: string, platform_tenant_id: string, tx?: Tx): Promise<void> {
    const run = async (t: Tx): Promise<void> => {
      const req = await this.lock(t, id);
      this.verifyIntegrity(req);
      const approvals = await this.approvalsOf(t, id);
      const roster = await this.operators.readRoster(t, platform_tenant_id, { user_ids: approvals.map((a) => a.approver_user_id), lock: true });
      const humans = await this.humanFacts(t, req, approvals);
      assertChainStillSatisfiableAtApply(
        { id, state: req.state, requested_by: req.requested_by, subject_user_id: subjectUserOf(req.action_type, req.payload), required_chain: parseRequiredChain(req.required_chain), approvals: humans.approvals, ...humans.refs },
        roster,
      );
    };
    if (tx !== undefined) return run(tx);
    return this.tx(run);
  }

  // ---- expiry sweep ---------------------------------------------------------------------

  /** Transitions every PENDING_APPROVAL request whose expiry has passed (half-open). */
  async expireDue(ctx: CommercialCallContext): Promise<number> {
    const now = this.now();
    const due = await this.prisma.commercialChangeRequest.findMany({ where: { state: 'PENDING_APPROVAL', expires_at: { lte: now } }, select: { id: true } });
    let n = 0;
    for (const { id } of due) {
      await this.tx(async (tx) => {
        const req = await this.lock(tx, id);
        if (await this.expireIfDue(tx, req, now, ctx)) n += 1;
      });
    }
    return n;
  }

  // ---- reads ----------------------------------------------------------------------------

  async get(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<ChangeRequestView> {
    const found = (await this.prisma.commercialChangeRequest.findUnique({ where: { id } })) as CommercialChangeRequestRow | null;
    if (found === null) throw new CommercialChangeRequestError('NOT_FOUND', 'change request not found', { id });
    // Charter Amendment A1 (AD-7) — a read evaluates the apply deadline lazily.
    const req = await this.lazyExpireApply(found, ctx);
    const approvals = await this.approvalsOf(this.prisma, id);
    const live = await this.operators.readOperator(this.prisma, ctx.platform_tenant_id, actor.user_id);
    let satisfiable: boolean | null = null;
    const chain = parseRequiredChain(req.required_chain);
    const now = this.now();
    const is_expired = req.state === 'PENDING_APPROVAL' && req.expires_at !== null && now.getTime() >= req.expires_at.getTime();
    if (req.state === 'PENDING_APPROVAL' && !is_expired) {
      const roster = await this.operators.readRoster(this.prisma, ctx.platform_tenant_id);
      const subject = subjectUserOf(req.action_type, req.payload);
      const exclude = new Set<string>([req.requested_by, ...approvals.map((a) => a.approver_user_id), ...(subject === null ? [] : [subject])]);
      satisfiable = checkChainSatisfiable(chain.steps.slice(approvals.length), roster, exclude, (await this.humanFacts(this.prisma, req, approvals)).exclude_refs).satisfiable;
    }
    return { request: req, approvals, chain, is_expired, steps: await this.stepViews(actor, live, req, chain, approvals, now), chain_satisfiable: satisfiable, apply_actionable: applyActionable(actor, req) };
  }

  async list(actor: CommercialActor, query: ListChangeRequestsQuery, ctx: CommercialCallContext): Promise<{ requests: CommercialChangeRequestRow[]; next_cursor: string | null }> {
    const limit = Math.min(Math.max(1, Math.trunc(query.limit ?? 50)), 200);
    if (query.eligible_for_me === true) {
      // Bounded scan of the open PENDING set, filtered by the caller's live verdict. Not
      // paged (next_cursor null); the open set is small by construction (Q14 + 72 h TTL).
      const rows = (await this.prisma.commercialChangeRequest.findMany({
        where: { state: 'PENDING_APPROVAL', ...(query.requested_by === undefined ? {} : { requested_by: query.requested_by }) },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: ELIGIBLE_FOR_ME_SCAN,
      })) as CommercialChangeRequestRow[];
      if (query.state !== undefined && query.state !== 'PENDING_APPROVAL') return { requests: [], next_cursor: null };
      const live = await this.operators.readOperator(this.prisma, ctx.platform_tenant_id, actor.user_id);
      const now = this.now();
      const out: CommercialChangeRequestRow[] = [];
      for (const r of rows) {
        const approvals = await this.approvalsOf(this.prisma, r.id);
        const v = await this.verdictFor(actor, live, r, parseRequiredChain(r.required_chain), approvals, now);
        if (v.eligible) out.push(r);
        if (out.length >= limit) break;
      }
      return { requests: out, next_cursor: null };
    }
    const fp = createHash('sha256').update(canonicalJson({ s: query.state ?? null, r: query.requested_by ?? null }), 'utf8').digest('hex').slice(0, 16);
    const and: object[] = [];
    if (query.state !== undefined) and.push({ state: query.state });
    if (query.requested_by !== undefined) and.push({ requested_by: query.requested_by });
    if (query.cursor !== undefined && query.cursor.length > 0) {
      let c: { v?: number; c?: string; i?: string; fp?: string };
      try {
        c = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
      } catch {
        throw new CommercialChangeRequestCursorError('malformed cursor');
      }
      if (c?.v !== 1 || typeof c.c !== 'string' || typeof c.i !== 'string' || Number.isNaN(new Date(c.c).getTime())) throw new CommercialChangeRequestCursorError('unsupported or malformed cursor');
      if (c.fp !== fp) throw new CommercialChangeRequestCursorError('cursor filters do not match the current query');
      const at = new Date(c.c);
      and.push({ OR: [{ created_at: { lt: at } }, { created_at: at, id: { lt: c.i } }] });
    }
    const rows = (await this.prisma.commercialChangeRequest.findMany({
      where: and.length > 0 ? { AND: and } : {},
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    })) as CommercialChangeRequestRow[];
    // Charter Amendment A1 (AD-7) — the listed rows evaluate the apply deadline lazily.
    const page = await Promise.all(rows.slice(0, limit).map((r) => this.lazyExpireApply(r, ctx)));
    const last = page[page.length - 1];
    const next_cursor =
      rows.length > limit && last !== undefined ? Buffer.from(JSON.stringify({ v: 1, c: last.created_at.toISOString(), i: last.id, fp }), 'utf8').toString('base64url') : null;
    return { requests: page, next_cursor };
  }

  // ---- internals ------------------------------------------------------------------------

  // A concurrent approver waits on the row lock inside this budget (NC-1).
  private tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn, { timeout: 15_000, maxWait: 10_000 });
  }

  private eligibilityActor(actor: CommercialActor, live: LiveOperator): EligibilityActor {
    return { user_id: actor.user_id, actor_kind: actor.actor_kind, attested: live.attested, human_ref_hash: live.human_ref_hash ?? null, role_keys: live.role_keys, scopes: live.scopes };
  }

  /**
   * CCP-A9-FIX (TD-A9-7): the D9 human references behind a request — the requester's and the
   * subject's attestation history, and the attestation each approval was signed under — so the
   * distinct-human checks compare humans, not only user ids.
   */
  private async humanFacts(
    client: Tx | PrismaService,
    req: Pick<CommercialChangeRequestRow, 'requested_by' | 'action_type' | 'payload'>,
    approvals: readonly CommercialApprovalRow[],
  ): Promise<{
    refs: { requester_human_refs: string[]; subject_human_refs: string[] };
    approvals: Array<CommercialApprovalRow & { approver_human_ref: string | null }>;
    exclude_refs: Set<string>;
  }> {
    const subject = subjectUserOf(req.action_type, req.payload);
    const byUser = await this.operators.humanRefsOfUsers(client, subject === null ? [req.requested_by] : [req.requested_by, subject]);
    const byAttestation = await this.operators.humanRefsOfAttestations(client, approvals.map((a) => a.attestation_id));
    const requester_human_refs = byUser.get(req.requested_by) ?? [];
    const subject_human_refs = subject === null ? [] : (byUser.get(subject) ?? []);
    const signed = approvals.map((a) => ({ ...a, approver_human_ref: byAttestation.get(a.attestation_id) ?? null }));
    const exclude_refs = new Set<string>([...requester_human_refs, ...subject_human_refs, ...signed.flatMap((a) => (a.approver_human_ref === null ? [] : [a.approver_human_ref]))]);
    return { refs: { requester_human_refs, subject_human_refs }, approvals: signed, exclude_refs };
  }

  private async verdictFor(actor: CommercialActor, live: LiveOperator, req: CommercialChangeRequestRow, chain: CommercialRequiredChain, approvals: CommercialApprovalRow[], now: Date, step?: number): Promise<EligibilityResult> {
    const humans = await this.humanFacts(this.prisma, req, approvals);
    return checkApprovalEligibility(
      { state: req.state, requested_by: req.requested_by, expires_at: req.expires_at, required_chain: chain, subject_user_id: subjectUserOf(req.action_type, req.payload), ...humans.refs },
      humans.approvals,
      this.eligibilityActor(actor, live),
      now,
      step,
    );
  }

  private async stepViews(actor: CommercialActor, live: LiveOperator, req: CommercialChangeRequestRow, chain: CommercialRequiredChain, approvals: CommercialApprovalRow[], now: Date): Promise<StepView[]> {
    const views: StepView[] = [];
    for (const s of chain.steps) {
      const approval = approvals.find((a) => a.step_index === s.step_index) ?? null;
      const status: StepView['status'] = approval !== null ? 'APPROVED' : s.step_index === approvals.length ? 'NEXT' : 'WAITING';
      let caller: StepView['caller'] = null;
      if (approval === null) {
        const v = await this.verdictFor(actor, live, req, chain, approvals, now, s.step_index);
        caller = v.eligible ? { eligible: true, refusal: null } : { eligible: false, refusal: v.refusal };
      }
      views.push({ step_index: s.step_index, role_key: s.role_key, scope_keys: s.scope_keys, status, approval, caller });
    }
    return views;
  }

  private async lock(tx: Tx, id: string): Promise<CommercialChangeRequestRow> {
    await tx.$executeRawUnsafe(`SELECT 1 FROM subscription."CommercialChangeRequest" WHERE id = $1::uuid FOR UPDATE`, id);
    const row = (await tx.commercialChangeRequest.findUnique({ where: { id } })) as CommercialChangeRequestRow | null;
    if (row === null) throw new CommercialChangeRequestError('NOT_FOUND', 'change request not found', { id });
    return row;
  }

  private async approvalsOf(client: Pick<PrismaService, 'commercialApproval'>, id: string): Promise<CommercialApprovalRow[]> {
    return (await client.commercialApproval.findMany({ where: { change_request_id: id }, orderBy: { step_index: 'asc' } })) as CommercialApprovalRow[];
  }

  private requireRequester(actor: CommercialActor, req: CommercialChangeRequestRow): void {
    if (actor.user_id !== req.requested_by) throw new CommercialChangeRequestError('NOT_REQUESTER', 'only the requester can do this', { reason: 'not_requester' });
  }

  private verifyIntegrity(req: CommercialChangeRequestRow): void {
    try {
      parseRequiredChain(req.required_chain);
    } catch (e) {
      throw new CommercialChangeRequestError('INTEGRITY', (e as Error).message, { reason: 'required_chain' });
    }
    if (payloadChecksum(req.payload) !== req.payload_checksum) {
      throw new CommercialChangeRequestError('INTEGRITY', 'payload checksum mismatch', { reason: 'payload_checksum' });
    }
  }

  /** PENDING past expiry → EXPIRED (+ audit). Returns true when it transitioned. */
  private async expireIfDue(tx: Tx, req: CommercialChangeRequestRow, now: Date, ctx: CommercialCallContext): Promise<boolean> {
    if (req.state !== 'PENDING_APPROVAL' || req.expires_at === null || now.getTime() < req.expires_at.getTime()) return false;
    await tx.commercialChangeRequest.update({ where: { id: req.id }, data: { state: 'EXPIRED', expired_at: now, updated_at: now } });
    await this.audit.append(
      {
        actor: { id: null, type: 'system', role_keys: [] },
        event_type: 'COMMERCIAL_CHANGE_REQUEST_EXPIRED',
        tenant_id: req.tenant_id,
        subject: SUBJECT(req.id),
        change_request_id: req.id,
        policy_version_id: req.policy_version_id,
        payload: { expires_at: req.expires_at.toISOString() },
        correlation_id: ctx.correlation_id,
      },
      tx,
    );
    return true;
  }

  /** Lazily expires the due PENDING requests of a tenant × product (CCP-A8 calls it in its own create transaction). */
  async expireOpenFor(tx: Tx, tenant_id: string, product_key: string, now: Date, ctx: CommercialCallContext): Promise<void> {
    const due = (await tx.commercialChangeRequest.findMany({ where: { tenant_id, product_key, state: 'PENDING_APPROVAL', expires_at: { lte: now } } })) as CommercialChangeRequestRow[];
    for (const r of due) {
      await tx.$executeRawUnsafe(`SELECT 1 FROM subscription."CommercialChangeRequest" WHERE id = $1::uuid FOR UPDATE`, r.id);
      await this.expireIfDue(tx, r, now, ctx);
    }
    // Charter Amendment A1 (AD-5, AD-7) — a create contending for the slot expires an approved
    // request whose apply authority has lapsed, releasing the slot.
    const approved = (await tx.commercialChangeRequest.findMany({ where: { tenant_id, product_key, state: { in: ['APPROVED', 'APPLY_FAILED'] } } })) as CommercialChangeRequestRow[];
    for (const r of approved) {
      await tx.$executeRawUnsafe(`SELECT 1 FROM subscription."CommercialChangeRequest" WHERE id = $1::uuid FOR UPDATE`, r.id);
      const current = (await tx.commercialChangeRequest.findUniqueOrThrow({ where: { id: r.id } })) as CommercialChangeRequestRow;
      try {
        await this.expireApplyIfDue(tx, current, now, ctx);
      } catch (e) {
        // A malformed snapshot never expires a request silently; the apply fails closed on it.
        if (!(e instanceof CommercialChangeRequestError)) throw e;
      }
    }
  }

  /**
   * CCP-B5-R (Charter Amendment A1 AD-5, AD-7) — a POLICY_ACTIVATE create (or a draft edit)
   * contending for the one policy slot expires the approved / failed activations whose apply
   * authority has lapsed. Inside the caller's transaction, which holds the policy lock.
   */
  async expireOpenPolicyActivations(tx: Tx, ctx: CommercialCallContext, now: Date = this.now()): Promise<void> {
    const approved = (await tx.commercialChangeRequest.findMany({ where: { action_type: 'POLICY_ACTIVATE', state: { in: ['APPROVED', 'APPLY_FAILED'] } } })) as CommercialChangeRequestRow[];
    for (const r of approved) {
      await tx.$executeRawUnsafe(`SELECT 1 FROM subscription."CommercialChangeRequest" WHERE id = $1::uuid FOR UPDATE`, r.id);
      const current = (await tx.commercialChangeRequest.findUniqueOrThrow({ where: { id: r.id } })) as CommercialChangeRequestRow;
      try {
        await this.expireApplyIfDue(tx, current, now, ctx);
      } catch (e) {
        // A malformed snapshot never expires a request silently; the apply fails closed on it.
        if (!(e instanceof CommercialChangeRequestError)) throw e;
      }
    }
  }

  /** CCP-B5-R (AD-7) — the policy screen's read path: expire lapsed activations (own transaction); never fails the read. */
  async lazyExpirePolicyActivations(ctx: CommercialCallContext): Promise<void> {
    try {
      const due = await this.prisma.commercialChangeRequest.count({ where: { action_type: 'POLICY_ACTIVATE', state: { in: ['APPROVED', 'APPLY_FAILED'] } } });
      if (due === 0) return;
      await this.tx(async (tx) => {
        await tx.$executeRawUnsafe(POLICY_LOCK_SQL);
        await this.expireOpenPolicyActivations(tx, ctx);
      });
    } catch {
      // A read never fails on the lazy expiry; the apply and the next create re-evaluate it.
    }
  }

  // ---- apply deadline (Charter Amendment A1, LOCKED 2026-10-25) ----------------------------

  /**
   * AD-2 / AD-3 — the apply deadline of an approved request: `approved_at` (the final approval) +
   * `apply_expiry_hours` of the policy version the request SNAPSHOTTED (never the ACTIVE one). A
   * version without the key (v1) gives no deadline (null). The window is half-open: authority
   * exists while `now < deadline`. A snapshot that cannot be read or verified fails closed
   * (INTEGRITY).
   */
  async applyDeadlineOf(req: CommercialChangeRequestRow, client: Pick<PrismaService, 'commercialPolicyVersion'> = this.prisma): Promise<Date | null> {
    if (req.approved_at === null) return null;
    let hours: number | undefined;
    try {
      const policy = await this.policies.getVersionPolicy(req.policy_version_id, client);
      if (policy.checksum !== req.policy_checksum) throw new CommercialChangeRequestError('INTEGRITY', 'policy snapshot checksum mismatch', { reason: 'policy_checksum' });
      hours = policy.content.apply_expiry_hours;
    } catch (e) {
      if (e instanceof CommercialChangeRequestError) throw e;
      throw new CommercialChangeRequestError('INTEGRITY', 'the snapshotted policy version cannot be read', { reason: 'policy_unavailable', error: (e as Error).message });
    }
    return hours === undefined ? null : new Date(req.approved_at.getTime() + hours * 3_600_000);
  }

  /**
   * AD-4 / AD-6 / AD-7 — inside the caller's transaction, AFTER the request row is locked: an
   * APPROVED or APPLY_FAILED request at or past its apply deadline becomes APPLY_EXPIRED (terminal,
   * not open: the Q14 slot is released) with exactly ONE audit event. Never from APPLYING (an apply
   * in progress holds the row lock and moves the request out of APPLYING in its own transaction).
   * Returns true when it expired the request now.
   */
  async expireApplyIfDue(tx: Tx, req: CommercialChangeRequestRow, now: Date, ctx: CommercialCallContext): Promise<boolean> {
    if (req.state !== 'APPROVED' && req.state !== 'APPLY_FAILED') return false;
    // Merge train TD-MERGE-21, widened by CCP-B5-R to every applyable type (AD-4): only the action
    // types whose DB guard admits APPLY_EXPIRED expire (isApplyExpirable mirrors the guard), so a
    // read never fails on a transition the guard refuses.
    if (!isApplyExpirable(req.action_type, req.kind)) return false;
    const deadline = await this.applyDeadlineOf(req, tx);
    if (deadline === null || now.getTime() < deadline.getTime()) return false;
    await tx.commercialChangeRequest.update({ where: { id: req.id }, data: { state: 'APPLY_EXPIRED', updated_at: now } });
    await this.audit.append(
      {
        actor: { id: null, type: 'system', role_keys: [] },
        event_type: 'COMMERCIAL_CHANGE_REQUEST_APPLY_EXPIRED',
        tenant_id: req.tenant_id,
        subject: SUBJECT(req.id),
        change_request_id: req.id,
        policy_version_id: req.policy_version_id,
        payload: {
          action_type: req.action_type,
          from_state: req.state,
          final_approved_at: (req.approved_at as Date).toISOString(),
          apply_deadline: deadline.toISOString(),
          evaluated_at: now.toISOString(),
        },
        correlation_id: ctx.correlation_id,
      },
      tx,
    );
    return true;
  }

  /** AD-7 — the read path: expire lazily (own transaction, row locked); a read never fails on it. */
  private async lazyExpireApply(req: CommercialChangeRequestRow, ctx: CommercialCallContext): Promise<CommercialChangeRequestRow> {
    if (req.state !== 'APPROVED' && req.state !== 'APPLY_FAILED') return req;
    if (!isApplyExpirable(req.action_type, req.kind)) return req;
    try {
      const deadline = await this.applyDeadlineOf(req);
      if (deadline === null || this.now().getTime() < deadline.getTime()) return req;
      return await this.tx(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT 1 FROM subscription."CommercialChangeRequest" WHERE id = $1::uuid FOR UPDATE`, req.id);
        const current = (await tx.commercialChangeRequest.findUniqueOrThrow({ where: { id: req.id } })) as CommercialChangeRequestRow;
        await this.expireApplyIfDue(tx, current, this.now(), ctx);
        return (await tx.commercialChangeRequest.findUniqueOrThrow({ where: { id: req.id } })) as CommercialChangeRequestRow;
      });
    } catch (e) {
      if (e instanceof CommercialChangeRequestError) return req;
      throw e;
    }
  }

  private async appendEvent(
    tx: Tx,
    actor: CommercialActor,
    req: CommercialChangeRequestRow,
    event_type: string,
    payload: Record<string, unknown>,
    ctx: CommercialCallContext,
    role_keys?: readonly string[],
  ): Promise<void> {
    const keys = role_keys ?? (await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id)).role_keys;
    await this.audit.append(
      {
        actor: { id: actor.user_id, type: 'user', role_keys: keys },
        event_type,
        tenant_id: req.tenant_id,
        subject: SUBJECT(req.id),
        change_request_id: req.id,
        policy_version_id: req.policy_version_id,
        payload: { action_type: req.action_type, ...payload },
        correlation_id: ctx.correlation_id,
      },
      tx,
    );
  }
}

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
