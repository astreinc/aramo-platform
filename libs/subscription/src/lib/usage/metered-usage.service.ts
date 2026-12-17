import { Inject, Injectable, Optional } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  openBaseSubscription,
  type BillableProductKey,
  subscriptionSends,
  billingPeriodAt,
  planVersionTerms,
  unitPriceOf,
  METERED_UNIT_KEYS,
  type MeteredUnitKey,
  isMeteredUnitKey,
  productOfMeteredUnit,
  usageBillingEnabled,
  type UsageCheckInput,
  type UsageCheckResult,
  type UsageRecordInput,
  type UsageRecordResult,
  type UsageRecorder,
  type UsageRefusal,
  type UsageRefusalReason,
  USAGE_PERIOD_CLOSE_GRACE_MS,
  UsageSummaryUnit,
  UsageSummary,
  refusal,
  validateUsageInput,
  validateRecordInput,
  METERED_USAGE_OPTIONS,
  MeteredUsageOptions,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';

// Sign usage / metered billing (Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §3 item 2,
// §5 D-2; Amendment A1 §A1.1; Amendment A3 D1/D3) — the UsageRecorder implementation, the period
// aggregation and the tenant-visible usage view.
//
//   check / record   the fail-closed gate and the append-only, idempotent billable-event write
//                    (UsageLedgerEntry, A3 D3; see usage-recorder.port.ts for the caller contract).
//                    PRICING (A3 "use the approved plan version effective for each usage event"):
//                    the tenant's OPEN BASE subscription of the unit's product; the plan version
//                    EFFECTIVE AT occurred_at, resolved deterministically = the from-version of the
//                    first SubscriptionVersionPinEvent recorded after occurred_at, else the current
//                    pin; the unit price = that version's approved content.unit_prices entry (A3
//                    D1). The entry records plan_version_id, plan_version_checksum (the approved
//                    fingerprint) and unit_price_minor; the ledger INSERT trigger re-derives all
//                    three. The caller never supplies a price.
//                    PERIOD: the billing period containing occurred_at. A period closes
//                    USAGE_PERIOD_CLOSE_GRACE_MS after its end (the provider finalizes the period
//                    invoice then): a later event for it is refused PERIOD_CLOSED, so a closed
//                    period's ledger — and its reconciliation — never changes.
//   periodSummary    the period aggregation: the tenant's usage per unit in one billing period
//                    (sum of quantity and of the recorded amounts) plus every unit sold on the
//                    pinned version. Read only, derived from the ledger.
//   provider report  each new entry gets a PENDING UsageProviderReport row in the same
//                    transaction; UsageProviderReportService delivers it (behind the flag).
//
// Never an envelope count: AllowanceUsage stays the sole envelope authority (A3 D3).
// Built dark: SIGN_USAGE_BILLING_ENABLED unset ⇒ check and record refuse USAGE_BILLING_DISABLED,
// and no unit is priced on any version until a priced version is published (PLAN_VERSION_PUBLISH).

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: string; message?: string } | null;
  return err?.code === 'P2002' || String(err?.message ?? '').includes('duplicate key');
}

interface Priced {
  subscription_id: string;
  plan_version_id: string;
  plan_version_checksum: string;
  period_anchor: Date;
  unit_price_minor: number;
  currency: string;
}

type Db = Tx | PrismaService;

/**
 * A3 — the plan version effective for a subscription at `at`: the from-version of the first pin
 * change recorded after `at` (the version the subscription was on until then), else the current pin.
 * The ledger INSERT trigger applies the same rule.
 */
export async function planVersionEffectiveAt(db: Db, sub: { id: string; plan_version_id: string }, at: Date): Promise<string> {
  const later = await db.subscriptionVersionPinEvent.findFirst({
    where: { subscription_id: sub.id, recorded_at: { gt: at } },
    orderBy: [{ recorded_at: 'asc' }, { id: 'asc' }],
    select: { from_plan_version_id: true },
  });
  return later?.from_plan_version_id ?? sub.plan_version_id;
}

@Injectable()
export class MeteredUsageService implements UsageRecorder {
  private readonly env: NodeJS.ProcessEnv;
  private readonly clock: () => Date;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(METERED_USAGE_OPTIONS) opts?: MeteredUsageOptions,
  ) {
    this.env = opts?.env ?? process.env;
    this.clock = opts?.clock ?? (() => new Date());
  }

  /** SIGN_USAGE_BILLING_ENABLED=1. */
  enabled(): boolean {
    return usageBillingEnabled(this.env);
  }

  /**
   * The open, sending BASE subscription of the unit's product and the unit's price on its pinned
   * version, or the refusal. A PAST_DUE row past its grace still bills while a support extension
   * overlay covers `at` (as the allowance gate sends).
   */
  private async priced(db: Db, tenant_id: string, unit: MeteredUnitKey, at: Date): Promise<Priced | UsageRefusal> {
    const product = productOfMeteredUnit(unit);
    const sub = await db.tenantSubscription.findFirst({
      where: openBaseSubscription(tenant_id, product),
      select: { id: true, status: true, grace_until: true, period_anchor: true, plan_version_id: true },
    });
    if (sub === null) return refusal('NOT_SUBSCRIBED', 'the organization has no open subscription for this product');
    if (at.getTime() < sub.period_anchor.getTime()) return refusal('NOT_SUBSCRIBED', 'the usage happened before the subscription started');
    if (!subscriptionSends(sub, at)) {
      const overlay =
        sub.status === 'PAST_DUE'
          ? await db.supportExtension.findFirst({ where: { subscription_id: sub.id, removed_at: null, extends_until: { gt: at } }, select: { id: true } })
          : null;
      if (overlay === null) return refusal('NOT_SUBSCRIBED', 'the organization subscription is not in a billable state');
    }
    const version_id = await planVersionEffectiveAt(db, sub, at);
    const version = await db.planVersion.findUnique({ where: { id: version_id }, select: { id: true, status: true, content: true, content_checksum: true } });
    if (version === null || (version.status !== 'PUBLISHED' && version.status !== 'RETIRED')) {
      return refusal('UNIT_NOT_SOLD', `${unit} is not sold on the organization's plan`);
    }
    // Checksum-verified (fail closed): the price is read only from the approved content.
    const price = unitPriceOf(planVersionTerms(version), unit);
    if (price === null) return refusal('UNIT_NOT_SOLD', `${unit} is not sold on the organization's plan`);
    return {
      subscription_id: sub.id,
      plan_version_id: version.id,
      plan_version_checksum: version.content_checksum,
      period_anchor: sub.period_anchor,
      unit_price_minor: price.unit_price_minor,
      currency: price.currency,
    };
  }

  async check(input: UsageCheckInput): Promise<UsageCheckResult> {
    const bad = validateUsageInput(input);
    if (bad !== null) return bad;
    if (!this.enabled()) return refusal('USAGE_BILLING_DISABLED', 'metered billing is not enabled');
    const unit = input.unit as MeteredUnitKey;
    const p = await this.priced(this.prisma, input.tenant_id, unit, this.clock());
    if ('ok' in p) return p;
    return { ok: true, unit, unit_price_minor: p.unit_price_minor, currency: p.currency, plan_version_id: p.plan_version_id };
  }

  async record(input: UsageRecordInput): Promise<UsageRecordResult> {
    const now = this.clock();
    const bad = validateRecordInput(input, now);
    if (bad !== null) return bad;
    // A replay is answered from the ledger whatever the flag says (it was recorded while enabled).
    const prior = await this.replay(input);
    if (prior !== null) return prior;
    if (!this.enabled()) return refusal('USAGE_BILLING_DISABLED', 'metered billing is not enabled');
    const unit = input.unit as MeteredUnitKey;
    const occurred_at = input.occurred_at ?? now;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const p = await this.priced(tx, input.tenant_id, unit, occurred_at);
        if ('ok' in p) return p;
        const period = billingPeriodAt(p.period_anchor, occurred_at);
        if (period.end.getTime() + USAGE_PERIOD_CLOSE_GRACE_MS <= now.getTime()) {
          return refusal('PERIOD_CLOSED', 'the billing period of this usage is closed (its invoice is final)');
        }
        const id = uuidv7();
        const amount = input.quantity * p.unit_price_minor;
        await tx.usageLedgerEntry.create({
          data: {
            id,
            tenant_id: input.tenant_id,
            product_key: productOfMeteredUnit(unit),
            unit_key: unit,
            quantity: input.quantity,
            occurred_at,
            recorded_at: now,
            idempotency_key: input.idempotency_key,
            source_ref: input.source_ref,
            subscription_id: p.subscription_id,
            plan_version_id: p.plan_version_id,
            plan_version_checksum: p.plan_version_checksum,
            period_start: period.start,
            period_end: period.end,
            unit_price_minor: p.unit_price_minor,
            currency: p.currency,
            amount_minor: BigInt(amount),
          },
        });
        await tx.usageProviderReport.create({
          data: { ledger_entry_id: id, tenant_id: input.tenant_id, state: 'PENDING', next_attempt_at: now, created_at: now, updated_at: now },
        });
        return {
          ok: true as const,
          entry_id: id,
          replayed: false,
          unit,
          quantity: input.quantity,
          unit_price_minor: p.unit_price_minor,
          amount_minor: amount,
          currency: p.currency,
          period_start: period.start,
          period_end: period.end,
        };
      });
    } catch (e) {
      // A concurrent record of the same key won the unique index: answer as its replay.
      if (isUniqueViolation(e)) {
        const raced = await this.replay(input);
        if (raced !== null) return raced;
      }
      throw e;
    }
  }

  /** The recorded entry of this (tenant, idempotency key): a replay, a conflict, or null (new). */
  private async replay(input: UsageRecordInput): Promise<UsageRecordResult | null> {
    const row = await this.prisma.usageLedgerEntry.findUnique({ where: { tenant_id_idempotency_key: { tenant_id: input.tenant_id, idempotency_key: input.idempotency_key } } });
    if (row === null) return null;
    if (row.unit_key !== input.unit || row.quantity !== input.quantity || row.source_ref !== input.source_ref) {
      return refusal('IDEMPOTENCY_CONFLICT', 'this idempotency_key was already recorded for a different usage event');
    }
    return {
      ok: true,
      entry_id: row.id,
      replayed: true,
      unit: row.unit_key,
      quantity: row.quantity,
      unit_price_minor: row.unit_price_minor,
      amount_minor: Number(row.amount_minor),
      currency: row.currency,
      period_start: row.period_start,
      period_end: row.period_end,
    };
  }

  /**
   * The period aggregation for the tenant's open BASE subscription of `product_key`: the billing
   * period containing `at`, usage per unit (from the ledger) and every unit sold on the pinned
   * version. Null when the tenant has no open subscription of the product.
   */
  async periodSummary(tenant_id: string, product_key: BillableProductKey, at: Date = this.clock()): Promise<UsageSummary | null> {
    const sub = await this.prisma.tenantSubscription.findFirst({
      where: openBaseSubscription(tenant_id, product_key),
      select: { period_anchor: true, plan_version_id: true },
    });
    if (sub === null) return null;
    const period = billingPeriodAt(sub.period_anchor, at);
    const version = await this.prisma.planVersion.findUniqueOrThrow({ where: { id: sub.plan_version_id }, select: { id: true, content: true, content_checksum: true } });
    const prices = planVersionTerms(version).unit_prices ?? [];
    const [units, usage] = await Promise.all([
      this.prisma.meteredUnit.findMany({ where: { product_key }, select: { unit_key: true, name: true, quantity_label: true } }),
      this.prisma.usageLedgerEntry.groupBy({
        by: ['unit_key'],
        where: { tenant_id, product_key, period_start: period.start },
        _sum: { quantity: true, amount_minor: true },
      }),
    ]);
    const priceOf = new Map(prices.map((p) => [p.unit_key, p.unit_price_minor]));
    const usageOf = new Map(usage.map((u) => [u.unit_key, { quantity: u._sum.quantity ?? 0, amount: Number(u._sum.amount_minor ?? 0n) }]));
    const order = new Map<string, number>(METERED_UNIT_KEYS.map((k, i) => [k, i]));
    const rows: UsageSummaryUnit[] = units
      .filter((u) => (priceOf.get(u.unit_key) ?? null) !== null || usageOf.has(u.unit_key))
      .sort((a, b) => (order.get(a.unit_key) ?? 999) - (order.get(b.unit_key) ?? 999) || a.unit_key.localeCompare(b.unit_key))
      .map((u) => ({
        unit_key: u.unit_key,
        name: u.name,
        quantity_label: u.quantity_label,
        quantity: usageOf.get(u.unit_key)?.quantity ?? 0,
        unit_price_minor: priceOf.get(u.unit_key) ?? null,
        amount_minor: usageOf.get(u.unit_key)?.amount ?? 0,
      }));
    return {
      product_key,
      period_start: period.start,
      period_end: period.end,
      plan_version_id: sub.plan_version_id,
      currency: 'USD',
      units: rows,
      total_amount_minor: rows.reduce((n, r) => n + r.amount_minor, 0),
    };
  }
}
