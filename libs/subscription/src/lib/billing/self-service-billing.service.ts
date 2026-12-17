import { Inject, Injectable, Optional } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  LEGAL_DOCUMENTS,
  LEGAL_DOCUMENT_REGISTRY,
  type LegalDocumentKey,
  type LegalDocumentVersion,
  approvedLegalDocument,
  effectiveLegalDocument,
  legalRef,
  type BillableProductKey,
  assertProductKey,
  isProductKey,
  openBaseSubscription,
  WEB_BILLING_PROVIDERS,
  COMMERCIAL_TERMINAL_STATES,
  type BillingCommandRow,
  BILLING_COMMAND_UNCONFIRMED_STATES,
  SelfServiceRefusedError,
  SelfServiceProductEntry,
  SELF_SERVICE_PRODUCTS,
  SELF_SERVICE_PRODUCT_REGISTRY,
  SELF_SERVICE_CANCEL_STEP,
  PRICE_CHANGE_UNDEFINED_DETAIL,
  COMMITMENT_TERM_DETAIL,
  SelfServiceActionState,
  SelfServicePendingChange,
  SelfServiceView,
  SelfServiceCancelResult,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';

import { BillingCommandService } from './billing-command.service.js';
import { takeBillingLock } from './governed-subscription.js';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service.js';


/** The terms document for the tenant's kind (a PERSONAL tenant without its own entry: none, fail closed). */
// ToS v2.0 — once the product's terms document has an effective version (the combined
// Business + Personal terms), it governs PERSONAL tenants too; until then the Personal entry does.
function termsDocumentFor(e: SelfServiceProductEntry, tenant_kind: string, registry: readonly LegalDocumentVersion[] = LEGAL_DOCUMENTS, now: Date = new Date()): LegalDocumentKey | null {
  if (tenant_kind !== 'PERSONAL') return e.terms_document;
  if (e.personal_terms_document !== undefined && effectiveLegalDocument(e.terms_document, registry, now) !== null) return e.terms_document;
  return e.personal_terms_document ?? null;
}

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];
type Db = Tx | PrismaService;

interface SelfServiceRow {
  id: string;
  plan_key: string;
  status: string;
  billing_provider: string;
  billing_subscription_ref: string;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  commitment_end: Date | null;
}

@Injectable()
export class SelfServiceBillingService {
  private readonly legal: readonly LegalDocumentVersion[];
  private readonly products: Readonly<Record<string, SelfServiceProductEntry>>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly commands: BillingCommandService,
    private readonly lifecycle: SubscriptionLifecycleService,
    @Optional() @Inject(LEGAL_DOCUMENT_REGISTRY) legal?: readonly LegalDocumentVersion[],
    @Optional() @Inject(SELF_SERVICE_PRODUCT_REGISTRY) products?: Readonly<Record<string, SelfServiceProductEntry>>,
  ) {
    this.legal = legal ?? LEGAL_DOCUMENTS;
    this.products = products ?? SELF_SERVICE_PRODUCTS;
  }

  private entry(product_key: string): SelfServiceProductEntry {
    // Fail closed: an unregistered product (or one with no self-service entry) is refused.
    const e = isProductKey(product_key) ? this.products[product_key] : undefined;
    if (e === undefined) throw new SelfServiceRefusedError('PRODUCT_NOT_SELF_SERVICE', `product ${String(product_key)} has no self-service billing`);
    return e;
  }

  private terms(e: SelfServiceProductEntry, tenant_kind: string): LegalDocumentVersion | null {
    const key = termsDocumentFor(e, tenant_kind, this.legal);
    return key === null ? null : approvedLegalDocument(key, this.legal);
  }

  /** Gates 3–7 (shared by the view and the actions). Returns the self-service row. */
  private async commonGates(db: Db, tenant_id: string, product_key: BillableProductKey): Promise<SelfServiceRow> {
    const governed = await db.tenantSubscription.findFirst({ where: { ...openBaseSubscription(tenant_id, product_key), source: 'MANUAL' }, select: { id: true } });
    if (governed !== null) throw new SelfServiceRefusedError('GOVERNED_SUBSCRIPTION_OPEN');
    if ((await this.lifecycle.tenantActivationState(tenant_id, product_key)) !== null) throw new SelfServiceRefusedError('ACTIVATION_PENDING');
    const conversion = await db.commercialChangeRequest.findFirst({
      where: { tenant_id, product_key, action_type: 'CONVERSION', state: { notIn: [...COMMERCIAL_TERMINAL_STATES] } },
      select: { id: true },
    });
    const release = await db.commercialConversionRelease.findFirst({ where: { tenant_id, product_key, state: { in: ['RELEASED', 'CONSUMED'] } }, select: { id: true } });
    if (conversion !== null || release !== null) throw new SelfServiceRefusedError('CONVERSION_IN_PROGRESS');
    const row = await db.tenantSubscription.findFirst({
      // M-A12 — a store-billed row is managed in the store, never through a Stripe command.
      // India Billing (ruling Q7) — a Razorpay-billed (web) row is cancelled through its own gateway.
      where: { ...openBaseSubscription(tenant_id, product_key), source: 'SELF_SERVICE', billing_provider: { in: [...WEB_BILLING_PROVIDERS] }, billing_subscription_ref: { not: null } },
      include: { plan: { select: { key: true } } },
    });
    if (row === null) throw new SelfServiceRefusedError('NO_SELF_SERVICE_SUBSCRIPTION');
    const pending = await db.billingProviderCommand.findFirst({
      where: { tenant_id, product_key, provider: row.billing_provider as string, target_ref: row.billing_subscription_ref as string, state: { in: [...BILLING_COMMAND_UNCONFIRMED_STATES] } },
      select: { id: true },
    });
    if (pending !== null) throw new SelfServiceRefusedError('PROVIDER_CHANGE_PENDING');
    return {
      id: row.id,
      plan_key: row.plan.key,
      status: row.status,
      billing_provider: row.billing_provider as string,
      billing_subscription_ref: row.billing_subscription_ref as string,
      current_period_end: row.current_period_end,
      cancel_at_period_end: row.cancel_at_period_end,
      commitment_end: row.commitment_end,
    };
  }

  private cancelGate(row: SelfServiceRow): void {
    if (row.cancel_at_period_end) throw new SelfServiceRefusedError('ALREADY_CANCELING');
    // DR-C2-1 — no early cancellation of a committed row: an at-period-end cancel is admitted only
    // when the current period reaches the end of the commitment term (a non-renewal).
    if (row.commitment_end !== null && (row.current_period_end === null || row.current_period_end.getTime() < row.commitment_end.getTime())) {
      throw new SelfServiceRefusedError('FINANCIAL_TREATMENT_UNDEFINED', COMMITMENT_TERM_DETAIL);
    }
  }

  private async upgradeGate(tenant_id: string, product_key: BillableProductKey, row: SelfServiceRow, plan_key: string | null): Promise<void> {
    if (plan_key !== null) {
      const plans = await this.lifecycle.catalog(product_key, tenant_id);
      const target = plans.find((p) => p.key === plan_key);
      if (target === undefined || target.key === row.plan_key || target.sales_model !== 'SELF_SERVICE' || target.status !== 'ACTIVE' || !target.eligible) {
        throw new SelfServiceRefusedError('PLAN_NOT_AVAILABLE');
      }
    }
    throw new SelfServiceRefusedError('FINANCIAL_TREATMENT_UNDEFINED', PRICE_CHANGE_UNDEFINED_DETAIL);
  }

  private async actionState(fn: () => Promise<void>): Promise<SelfServiceActionState> {
    try {
      await fn();
      return { available: true, reason: null };
    } catch (e) {
      if (e instanceof SelfServiceRefusedError) return { available: false, reason: e.reason };
      throw e;
    }
  }

  /** GET — the product's self-service state for this tenant (read only). */
  async view(tenant_id: string, product_key: BillableProductKey, tenant_kind = 'BUSINESS'): Promise<SelfServiceView> {
    const product = assertProductKey(product_key);
    const e = this.entry(product);
    const terms = this.terms(e, tenant_kind);
    const document_key = termsDocumentFor(e, tenant_kind, this.legal) ?? e.terms_document;
    const row = await this.prisma.tenantSubscription.findFirst({
      where: { ...openBaseSubscription(tenant_id, product), source: 'SELF_SERVICE' },
      include: { plan: { select: { key: true } } },
    });
    const requests = await this.prisma.selfServiceBillingRequest.findMany({ where: { tenant_id, product_key: product }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 20 });
    const cmds =
      requests.length === 0 ? [] : await this.prisma.billingProviderCommand.findMany({ where: { self_service_request_id: { in: requests.map((r) => r.id) } } });
    const pending_changes: SelfServicePendingChange[] = requests.map((r) => {
      const c = cmds.filter((x) => x.self_service_request_id === r.id);
      const confirmed = c.length > 0 && c.every((x) => x.state === 'CONFIRMED');
      return { action: r.action, state: confirmed ? 'CONFIRMED' : 'PENDING_PROVIDER', requested_at: r.created_at, confirmed_at: confirmed ? (c[0]?.confirmed_at ?? null) : null };
    });
    const gated = (action: (row: SelfServiceRow) => Promise<void> | void) =>
      this.actionState(async () => {
        if (terms === null) throw new SelfServiceRefusedError('SELF_SERVICE_TERMS_NOT_APPROVED');
        const r = await this.commonGates(this.prisma, tenant_id, product);
        await action(r);
      });
    return {
      product_key: product,
      terms: { state: terms === null ? 'NOT_APPROVED' : 'APPROVED', document_key, version: terms?.version ?? null, url: terms?.url ?? null },
      subscription:
        row === null
          ? null
          : { plan_key: row.plan.key, status: row.status, current_period_end: row.current_period_end, cancel_at_period_end: row.cancel_at_period_end, commitment_end: row.commitment_end },
      pending_provider: pending_changes.some((p) => p.state !== 'CONFIRMED'),
      pending_changes,
      actions: {
        cancel: await gated((r) => this.cancelGate(r)),
        upgrade: await gated((r) => this.upgradeGate(tenant_id, product, r, null)),
      },
    };
  }

  /**
   * POST cancel — the owner's at-period-end cancel through the CCP-C1 durable command. One locked
   * local transaction: the gates, the SelfServiceBillingRequest, the command (outbox). A repeat for
   * the same subscription returns the recorded request (`replayed`); no second command.
   */
  async cancel(input: { tenant_id: string; product_key: BillableProductKey; user_id: string; tenant_kind?: string; at?: Date }): Promise<SelfServiceCancelResult> {
    const product = assertProductKey(input.product_key);
    const e = this.entry(product);
    const at = input.at ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await takeBillingLock(tx, input.tenant_id);
      const terms = this.terms(e, input.tenant_kind ?? 'BUSINESS');
      if (terms === null) throw new SelfServiceRefusedError('SELF_SERVICE_TERMS_NOT_APPROVED');
      // Replay: the request already recorded for the open SELF_SERVICE row returns as it stands.
      const open = await tx.tenantSubscription.findFirst({ where: { ...openBaseSubscription(input.tenant_id, product), source: 'SELF_SERVICE' }, select: { id: true } });
      if (open !== null) {
        const prior = await tx.selfServiceBillingRequest.findUnique({ where: { subscription_id_action: { subscription_id: open.id, action: 'CANCEL_AT_PERIOD_END' } } });
        if (prior !== null) {
          const command = (await tx.billingProviderCommand.findFirstOrThrow({ where: { self_service_request_id: prior.id, step: SELF_SERVICE_CANCEL_STEP } })) as BillingCommandRow;
          return this.result(prior.id, command, true);
        }
      }
      const row = await this.commonGates(tx, input.tenant_id, product);
      this.cancelGate(row);
      const request_id = uuidv7();
      await tx.selfServiceBillingRequest.create({
        data: {
          id: request_id,
          tenant_id: input.tenant_id,
          product_key: product,
          action: 'CANCEL_AT_PERIOD_END',
          subscription_id: row.id,
          provider: row.billing_provider,
          target_ref: row.billing_subscription_ref,
          terms_ref: legalRef(terms),
          requested_by: input.user_id,
          created_at: at,
        },
      });
      const { command } = await this.commands.enqueue(
        {
          self_service_request_id: request_id,
          step: SELF_SERVICE_CANCEL_STEP,
          command_kind: 'SUBSCRIPTION_CANCEL',
          mode: 'AT_PERIOD_END',
          tenant_id: input.tenant_id,
          product_key: product,
          target_ref: row.billing_subscription_ref,
          created_by: input.user_id,
          at,
        },
        tx,
      );
      return this.result(request_id, command, false);
    });
  }

  /** POST upgrade — every gate, then the DR-C7-1 refusal. Never writes. */
  async upgrade(input: { tenant_id: string; product_key: BillableProductKey; plan_key: string }): Promise<never> {
    const product = assertProductKey(input.product_key);
    const e = this.entry(product);
    if (this.terms(e, 'BUSINESS') === null) throw new SelfServiceRefusedError('SELF_SERVICE_TERMS_NOT_APPROVED');
    const row = await this.commonGates(this.prisma, input.tenant_id, product);
    await this.upgradeGate(input.tenant_id, product, row, input.plan_key);
    throw new SelfServiceRefusedError('FINANCIAL_TREATMENT_UNDEFINED', PRICE_CHANGE_UNDEFINED_DETAIL);
  }

  private result(request_id: string, command: BillingCommandRow, replayed: boolean): SelfServiceCancelResult {
    const confirmed = command.state === 'CONFIRMED';
    return { request_id, action: 'CANCEL_AT_PERIOD_END', status: confirmed ? 'CONFIRMED' : 'PENDING_PROVIDER', pending_provider: !confirmed, command, replayed };
  }
}
