
import {
  CommercialApplyRefusedError,
  COMMERCIAL_ACTIONS,
  type CommercialActionType,
  type CommercialActor,
  type CommercialCallContext,
  CommercialChangeRequestError,
  type CommercialChangeRequestRow,
  explanationOf,
  ApplyFailure,
  CommercialApplyFailedError,
} from '@aramo/commerce-contracts';

import type { PrismaService } from '../prisma/prisma.service.js';
import { takeBillingLock } from '../billing/governed-subscription.js';
import { POLICY_LOCK_SQL } from '../commerce-sql.js';

import type { CommercialOperatorRepository } from './commercial-operator.repository.js';
import type { CommercialAuditRepository } from './commercial-audit.repository.js';


// CCP-A6-R (Architect dispositions on A6, 2026-10-25: TD-A6-3 approved; "all refusals: a stable
// typed code, an operator-facing explanation, an audit row, test coverage, and no partial state")
// — the shared refusal and failure records of every governed apply (the CCP-A6 subscription /
// entitlement apply and the CCP-B2-backend catalog apply).
//
//   refusal  the request may not be applied by this actor now (authority, state, approvals,
//            integrity). Nothing changes; ONE COMMERCIAL_CHANGE_REQUEST_APPLY_REFUSED audit row.
//   failure  the apply ran and a guard refused its substance, or it faulted. The apply transaction
//            rolled back in full; a separate transaction moves the request to APPLY_FAILED (the
//            attempt counted) with ONE COMMERCIAL_CHANGE_REQUEST_APPLY_FAILED audit row. Retryable.

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

const SUBJECT = (id: string): string => `commercial_change_request:${id}`;

/** TD-A6-3 — the requester's CURRENT authority, read live from the RBAC rows in the apply transaction. */
export async function assertRequesterStillAuthorized(tx: Tx, operators: CommercialOperatorRepository, platform_tenant_id: string, user_id: string, scope: string): Promise<void> {
  const live = await operators.readOperator(tx, platform_tenant_id, user_id, true);
  if (!live.scopes.includes(scope)) {
    throw new CommercialChangeRequestError('REQUESTER_NO_LONGER_AUTHORIZED', explanationOf('REQUESTER_NO_LONGER_AUTHORIZED'), { required_scope: scope, live_role_keys: live.role_keys });
  }
}

/**
 * Charter Amendment A1 (Apply deadline, LOCKED 2026-10-25; AD-4, AD-7) — the apply-time deadline
 * gate, run inside the apply transaction right after the request row is locked:
 *   - an APPLY_EXPIRED request is refused APPLY_EXPIRED (an audited refusal);
 *   - an APPROVED / APPLY_FAILED request at or past its deadline is expired NOW (its one
 *     COMMERCIAL_CHANGE_REQUEST_APPLY_EXPIRED event is the record) and the caller commits that and
 *     then refuses APPLY_EXPIRED without a second audit row.
 * Returns 'EXPIRED_NOW' or 'OPEN'.
 */
export async function applyDeadlineGate(
  tx: Tx,
  changeRequests: { expireApplyIfDue: (tx: Tx, req: CommercialChangeRequestRow, now: Date, ctx: CommercialCallContext) => Promise<boolean> },
  req: CommercialChangeRequestRow,
  now: Date,
  ctx: CommercialCallContext,
): Promise<'EXPIRED_NOW' | 'OPEN'> {
  if (req.state === 'APPLY_EXPIRED') throw new CommercialChangeRequestError('APPLY_EXPIRED', explanationOf('APPLY_EXPIRED'), { state: req.state });
  return (await changeRequests.expireApplyIfDue(tx, req, now, ctx)) ? 'EXPIRED_NOW' : 'OPEN';
}

/** ONE audit row for a refused apply; nothing else is written. */
export async function auditApplyRefusal(
  deps: { prisma: PrismaService; audit: CommercialAuditRepository; operators: CommercialOperatorRepository },
  actor: CommercialActor,
  req: CommercialChangeRequestRow,
  e: CommercialApplyRefusedError | CommercialChangeRequestError,
  ctx: CommercialCallContext,
): Promise<void> {
  const refusal = e instanceof CommercialApplyRefusedError ? e.reason : e.code;
  const detail = e instanceof CommercialApplyRefusedError ? e.detail : e.details;
  try {
    await deps.prisma.$transaction(async (tx) => {
      const role_keys = (await deps.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id)).role_keys;
      await deps.audit.append(
        {
          actor: { id: actor.user_id, type: 'user', role_keys },
          event_type: 'COMMERCIAL_CHANGE_REQUEST_APPLY_REFUSED',
          tenant_id: req.tenant_id,
          subject: SUBJECT(req.id),
          change_request_id: req.id,
          policy_version_id: req.policy_version_id,
          payload: { action_type: req.action_type, refusal, explanation: explanationOf(refusal), detail, actor_kind: actor.actor_kind },
          correlation_id: ctx.correlation_id,
        },
        tx,
      );
    });
  } catch {
    // The refusal stands even if its audit row cannot be written.
  }
}

/**
 * The APPLY_FAILED record INSIDE the caller's transaction (CCP-ACC-1: the policy apply records its
 * failure in the apply transaction itself, after ROLLBACK TO SAVEPOINT, so its locks are held
 * from the attempt to the committed failure record). The request row must already be locked.
 * APPROVED | APPLY_FAILED → APPLYING (attempt + 1) → APPLY_FAILED plus ONE APPLY_FAILED audit row.
 * Any other state: nothing changes; with `evidence_when_unchanged` the APPLY_FAILED audit row is
 * still written (state_unchanged: true), so a failure is never left without its record.
 */
export async function recordApplyFailureInTx(
  tx: Tx,
  deps: { audit: CommercialAuditRepository; operators: CommercialOperatorRepository; now: () => Date },
  actor: CommercialActor,
  id: string,
  failure: ApplyFailure,
  ctx: CommercialCallContext,
  opts: { evidence_when_unchanged?: boolean } = {},
): Promise<CommercialApplyFailedError> {
  const req = (await tx.commercialChangeRequest.findUniqueOrThrow({ where: { id } })) as CommercialChangeRequestRow;
  const applyable = req.state === 'APPROVED' || req.state === 'APPLY_FAILED';
  if (!applyable && opts.evidence_when_unchanged !== true) return new CommercialApplyFailedError(failure.code, req.apply_attempts, failure.detail, req.state);
  const now = deps.now();
  const attempt = applyable ? req.apply_attempts + 1 : req.apply_attempts;
  if (applyable) {
    await tx.commercialChangeRequest.update({ where: { id }, data: { state: 'APPLYING', apply_attempts: attempt, updated_at: now } });
    await tx.commercialChangeRequest.update({ where: { id }, data: { state: 'APPLY_FAILED', updated_at: now } });
  }
  const role_keys = (await deps.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id)).role_keys;
  await deps.audit.append(
    {
      actor: { id: actor.user_id, type: 'user', role_keys },
      event_type: 'COMMERCIAL_CHANGE_REQUEST_APPLY_FAILED',
      tenant_id: req.tenant_id,
      subject: SUBJECT(id),
      change_request_id: id,
      policy_version_id: req.policy_version_id,
      payload: {
        action_type: req.action_type,
        attempt,
        failure: failure.code,
        explanation: explanationOf(failure.code),
        detail: failure.detail,
        ...(applyable ? {} : { state_unchanged: true, request_state: req.state }),
      },
      correlation_id: ctx.correlation_id,
    },
    tx,
  );
  return new CommercialApplyFailedError(failure.code, attempt, failure.detail, applyable ? 'APPLY_FAILED' : req.state);
}

/** APPLY_FAILED in its own transaction (the apply transaction rolled back in full). */
export async function recordApplyFailure(
  deps: { prisma: PrismaService; audit: CommercialAuditRepository; operators: CommercialOperatorRepository; now: () => Date },
  actor: CommercialActor,
  id: string,
  billing_tenant_id: string | null,
  failure: ApplyFailure,
  ctx: CommercialCallContext,
  opts: { policy_lock?: boolean; evidence_when_unchanged?: boolean } = {},
): Promise<CommercialApplyFailedError> {
  try {
    return await deps.prisma.$transaction(
      async (tx) => {
        if (billing_tenant_id !== null) await takeBillingLock(tx, billing_tenant_id);
        if (opts.policy_lock === true) await tx.$executeRawUnsafe(POLICY_LOCK_SQL);
        await tx.$executeRawUnsafe(`SELECT 1 FROM subscription."CommercialChangeRequest" WHERE id = $1::uuid FOR UPDATE`, id);
        return recordApplyFailureInTx(tx, deps, actor, id, failure, ctx, opts);
      },
      { timeout: 15_000, maxWait: 10_000 },
    );
  } catch {
    // The failure could not be recorded: report the original failure (nothing was applied).
    return new CommercialApplyFailedError(failure.code, 0, failure.detail, 'UNRECORDED');
  }
}
