import { Inject, Injectable, Optional } from '@nestjs/common';
import { BASE_COMPOSITION, assertProductKey, openBaseSubscription, type BillableProductKey } from '@aramo/commerce-contracts';

import { BillingCommandService, type BillingCommandRow } from '../billing/billing-command.service.js';
import {
  type AdjustmentCommandParams,
  BILLING_COMMAND_UNCONFIRMED_STATES,
  type BillingCommandState,
  REFETCH_CONFIRMATION,
  adjustmentRequestOf,
  isAdjustmentCommandKind,
} from '../billing/billing-provider-command.js';
import { BILLING_PROVIDER_ADJUSTMENT_PORT, type BillingProviderAdjustmentPort, type ProviderPaymentPicture } from '../billing/billing-provider.port.js';
import { SubscriptionLifecycleService } from '../billing/subscription-lifecycle.service.js';
import { takeBillingLock } from '../billing/governed-subscription.js';
import { PrismaService } from '../prisma/prisma.service.js';

import { CommercialApplyFailedError, recordApplyFailure } from './commercial-apply-records.js';
import { CommercialAuditRepository } from './commercial-audit.repository.js';
import { CommercialApplyRefusedError } from './commercial-approval-eligibility.js';
import {
  ADJUSTMENT_STEP,
  BillingAdjustmentFailure,
  type BillingAdjustmentOperation,
  BillingAdjustmentRefusedError,
  REFUND_AUDIT_EVENTS,
  REFUND_OUTCOME_UNCERTAIN,
  type RefundReconciliationOutcome,
  adjustmentAuditEvent,
  adjustmentOperationOf,
  discountCouponRef,
  refundCannotComplete,
  refundReconciliationOutcome,
} from './commercial-billing-adjustment.js';
import type { CommercialBillingAdjustmentRow } from './commercial-billing-adjustment.ledger.js';
import { COMMERCIAL_ACTIONS, type C4BillingAdjustmentAction, CommercialPayloadError, isBillingAdjustmentAction, validatePayload } from './commercial-change-request.js';
import {
  COMMERCIAL_CLOCK,
  type CommercialActor,
  type CommercialCallContext,
  type CommercialClock,
  CommercialChangeRequestError,
  type CommercialChangeRequestRow,
  CommercialChangeRequestService,
} from './commercial-change-request.service.js';
import { CommercialOperatorRepository } from './commercial-operator.repository.js';
import { RefundRemainderGate, RefundRemainderRefusedError, refundBindingOf } from './refund-remainder.gate.js';
import { evaluateRefundExecution, refundGateDetail } from './refund-execution-gate.js';

// CCP-C4 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.2 row C4, §10; Conversion Rule C-22, C-23;
// Charter Amendment A1-Apply-Deadline AD-2…AD-8) — the requester-only apply of an APPROVED credit,
// discount or refund, and its read. NOT DELIVERED until the refund policy (legal) is verified.
//
// Authority (TD-A6-3 narrowed by TD-B2-3; AD-8): REQUESTER-ONLY — a user principal holding the
// requester scope (`platform:billing:request`) who is the request's `requested_by`; then the apply
// deadline of the snapshotted policy (AD-7, lazily), then the NC-5 re-check of every approval under the
// snapshotted chain (assertApplyEligible) in the apply transaction. Approvers gain no apply authority.
//
// CCP-DG (Charter Amendment A2 RX-5…RX-9) — the refund dual gate: a REFUND apply (the initial apply
// and the re-arm of a FAILED command) needs gate 1 (CCP_REFUND_EXECUTION_ENABLED=1, else
// REFUND_EXECUTION_NOT_RELEASED) AND gate 2 (the ACTIVE and the snapshotted policy both enable refunds
// with the same refund-policy identity, and the payload names it; else REFUND_POLICY_NOT_APPROVED).
// Checked before anything else (nothing changes; one audit row; zero provider calls), then again inside
// the apply transaction just before the command is created or re-armed. The dispatcher checks both once
// more immediately before the provider write. The resolution (resolveRefund) is never gated (RX-10).
//
// ONE local transaction under the shared billing lock: APPROVED → APPLYING and the C1 durable command
// (the outbox). The request COMMITS IN APPLYING (pending-provider, C-23). No provider call here: the
// dispatcher calls Stripe with no transaction open, and the request becomes APPLIED only in the
// transaction that applies the provider-confirmed effect (verified webhook or re-fetch;
// CommercialBillingAdjustmentLedger). A failed pre-command check rolls back; a separate transaction
// records APPLY_FAILED (retryable). A FAILED command keeps the request APPLYING; the requester's next
// apply RE-ARMS that same command (same derived idempotency key): never a second command, so never a
// second money movement.

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];
const TX_OPTIONS = { timeout: 15_000, maxWait: 10_000 } as const;
const SUBJECT = (id: string): string => `commercial_change_request:${id}`;

/** The adjustment as an operator reads it (pending-provider shown until the provider confirms, C-23). */
export type BillingAdjustmentStatus =
  | 'NOT_APPLIED' // DRAFT / PENDING_APPROVAL / APPROVED / REJECTED / EXPIRED / WITHDRAWN / APPLY_EXPIRED
  | 'APPLY_FAILED'
  | 'PENDING_PROVIDER' // APPLYING: the command is queued, sent or awaiting the provider-confirmed effect
  | 'COMMAND_FAILED' // APPLYING: the command FAILED (visible; the requester's apply re-arms it)
  | 'APPLIED' // the provider-confirmed effect is recorded
  | 'RESOLVED_NOT_EXECUTED'; // CCP-C4-R: a REFUND proven not executed, resolved by its requester (WITHDRAWN)

export interface BillingAdjustmentView {
  request: CommercialChangeRequestRow;
  operation: BillingAdjustmentOperation | null;
  status: BillingAdjustmentStatus;
  /** C-23: true while a Stripe-owned operation of this request is not provider-confirmed. */
  pending_provider: boolean;
  /** CCP-DG: true for a REFUND while either gate (switch, approved refund policy) refuses new execution. */
  refund_execution_disabled: boolean;
  commands: BillingCommandRow[];
  adjustment: CommercialBillingAdjustmentRow | null;
}

export interface BillingAdjustmentApplyResult extends BillingAdjustmentView {
  /** Nothing was written by this call (already APPLIED, or pending-provider with a live command). */
  replayed: boolean;
}

@Injectable()
export class CommercialBillingAdjustmentService {
  private readonly now: CommercialClock;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: CommercialAuditRepository,
    private readonly operators: CommercialOperatorRepository,
    private readonly changeRequests: CommercialChangeRequestService,
    private readonly commands: BillingCommandService,
    @Optional() @Inject(COMMERCIAL_CLOCK) clock?: CommercialClock,
    // CCP-C4-R — the refund resolution reconciles first (the authoritative provider read and the
    // in-transaction completion of a confirmed refund). Unbound: the resolution is refused (uncertain).
    @Optional() @Inject(SubscriptionLifecycleService) private readonly lifecycle?: SubscriptionLifecycleService,
    @Optional() @Inject(BILLING_PROVIDER_ADJUSTMENT_PORT) private readonly adjustmentPort?: BillingProviderAdjustmentPort,
    // CCP-C4-P — the refundable-remainder gate (unbound: a REFUND apply is refused UNVERIFIABLE).
    @Optional() @Inject(RefundRemainderGate) private readonly refundGate?: RefundRemainderGate,
  ) {
    this.now = clock ?? (() => new Date());
  }

  async apply(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<BillingAdjustmentApplyResult> {
    if (actor.actor_kind !== 'user') throw new CommercialChangeRequestError('NOT_HUMAN', 'only a user principal can apply a commercial change');
    const head = (await this.prisma.commercialChangeRequest.findUnique({ where: { id } })) as CommercialChangeRequestRow | null;
    if (head === null) throw new CommercialChangeRequestError('NOT_FOUND', 'change request not found', { id });
    if (!isBillingAdjustmentAction(head.action_type)) {
      throw new CommercialChangeRequestError('ACTION_NOT_APPLICABLE', `${head.action_type} is not applied by the billing-adjustment path`, { action_type: head.action_type });
    }
    const action = head.action_type;
    const scope = COMMERCIAL_ACTIONS[action].requester_scope as string;
    if (!actor.scopes.includes(scope)) throw new CommercialChangeRequestError('REQUESTER_SCOPE_MISSING', `applying ${action} requires ${scope}`, { missing_scopes: [scope] });
    // TD-B2-3 (narrowing TD-A6-3) / AD-8 — requester-only. Approvers gain no apply authority.
    if (actor.user_id !== head.requested_by) throw new CommercialChangeRequestError('NOT_REQUESTER', 'only the original requester may apply this change request');
    // CCP-DG (RX-5…RX-7) — the dual gate, before anything else: nothing is written but the refusal's
    // audit row, and nothing reaches the provider (not even the payment-picture read below).
    if (action === 'REFUND') {
      const gate = await evaluateRefundExecution(this.prisma, head);
      if (!gate.ok) {
        const e = new BillingAdjustmentRefusedError(gate.refusal, { state: head.state, ...refundGateDetail(gate) });
        await this.auditRefusal(actor, head, e, ctx);
        throw e;
      }
    }
    const tenant_id = head.tenant_id as string;
    const product_key = assertProductKey(head.product_key);
    // CCP-C4-P (RF-3…RF-5) — a REFUND about to apply re-reads the provider's payment picture first
    // (outside any transaction); the remainder is decided again under the billing lock below.
    let refundPicture: ProviderPaymentPicture | null = null;
    if (action === 'REFUND' && (head.state === 'APPROVED' || head.state === 'APPLY_FAILED')) {
      try {
        if (this.refundGate === undefined) throw new RefundRemainderRefusedError('REFUND_REMAINDER_UNVERIFIABLE', { basis: 'gate_not_bound' });
        refundPicture = await this.refundGate.readPicture(String((head.payload as Record<string, unknown>)['provider_invoice_ref']));
      } catch (e) {
        if (!(e instanceof RefundRemainderRefusedError)) throw e;
        const r = new BillingAdjustmentRefusedError(e.refusal, e.detail);
        await this.auditRefusal(actor, head, r, ctx);
        throw r;
      }
    }

    const after = { replayed: false, expired_now: false };
    try {
      await this.prisma.$transaction(async (tx) => {
        await takeBillingLock(tx, tenant_id);
        await tx.$executeRawUnsafe(`SELECT 1 FROM subscription."CommercialChangeRequest" WHERE id = $1::uuid FOR UPDATE`, id);
        const req = (await tx.commercialChangeRequest.findUniqueOrThrow({ where: { id } })) as CommercialChangeRequestRow;
        if (req.state === 'APPLIED') {
          after.replayed = true;
          return;
        }
        if (req.state === 'APPLYING') {
          // Pending-provider (C-23). A FAILED command (provider refusal, retries exhausted) is re-armed
          // — the SAME command and idempotency key, never a second one; otherwise nothing to do.
          after.replayed = true;
          const cmds = await tx.billingProviderCommand.findMany({ where: { change_request_id: id } });
          const failed = cmds.filter((c) => c.state === 'FAILED');
          if (failed.length > 0 && failed.length === cmds.length) {
            // CCP-DG (RX-5…RX-7) — again immediately before a permitted re-arm, in this transaction.
            if (action === 'REFUND') await this.assertRefundGate(tx, req);
            const now = this.now();
            for (const c of failed) {
              const n = await tx.billingProviderCommand.updateMany({ where: { id: c.id, state: 'FAILED' }, data: { state: 'PENDING', next_attempt_at: null, lease_until: null, updated_at: now } });
              if (n.count !== 1) throw new CommercialChangeRequestError('STATE_INVALID', 'the provider command changed concurrently', { command_id: c.id });
            }
            const append = await this.appender(tx, actor, req, tenant_id, ctx);
            await append(adjustmentAuditEvent(req.action_type, 'REARMED'), SUBJECT(id), { attempt: req.apply_attempts, command_ids: failed.map((c) => c.id), failures: failed.map((c) => c.last_error_code) });
            after.replayed = false;
          }
          return;
        }
        // Charter Amendment A1 (AD-3, AD-4, AD-7) — the apply deadline, before anything else (never
        // reached from APPLYING): an APPLY_EXPIRED request is refused; an APPROVED / APPLY_FAILED one at
        // or past its deadline becomes APPLY_EXPIRED now (its one APPLY_EXPIRED event is the record).
        if (req.state === 'APPLY_EXPIRED') throw new BillingAdjustmentRefusedError('APPLY_EXPIRED', { state: req.state });
        if (await this.changeRequests.expireApplyIfDue(tx, req, this.now(), ctx)) {
          after.expired_now = true;
          return;
        }
        // NC-5 — refuses NOT_APPROVED (any state but APPROVED / APPLY_FAILED), lost eligibility and
        // broken integrity, before anything is written.
        await this.changeRequests.assertApplyEligible(id, ctx.platform_tenant_id, tx);
        if (action === 'REFUND') {
          // The picture may predate an APPLY_FAILED → retry; a REFUND that reached here without one refuses.
          if (refundPicture === null || this.refundGate === undefined) throw new BillingAdjustmentRefusedError('REFUND_REMAINDER_UNVERIFIABLE', { basis: 'no_picture' });
          try {
            await this.refundGate.assertInTx(tx, refundPicture, refundBindingOf(tenant_id, product_key, req.payload as Record<string, unknown>, id));
          } catch (e) {
            if (e instanceof RefundRemainderRefusedError) throw new BillingAdjustmentRefusedError(e.refusal, e.detail);
            throw e;
          }
          // CCP-DG (RX-5…RX-7) — again just before the command is created (a policy activated since the
          // entry check is seen here; the dispatcher checks once more before the provider write).
          await this.assertRefundGate(tx, req);
        }
        const now = this.now();
        const attempt = req.apply_attempts + 1;
        await tx.commercialChangeRequest.update({ where: { id }, data: { state: 'APPLYING', apply_attempts: attempt, updated_at: now } });
        await this.requestProviderAdjustment(tx, { ...req, state: 'APPLYING', apply_attempts: attempt }, action, tenant_id, product_key, actor, ctx, now);
      }, TX_OPTIONS);
    } catch (e) {
      if (e instanceof CommercialApplyRefusedError || e instanceof CommercialChangeRequestError || e instanceof BillingAdjustmentRefusedError) {
        await this.auditRefusal(actor, head, e, ctx);
        throw e;
      }
      const failure = e instanceof BillingAdjustmentFailure ? e : new BillingAdjustmentFailure('UNEXPECTED', { error: String((e as Error)?.message ?? e).slice(0, 300) });
      throw await this.recordFailure(actor, id, tenant_id, failure, ctx);
    }
    if (after.expired_now) throw new BillingAdjustmentRefusedError('APPLY_EXPIRED', { state: 'APPLY_EXPIRED', expired_by_this_attempt: true });
    return { ...(await this.view(id)), replayed: after.replayed };
  }

  /**
   * Every check that can be taken before the provider call, then the C1 command in THIS transaction
   * (outbox; C-22). Throws BillingAdjustmentFailure (rolled back; recorded APPLY_FAILED).
   */
  private async requestProviderAdjustment(
    tx: Tx,
    req: CommercialChangeRequestRow,
    action: C4BillingAdjustmentAction,
    tenant_id: string,
    product_key: BillableProductKey,
    actor: CommercialActor,
    ctx: CommercialCallContext,
    now: Date,
  ): Promise<void> {
    let p: Record<string, unknown>;
    try {
      p = validatePayload(action, req.payload);
    } catch (e) {
      if (e instanceof CommercialPayloadError) throw new BillingAdjustmentFailure('INVALID_PAYLOAD', { errors: e.errors });
      throw e;
    }
    // C4-D7 — the tenant × product's open self-service (Stripe-owned) base row. A governed (MANUAL /
    // contract) row is never a C4 target (contract invoicing is gated, PBD §10).
    const row = await tx.tenantSubscription.findFirst({ where: openBaseSubscription(tenant_id, product_key) });
    if (row === null) throw new BillingAdjustmentFailure('TARGET_NOT_FOUND', { basis: 'no open subscription of this product' });
    if (typeof p['subscription_id'] === 'string' && p['subscription_id'] !== row.id) throw new BillingAdjustmentFailure('TARGET_STALE', { subscription_id: p['subscription_id'], open_subscription_id: row.id });
    if (row.source !== 'SELF_SERVICE' || row.billing_subscription_ref === null || row.billing_account_ref === null || row.composition_role !== BASE_COMPOSITION) {
      throw new BillingAdjustmentFailure('TARGET_NOT_SELF_SERVICE', { subscription_id: row.id, source: row.source });
    }
    const operation = adjustmentOperationOf(action, p);
    let coupon_ref: string | null = action === 'DISCOUNT' ? discountCouponRef(req.id) : null;
    // C4-D9 — a compensation reverses exactly one APPLIED request of the same kind, tenant and product.
    if (operation === 'CREDIT_REVERSE' || operation === 'DISCOUNT_REMOVE') {
      const orig_id = p['compensates_change_request_id'] as string;
      const orig = (await tx.commercialChangeRequest.findUnique({ where: { id: orig_id } })) as CommercialChangeRequestRow | null;
      if (orig === null || orig.action_type !== action || orig.state !== 'APPLIED' || orig.tenant_id !== tenant_id || orig.product_key !== product_key) {
        throw new BillingAdjustmentFailure('COMPENSATION_TARGET_INVALID', { compensates_change_request_id: orig_id });
      }
      const op = (orig.payload ?? {}) as Record<string, unknown>;
      if (typeof op['compensates_change_request_id'] === 'string') throw new BillingAdjustmentFailure('COMPENSATION_TARGET_INVALID', { compensates_change_request_id: orig_id, reason: 'a compensation is not compensated' });
      const same = action === 'CREDIT' ? op['amount_minor'] === p['amount_minor'] && op['currency'] === p['currency'] : op['discount_bps'] === p['discount_bps'];
      if (!same) throw new BillingAdjustmentFailure('COMPENSATION_MISMATCH', { compensates_change_request_id: orig_id });
      const done = await tx.commercialBillingAdjustment.findUnique({ where: { compensates_change_request_id: orig_id } });
      if (done !== null) throw new BillingAdjustmentFailure('ALREADY_COMPENSATED', { compensates_change_request_id: orig_id, by: done.change_request_id });
      const origAdj = await tx.commercialBillingAdjustment.findUnique({ where: { change_request_id: orig_id } });
      if (origAdj === null || origAdj.subscription_id !== row.id) throw new BillingAdjustmentFailure('COMPENSATION_TARGET_INVALID', { compensates_change_request_id: orig_id, reason: 'the original acted on another subscription' });
      if (operation === 'DISCOUNT_REMOVE') coupon_ref = discountCouponRef(orig_id);
    }
    const subscription_id = row.id;
    const { target_ref, params } = ((): { target_ref: string; params: AdjustmentCommandParams } => {
      switch (operation) {
        case 'CREDIT_GRANT':
        case 'CREDIT_REVERSE':
          return { target_ref: row.billing_account_ref as string, params: { subscription_id, amount_minor: p['amount_minor'] as number, currency: p['currency'] as string } };
        case 'DISCOUNT_APPLY':
          return { target_ref: row.billing_subscription_ref as string, params: { subscription_id, discount_bps: p['discount_bps'] as number, coupon_ref: coupon_ref as string } };
        case 'DISCOUNT_REMOVE':
          return { target_ref: row.billing_subscription_ref as string, params: { subscription_id, coupon_ref: coupon_ref as string } };
        case 'REFUND_CREATE':
          return { target_ref: p['provider_invoice_ref'] as string, params: { subscription_id, amount_minor: p['amount_minor'] as number, currency: p['currency'] as string, account_ref: row.billing_account_ref as string } };
      }
    })();
    // C-22 — the durable command, in this transaction (outbox); dispatched outside any transaction.
    const { command } = await this.commands.enqueue({ change_request_id: req.id, step: ADJUSTMENT_STEP[operation], command_kind: operation, tenant_id, product_key, target_ref, params, created_by: actor.user_id, at: now }, tx);
    const append = await this.appender(tx, actor, req, tenant_id, ctx);
    // No amount in the audit body (Finance amount interim); the request payload is the record.
    await append(adjustmentAuditEvent(req.action_type, 'PENDING_PROVIDER'), SUBJECT(req.id), {
      attempt: req.apply_attempts,
      operation,
      command_id: command.id,
      idempotency_key: command.idempotency_key,
      subscription_id,
      ...(typeof p['compensates_change_request_id'] === 'string' ? { compensates_change_request_id: p['compensates_change_request_id'] } : {}),
    });
  }

  // ---- CCP-C4-R: the governed terminal resolution of an unconfirmed REFUND (TD-C4-12) ----------

  /**
   * The requester (revalidated: user principal, requester scope, actor = requested_by) closes an
   * APPLYING REFUND whose refund is proven NOT to exist or to be unable to complete. Reconcile first:
   *   1. outside any transaction, an authoritative provider read per command (by its object ref, else
   *      by the command id = idempotency identity in the provider metadata);
   *   2. CONFIRMED → the request is completed APPLIED through the normal confirmation (never withdrawn);
   *      PENDING / PARTIAL / a failed read / a send in flight → REFUND_OUTCOME_UNCERTAIN: nothing changes,
   *      the request and its slot are held;
   *   3. every command NOT_FOUND or FAILED_AT_PROVIDER → in ONE transaction under the billing lock and
   *      the request row lock, fenced on every command's (state, attempts, updated_at) as read in step 1
   *      (a dispatch, re-arm or confirmation in between refuses as uncertain): one
   *      COMMERCIAL_REFUND_RESOLVED_NOT_EXECUTED audit event, then APPLYING → WITHDRAWN (terminal). The
   *      slot is released only when that commits; signatures, payload and failure evidence are kept.
   * The command rows stay as evidence; a dispatcher that later finds one refuses it (request not
   * APPLYING) before any provider call. Applies to REFUND only.
   */
  async resolveRefund(actor: CommercialActor, id: string, ctx: CommercialCallContext): Promise<BillingAdjustmentView & { resolution: 'RESOLVED_NOT_EXECUTED' | 'CONFIRMED'; outcomes: RefundReconciliationOutcome[] }> {
    if (actor.actor_kind !== 'user') throw new CommercialChangeRequestError('NOT_HUMAN', 'only a user principal can resolve a commercial change');
    const head = (await this.prisma.commercialChangeRequest.findUnique({ where: { id } })) as CommercialChangeRequestRow | null;
    if (head === null) throw new CommercialChangeRequestError('NOT_FOUND', 'change request not found', { id });
    if (head.action_type !== 'REFUND') throw new CommercialChangeRequestError('ACTION_NOT_APPLICABLE', `${head.action_type} is not resolved by the refund resolution`, { action_type: head.action_type });
    const scope = COMMERCIAL_ACTIONS.REFUND.requester_scope as string;
    if (!actor.scopes.includes(scope)) throw new CommercialChangeRequestError('REQUESTER_SCOPE_MISSING', `resolving REFUND requires ${scope}`, { missing_scopes: [scope] });
    if (actor.user_id !== head.requested_by) throw new CommercialChangeRequestError('NOT_REQUESTER', 'only the original requester may resolve this change request');
    const refuse = async (reason: typeof REFUND_OUTCOME_UNCERTAIN | 'NOT_RESOLVABLE', detail: Record<string, unknown>): Promise<never> => {
      const e = new BillingAdjustmentRefusedError(reason, detail);
      await this.auditRefusal(actor, head, e, ctx);
      throw e;
    };
    if (head.state !== 'APPLYING') return refuse('NOT_RESOLVABLE', { state: head.state });
    if (this.lifecycle === undefined || this.adjustmentPort === undefined || !this.adjustmentPort.isConfigured()) return refuse(REFUND_OUTCOME_UNCERTAIN, { basis: 'provider_not_configured' });
    const product_key = assertProductKey(head.product_key);
    const amount = Number((head.payload as Record<string, unknown>)['amount_minor']);
    const cmds = (await this.prisma.billingProviderCommand.findMany({ where: { change_request_id: id }, orderBy: [{ created_at: 'asc' }, { id: 'asc' }] })).filter((c) => isAdjustmentCommandKind(c.command_kind));
    const now = this.now();
    if (cmds.length === 0) return refuse(REFUND_OUTCOME_UNCERTAIN, { basis: 'no_command' });
    if (cmds.some((c) => c.state === 'DISPATCHING')) return refuse(REFUND_OUTCOME_UNCERTAIN, { basis: 'dispatch_in_flight' });
    // 1. Reconcile first: the authoritative provider read, outside any transaction.
    const outcomes: RefundReconciliationOutcome[] = [];
    for (const c of cmds) {
      try {
        const effect = await this.adjustmentPort.readAdjustmentEffect(adjustmentRequestOf(c), c.provider_object_ref);
        if (effect.tenant_id !== null && effect.tenant_id !== c.tenant_id) return refuse(REFUND_OUTCOME_UNCERTAIN, { basis: 'tenant_mismatch', command_id: c.id });
        outcomes.push(refundReconciliationOutcome(effect, amount));
      } catch (e) {
        if (e instanceof BillingAdjustmentRefusedError) throw e;
        return refuse(REFUND_OUTCOME_UNCERTAIN, { basis: 'provider_read_failed', command_id: c.id, error: String((e as Error)?.message ?? e).slice(0, 200) });
      }
    }
    // 2. A confirmed refund is recorded APPLIED (with its adjustment), never withdrawn.
    if (outcomes.includes('CONFIRMED')) {
      for (const c of cmds) await this.lifecycle.syncAdjustmentCommand(c.id, product_key, now, REFETCH_CONFIRMATION);
      const v = await this.view(id);
      if (v.request.state === 'APPLIED') return { ...v, resolution: 'CONFIRMED', outcomes };
      return refuse(REFUND_OUTCOME_UNCERTAIN, { basis: 'confirmation_not_recorded', outcomes });
    }
    if (!outcomes.every(refundCannotComplete)) return refuse(REFUND_OUTCOME_UNCERTAIN, { outcomes });
    // 3. Proven: no refund exists or can still complete. Fenced, one transaction, one audit event.
    const fence = new Map(cmds.map((c) => [c.id, `${c.state}|${c.attempts}|${c.updated_at.toISOString()}`]));
    try {
      await this.prisma.$transaction(async (tx) => {
        await takeBillingLock(tx, head.tenant_id as string);
        await tx.$executeRawUnsafe(`SELECT 1 FROM subscription."CommercialChangeRequest" WHERE id = $1::uuid FOR UPDATE`, id);
        const req = (await tx.commercialChangeRequest.findUniqueOrThrow({ where: { id } })) as CommercialChangeRequestRow;
        if (req.state !== 'APPLYING') throw new BillingAdjustmentRefusedError('NOT_RESOLVABLE', { state: req.state });
        const again = await tx.$queryRawUnsafe<Array<{ id: string; state: string; attempts: number; updated_at: Date }>>(
          `SELECT id::text, state, attempts, updated_at FROM subscription."BillingProviderCommand" WHERE change_request_id = $1::uuid FOR UPDATE`,
          id,
        );
        const moved = again.length !== cmds.length || again.some((c) => fence.get(c.id) !== `${c.state}|${c.attempts}|${c.updated_at.toISOString()}`);
        if (moved) throw new BillingAdjustmentRefusedError(REFUND_OUTCOME_UNCERTAIN, { basis: 'command_changed_since_reconciliation' });
        const role_keys = (await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id)).role_keys;
        await this.audit.append(
          {
            actor: { id: actor.user_id, type: 'user', role_keys },
            event_type: REFUND_AUDIT_EVENTS.RESOLVED_NOT_EXECUTED,
            tenant_id: req.tenant_id,
            subject: SUBJECT(id),
            change_request_id: id,
            policy_version_id: req.policy_version_id,
            payload: {
              action_type: 'REFUND',
              product_key: req.product_key,
              attempt: req.apply_attempts,
              outcomes,
              commands: cmds.map((c) => ({ command_id: c.id, idempotency_key: c.idempotency_key, state: c.state, provider_object_ref: c.provider_object_ref, last_error_code: c.last_error_code })),
              resolved_at: now.toISOString(),
            },
            correlation_id: ctx.correlation_id,
          },
          tx,
        );
        await tx.commercialChangeRequest.update({ where: { id }, data: { state: 'WITHDRAWN', withdrawn_at: now, updated_at: now } });
      }, TX_OPTIONS);
    } catch (e) {
      if (e instanceof BillingAdjustmentRefusedError) return refuse(e.reason as typeof REFUND_OUTCOME_UNCERTAIN | 'NOT_RESOLVABLE', e.detail);
      throw e;
    }
    return { ...(await this.view(id)), resolution: 'RESOLVED_NOT_EXECUTED', outcomes };
  }

  // ---- reads ----------------------------------------------------------------------------

  async view(id: string): Promise<BillingAdjustmentView> {
    const request = (await this.prisma.commercialChangeRequest.findUnique({ where: { id } })) as CommercialChangeRequestRow | null;
    if (request === null) throw new CommercialChangeRequestError('NOT_FOUND', 'change request not found', { id });
    if (!isBillingAdjustmentAction(request.action_type)) {
      throw new CommercialChangeRequestError('ACTION_NOT_APPLICABLE', `${request.action_type} is not a billing adjustment`, { action_type: request.action_type });
    }
    const commands = (await this.commands.forChangeRequest(id)).filter((c) => isAdjustmentCommandKind(c.command_kind));
    const adj = await this.prisma.commercialBillingAdjustment.findUnique({ where: { change_request_id: id } });
    const adjustment: CommercialBillingAdjustmentRow | null = adj === null ? null : { ...adj, amount_minor: adj.amount_minor === null ? null : Number(adj.amount_minor) };
    const pending_provider = commands.some((c) => (BILLING_COMMAND_UNCONFIRMED_STATES as readonly string[]).includes(c.state as BillingCommandState));
    let operation: BillingAdjustmentOperation | null = null;
    try {
      operation = adjustmentOperationOf(request.action_type, validatePayload(request.action_type, request.payload));
    } catch {
      operation = null;
    }
    let status: BillingAdjustmentStatus;
    if (request.state === 'APPLIED') status = 'APPLIED';
    else if (request.state === 'APPLY_FAILED') status = 'APPLY_FAILED';
    else if (request.state === 'APPLYING') status = commands.length > 0 && commands.every((c) => c.state === 'FAILED') ? 'COMMAND_FAILED' : 'PENDING_PROVIDER';
    else if (request.state === 'WITHDRAWN' && commands.length > 0) status = 'RESOLVED_NOT_EXECUTED';
    else status = 'NOT_APPLIED';
    // CCP-DG — true for a REFUND while either gate refuses new execution (a read; nothing is gated by it).
    const refund_execution_disabled = request.action_type === 'REFUND' && !(await evaluateRefundExecution(this.prisma, request)).ok;
    return { request, operation, status, pending_provider, refund_execution_disabled, commands, adjustment };
  }

  /** CCP-DG — the dual gate inside the apply transaction (throws the refusal; the caller audits it). */
  private async assertRefundGate(tx: Tx, req: CommercialChangeRequestRow): Promise<void> {
    const gate = await evaluateRefundExecution(tx, req);
    if (!gate.ok) throw new BillingAdjustmentRefusedError(gate.refusal, { state: req.state, ...refundGateDetail(gate) });
  }

  // ---- audit helpers, failure and refusal records (separate transactions) -------------------

  private async appender(tx: Tx, actor: CommercialActor, req: CommercialChangeRequestRow, tenant_id: string, ctx: CommercialCallContext) {
    const role_keys = (await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id)).role_keys;
    return (event_type: string, subject: string, body: Record<string, unknown>) =>
      this.audit.append(
        {
          actor: { id: actor.user_id, type: 'user', role_keys },
          event_type,
          tenant_id,
          subject,
          change_request_id: req.id,
          policy_version_id: req.policy_version_id,
          payload: { action_type: req.action_type, product_key: req.product_key, ...body },
          correlation_id: ctx.correlation_id,
        },
        tx,
      );
  }

  /**
   * Merge train (TD-C4R-5 (2), C4 × ACC-1): the ONE shared APPLY_FAILED record. CCP-ACC-1 split it into
   * recordApplyFailureInTx (the record inside a caller's transaction) and this wrapper (its own
   * transaction, billing lock then request lock, the same order as before). C4's private copy of the
   * same steps (APPROVED | APPLY_FAILED → APPLYING (attempt + 1) → APPLY_FAILED, one audit row,
   * UNRECORDED when it cannot be written) is replaced by it; the audit row now also carries the
   * shared `explanation`.
   */
  private async recordFailure(actor: CommercialActor, id: string, tenant_id: string, failure: BillingAdjustmentFailure, ctx: CommercialCallContext): Promise<Error> {
    return recordApplyFailure({ prisma: this.prisma, audit: this.audit, operators: this.operators, now: this.now }, actor, id, tenant_id, failure, ctx);
  }

  private async auditRefusal(
    actor: CommercialActor,
    req: CommercialChangeRequestRow,
    e: CommercialApplyRefusedError | CommercialChangeRequestError | BillingAdjustmentRefusedError,
    ctx: CommercialCallContext,
  ): Promise<void> {
    const refusal = e instanceof CommercialChangeRequestError ? e.code : e.reason;
    const detail = e instanceof CommercialChangeRequestError ? e.details : e.detail;
    try {
      await this.prisma.$transaction(async (tx) => {
        const role_keys = (await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id)).role_keys;
        await this.audit.append(
          {
            actor: { id: actor.user_id, type: 'user', role_keys },
            event_type: 'COMMERCIAL_CHANGE_REQUEST_APPLY_REFUSED',
            tenant_id: req.tenant_id,
            subject: SUBJECT(req.id),
            change_request_id: req.id,
            policy_version_id: req.policy_version_id,
            payload: { action_type: req.action_type, refusal, detail },
            correlation_id: ctx.correlation_id,
          },
          tx,
        );
      });
    } catch {
      // The refusal stands even if its audit row cannot be written.
    }
  }
}
