import { Inject, Injectable, Optional } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  BASE_COMPOSITION,
  isProductKey,
  type CommercialApplyResult,
  COMMERCIAL_OPEN_STATES,
  boundedExceptionChain,
  payloadChecksum,
  validatePayload,
  COMMERCIAL_CLOCK,
  type CommercialActor,
  type CommercialCallContext,
  type CommercialClock,
  CommercialChangeRequestError,
  type CommercialChangeRequestRow,
  type CommercialPolicyContent,
  CommercialPolicyUnavailableError,
  type SupportExtensionDecision,
  decideSupportExtension,
  overlayCovers,
  SUPPORT_EXTENSION_SCOPE,
  SUPPORT_EXTENSION_INELIGIBLE,
  SUPPORT_EXTENSION_INELIGIBLE_EVENT,
  SupportExtensionRow,
  RequestSupportExtensionInput,
  SupportExtensionOverview,
  SupportExtensionOutcome,
} from '@aramo/commerce-contracts';

import { takeBillingLock } from '../billing/governed-subscription.js';
import { PrismaService } from '../prisma/prisma.service.js';

import { CommercialApplyService } from './commercial-apply.service.js';
import { CommercialAuditRepository } from './commercial-audit.repository.js';
import { CommercialChangeRequestService } from './commercial-change-request.service.js';
import { CommercialOperatorRepository } from './commercial-operator.repository.js';
import { CommercialPolicyRepository } from './commercial-policy.repository.js';



function clauseOf(c: CommercialPolicyContent): Record<string, number> {
  return {
    support_extension_max_days: c.support_extension_max_days,
    support_extension_frequency_window_days: c.support_extension_frequency_window_days,
    support_extension_cumulative_max_days: c.support_extension_cumulative_max_days,
    support_extension_cumulative_window_days: c.support_extension_cumulative_window_days,
  };
}

function recordOfInts(raw: unknown): Record<string, number> | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === 'number' && Number.isInteger(v)) out[k] = v;
  return out;
}

const SUBJECT = (id: string): string => `commercial_change_request:${id}`;
const TX_OPTIONS = { timeout: 15_000, maxWait: 10_000 } as const;

function isUniqueViolation(e: unknown, target: string): boolean {
  const err = e as { code?: string; meta?: unknown; message?: string };
  if (err?.code !== 'P2002' && !String(err?.message ?? '').includes('duplicate key')) return false;
  return (JSON.stringify(err.meta ?? {}) + String(err.message ?? '')).includes(target);
}

@Injectable()
export class SupportExtensionService {
  private readonly now: CommercialClock;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: CommercialAuditRepository,
    private readonly policies: CommercialPolicyRepository,
    private readonly operators: CommercialOperatorRepository,
    private readonly changeRequests: CommercialChangeRequestService,
    private readonly applier: CommercialApplyService,
    @Optional() @Inject(COMMERCIAL_CLOCK) clock?: CommercialClock,
  ) {
    this.now = clock ?? (() => new Date());
  }

  async request(actor: CommercialActor, input: RequestSupportExtensionInput, ctx: CommercialCallContext): Promise<SupportExtensionOutcome> {
    if (actor.actor_kind !== 'user') throw new CommercialChangeRequestError('NOT_HUMAN', 'only a user principal can request a support extension');
    if (!actor.scopes.includes(SUPPORT_EXTENSION_SCOPE)) {
      throw new CommercialChangeRequestError('REQUESTER_SCOPE_MISSING', `a support extension requires ${SUPPORT_EXTENSION_SCOPE}`, { missing_scopes: [SUPPORT_EXTENSION_SCOPE] });
    }
    if (!isProductKey(input.product_key)) throw new CommercialChangeRequestError('INVALID_INPUT', `unknown product_key ${input.product_key}`, { reason: 'unknown_product_key' });
    if (input.tenant_id === ctx.platform_tenant_id) throw new CommercialChangeRequestError('INVALID_INPUT', 'the platform tenant is not a commercial tenant', { reason: 'platform_tenant' });
    const payload = (() => {
      try {
        return validatePayload('SUPPORT_EXTENSION', { operation: 'EXTEND', subscription_id: input.subscription_id, requested_days: input.requested_days });
      } catch (e) {
        throw new CommercialChangeRequestError('INVALID_INPUT', (e as Error).message, { reason: 'invalid_payload', errors: (e as { errors?: unknown }).errors ?? [] });
      }
    })();
    const checksum = payloadChecksum(payload);

    const replay = await this.replayOf(actor, input, checksum);
    if (replay !== null) return replay;

    const policy = await this.policies.getActivePolicy();
    const tenant_id = input.tenant_id;
    const product_key = input.product_key;
    const decided: { value: SupportExtensionDecision | null; refused: boolean } = { value: null, refused: false };
    try {
      const applied = await this.prisma.$transaction(async (tx) => {
        await takeBillingLock(tx, tenant_id);
        // The same Q14 lock CommercialChangeRequestService.create takes (one open request per
        // tenant × product), so a concurrent create and this call serialize.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ccp:change_request:${tenant_id}:${product_key}`}, 0))`;
        // D-7(b) — the tenant's existence is org-service's (COMMERCIAL_ORG_DIRECTORY).
        if (!(await this.operators.orgDirectory().tenants([tenant_id])).has(tenant_id)) throw new CommercialChangeRequestError('TENANT_NOT_FOUND', 'tenant not found', { tenant_id });
        const now = this.now();
        await this.changeRequests.expireOpenFor(tx, tenant_id, product_key, now, ctx);
        const open = await tx.commercialChangeRequest.findFirst({ where: { tenant_id, product_key, state: { in: [...COMMERCIAL_OPEN_STATES] } }, select: { id: true, state: true } });
        if (open !== null) {
          throw new CommercialChangeRequestError('OPEN_REQUEST_EXISTS', 'an open change request already exists for this tenant and product', { open_request_id: open.id, open_state: open.state });
        }
        const row = await tx.tenantSubscription.findUnique({ where: { id: input.subscription_id } });
        if (row === null || row.tenant_id !== tenant_id || row.product_key !== product_key || row.ended_at !== null || row.composition_role !== BASE_COMPOSITION) {
          throw new CommercialChangeRequestError('INVALID_INPUT', 'the subscription is not the open base subscription of this tenant and product', { reason: 'subscription_not_open', subscription_id: input.subscription_id });
        }
        const prior = await tx.supportExtension.findMany({ where: { tenant_id, product_key }, select: { applied_at: true, days: true } });
        const requester = await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id);
        const decision = decideSupportExtension(policy.content, {
          requested_days: input.requested_days,
          now,
          prior,
          subscription_status: row.status,
          requester_attested: requester.attested,
        });
        decided.value = decision;
        if (!decision.eligible) {
          // CCP-R3 (TD-A8-3 refined): an eligibility refusal. ONE audit row, committed with this
          // transaction; nothing else is written. The caller is refused after the commit.
          await this.audit.append(
            {
              actor: { id: actor.user_id, type: 'user', role_keys: requester.role_keys },
              event_type: SUPPORT_EXTENSION_INELIGIBLE_EVENT,
              tenant_id,
              subject: `tenant_subscription:${row.id}`,
              change_request_id: null,
              policy_version_id: policy.version_id,
              payload: {
                action_type: 'SUPPORT_EXTENSION',
                refusal: SUPPORT_EXTENSION_INELIGIBLE,
                product_key,
                subscription_id: row.id,
                subscription_status: row.status,
                requested_days: input.requested_days,
                eligibility: decision.eligibility,
                applied: false,
                escalated: false,
              },
              correlation_id: ctx.correlation_id,
            },
            tx,
          );
          decided.refused = true;
          return null;
        }
        if (!decision.within_bounds) return null; // escalates below, outside this transaction

        const id = uuidv7();
        const basis = { ruling: 'DDR v1.2 §3.2(5) bounded support extension', clause: decision.clause, counters: decision.counters, policy_version_number: policy.version_number };
        const chain = boundedExceptionChain(basis);
        await tx.commercialChangeRequest.create({
          data: {
            id,
            action_type: 'SUPPORT_EXTENSION',
            kind: 'EXCEPTION',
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
            is_exception: true,
            tenant_id,
            subject: SUBJECT(id),
            change_request_id: id,
            policy_version_id: policy.version_id,
            payload: { action_type: 'SUPPORT_EXTENSION', kind: 'EXCEPTION', product_key, payload_checksum: checksum, policy_checksum: policy.checksum, chain_rule: chain.rule, chain_basis: basis, steps: [] },
            correlation_id: ctx.correlation_id,
          },
          tx,
        );
        const out = await this.applier.applyBoundedExceptionInTx(tx, actor, id, ctx, policy.content, { clause: decision.clause, counters: decision.counters });
        const extension = (await tx.supportExtension.findUniqueOrThrow({ where: { change_request_id: id } })) as SupportExtensionRow;
        return { out, extension };
      }, TX_OPTIONS);
      if (applied !== null) {
        return { outcome: 'APPLIED', replayed: false, request: applied.out.request, extension: applied.extension, application: applied.out.application, decision: decided.value };
      }
    } catch (e) {
      if (isUniqueViolation(e, 'idempotency_key')) {
        const again = await this.replayOf(actor, input, checksum);
        if (again !== null) return again;
      }
      if (isUniqueViolation(e, 'one_open_per_tenant_product')) {
        throw new CommercialChangeRequestError('OPEN_REQUEST_EXISTS', 'an open change request already exists for this tenant and product', {});
      }
      throw e;
    }
    if (decided.value === null) throw new Error('support extension: no decision was reached');
    if (decided.refused) {
      throw new CommercialChangeRequestError(SUPPORT_EXTENSION_INELIGIBLE, 'the support extension is not eligible; nothing was applied or escalated', {
        reason: 'support_extension_ineligible',
        eligibility: decided.value.eligibility,
        subscription_id: input.subscription_id,
      });
    }
    return this.escalate(actor, input, payload, decided.value, ctx);
  }

  /** Out of bounds: a NORMAL request, created and submitted (Finance, Q7). Nothing applies. */
  private async escalate(
    actor: CommercialActor,
    input: RequestSupportExtensionInput,
    payload: Record<string, unknown>,
    decision: SupportExtensionDecision,
    ctx: CommercialCallContext,
  ): Promise<SupportExtensionOutcome> {
    const created = await this.changeRequests.create(
      actor,
      { action_type: 'SUPPORT_EXTENSION', kind: 'NORMAL', tenant_id: input.tenant_id, product_key: input.product_key, payload, reason: input.reason, idempotency_key: input.idempotency_key },
      ctx,
      { support_extension_decided: true },
    );
    if (created.replayed) return { outcome: 'ESCALATED', replayed: true, request: created.request, decision: null };
    const request = await this.changeRequests.submit(actor, created.request.id, ctx);
    await this.prisma.$transaction(async (tx) => {
      const role_keys = (await this.operators.readOperator(tx, ctx.platform_tenant_id, actor.user_id)).role_keys;
      await this.audit.append(
        {
          actor: { id: actor.user_id, type: 'user', role_keys },
          event_type: 'SUPPORT_EXTENSION_ESCALATED',
          tenant_id: input.tenant_id,
          subject: SUBJECT(request.id),
          change_request_id: request.id,
          policy_version_id: request.policy_version_id,
          payload: { action_type: 'SUPPORT_EXTENSION', subscription_id: input.subscription_id, breaches: decision.breaches, eligibility: decision.eligibility, counters: decision.counters, clause: decision.clause, applied: false },
          correlation_id: ctx.correlation_id,
        },
        tx,
      );
    });
    return { outcome: 'ESCALATED', replayed: false, request, decision };
  }

  /** Idempotent replay on `idempotency_key` (same requester, same extension); a different body conflicts. */
  private async replayOf(actor: CommercialActor, input: RequestSupportExtensionInput, checksum: string): Promise<SupportExtensionOutcome | null> {
    const existing = (await this.prisma.commercialChangeRequest.findUnique({ where: { idempotency_key: input.idempotency_key } })) as CommercialChangeRequestRow | null;
    if (existing === null) return null;
    const same =
      existing.action_type === 'SUPPORT_EXTENSION' &&
      existing.tenant_id === input.tenant_id &&
      existing.product_key === input.product_key &&
      existing.payload_checksum === checksum &&
      existing.reason === input.reason &&
      existing.requested_by === actor.user_id;
    if (!same) throw new CommercialChangeRequestError('IDEMPOTENCY_KEY_CONFLICT', 'the idempotency key was used for a different request', { change_request_id: existing.id });
    if (existing.kind === 'EXCEPTION') {
      const extension = (await this.prisma.supportExtension.findUniqueOrThrow({ where: { change_request_id: existing.id } })) as SupportExtensionRow;
      const application = await this.prisma.commercialChangeApplication.findUniqueOrThrow({ where: { change_request_id: existing.id } });
      return { outcome: 'APPLIED', replayed: true, request: existing, extension, application, decision: null };
    }
    return { outcome: 'ESCALATED', replayed: true, request: existing, decision: null };
  }

  /**
   * CCP-B6 — what the console's support-extension screen reads in one call (read only): the
   * overlays (as `list`) each with the context recorded when it was applied, the tenant's open
   * BASE subscription rows (the POST needs the row id), and the ACTIVE policy's extension clause
   * (the live preview; null when no valid ACTIVE policy). The server stays the authority on the
   * bound: the preview only mirrors it.
   */
  async overview(tenant_id: string, product_key?: string): Promise<SupportExtensionOverview> {
    const extensions = await this.list(tenant_id, product_key);
    const rows = await this.prisma.tenantSubscription.findMany({
      where: { tenant_id, ended_at: null, composition_role: BASE_COMPOSITION, ...(product_key !== undefined ? { product_key } : {}) },
      orderBy: [{ started_at: 'desc' }, { id: 'desc' }],
      select: { id: true, product_key: true, source: true, status: true, grace_until: true, current_period_end: true },
    });
    const policy = await this.policies.getActivePolicy().then(
      (p) => ({
        version_id: p.version_id,
        version_number: p.version_number,
        clause: clauseOf(p.content),
        approval_expiry_hours: p.content.approval_expiry_hours,
      }),
      (e: unknown) => {
        // No valid ACTIVE policy: the preview shows its unavailable state; the POST fails closed (503).
        if (e instanceof CommercialPolicyUnavailableError) return null;
        throw e;
      },
    );
    const requestIds = extensions.map((e) => e.change_request_id);
    const requests = requestIds.length === 0 ? [] : await this.prisma.commercialChangeRequest.findMany({ where: { id: { in: requestIds } }, select: { id: true, kind: true, required_chain: true } });
    const versionIds = [...new Set(extensions.map((e) => e.policy_version_id))];
    const versions = versionIds.length === 0 ? [] : await this.prisma.commercialPolicyVersion.findMany({ where: { id: { in: versionIds } }, select: { id: true, version_number: true } });
    const subjects = extensions.map((e) => `support_extension:${e.id}`);
    const applyEvents =
      subjects.length === 0
        ? []
        : await this.prisma.commercialAuditEvent.findMany({
            where: { subject: { in: subjects }, event_type: { in: ['SUPPORT_EXTENSION_EXCEPTION_APPLIED', 'SUPPORT_EXTENSION_APPLIED'] } },
            select: { subject: true, actor_role_keys: true },
          });
    const escalations =
      requestIds.length === 0
        ? []
        : await this.prisma.commercialAuditEvent.findMany({ where: { change_request_id: { in: requestIds }, event_type: 'SUPPORT_EXTENSION_ESCALATED' }, select: { change_request_id: true, payload: true } });
    const byRequest = new Map(requests.map((r) => [r.id, r]));
    const versionNumber = new Map(versions.map((v) => [v.id, v.version_number]));
    const roles = new Map(applyEvents.map((ev) => [ev.subject, ev.actor_role_keys]));
    const escalated = new Map(escalations.map((ev) => [ev.change_request_id, ev.payload as Record<string, unknown>]));
    return {
      extensions: extensions.map((e) => {
        const req = byRequest.get(e.change_request_id);
        // EXCEPTION: the chain basis holds the clause and counter snapshot (A8 bounded path);
        // NORMAL (escalated, then approved): the SUPPORT_EXTENSION_ESCALATED event holds them.
        const basis = req?.kind === 'EXCEPTION' ? ((req.required_chain as { basis?: Record<string, unknown> } | null)?.basis ?? null) : (escalated.get(e.change_request_id) ?? null);
        return {
          ...e,
          context: {
            policy_version_number: versionNumber.get(e.policy_version_id) ?? null,
            clause: recordOfInts(basis?.['clause']),
            counters: recordOfInts(basis?.['counters']),
            roles_at_apply: roles.get(`support_extension:${e.id}`) ?? [],
          },
        };
      }),
      subscriptions: rows.map((r) => ({
        id: r.id,
        product_key: r.product_key,
        source: r.source,
        status: r.status,
        grace_until: r.grace_until,
        current_period_end: r.current_period_end,
      })),
      policy,
    };
  }

  /** The overlays of a tenant (optionally one product), newest first, with whether each covers `now`. */
  async list(tenant_id: string, product_key?: string): Promise<Array<SupportExtensionRow & { active: boolean }>> {
    if (product_key !== undefined && !isProductKey(product_key)) throw new CommercialChangeRequestError('INVALID_INPUT', `unknown product_key ${product_key}`, { reason: 'unknown_product_key' });
    const rows = (await this.prisma.supportExtension.findMany({
      where: { tenant_id, ...(product_key !== undefined ? { product_key } : {}) },
      orderBy: [{ applied_at: 'desc' }, { id: 'desc' }],
      take: 200,
    })) as SupportExtensionRow[];
    const now = this.now();
    return rows.map((r) => ({ ...r, active: overlayCovers(r, now) }));
  }
}
