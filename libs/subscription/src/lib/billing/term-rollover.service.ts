import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  assertProductKey,
  BASE_COMPOSITION,
  type BillableProductKey,
  billingTermOf,
  hasExplicitTerms,
  type PlanVersionContent,
  planVersionTerms,
  BILLING_PROVIDER_SEAT_PORT,
  type BillingProviderSeatPort,
  termSwitchRefusal,
  TermRolloverCounts,
  termRolloverDue,
  rolloverVersion,
} from '@aramo/commerce-contracts';

import { currentPublishedVersion } from '../plan-version.repository.js';
import { PrismaService } from '../prisma/prisma.service.js';

import { findWebPin } from './provider-price.js';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service.js';


@Injectable()
export class BillingTermRolloverService {
  private readonly log = new Logger(BillingTermRolloverService.name);

  constructor(
    private readonly prisma: PrismaService,
    // Bound by SubscriptionModule (the Stripe adapter). Unbound or without price updates: nothing is moved.
    @Optional() @Inject(BILLING_PROVIDER_SEAT_PORT) private readonly port?: BillingProviderSeatPort,
    @Optional() private readonly lifecycle?: SubscriptionLifecycleService,
  ) {}

  async run(product_key: BillableProductKey, at: Date = new Date(), limit = 200): Promise<TermRolloverCounts> {
    const counts: TermRolloverCounts = { due: 0, moved: 0, skipped: 0, failed: 0 };
    const port = this.port;
    if (port === undefined || port.updateSubscriptionPrice === undefined || !port.isConfigured()) return counts;
    const rows = await this.prisma.tenantSubscription.findMany({
      where: {
        product_key: assertProductKey(product_key),
        composition_role: BASE_COMPOSITION,
        ended_at: null,
        source: 'SELF_SERVICE',
        billing_provider: 'STRIPE',
        billing_subscription_ref: { not: null },
        term: 'ANNUAL_COMMIT',
        cancel_at_period_end: false,
        commitment_end: { not: null },
      },
      include: { plan_version: true },
      orderBy: [{ commitment_end: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    for (const r of rows) {
      if (!termRolloverDue(r)) continue;
      counts.due += 1;
      try {
        if (termSwitchRefusal(r, planVersionTerms(r.plan_version), 'MONTHLY') !== null) {
          counts.skipped += 1;
          continue;
        }
        const target = rolloverVersion(r.plan_version, await currentPublishedVersion(this.prisma, r.plan_id));
        const pin = target === null ? null : await findWebPin(this.prisma, target.row.id, 'STRIPE', 'MONTHLY');
        if (pin === null) {
          this.log.warn(`term rollover: no MONTHLY Stripe price for subscription ${r.id}; it continues at its current price`);
          counts.skipped += 1;
          continue;
        }
        const key = `aramo-term-rollover-${r.id}-${(r.commitment_end as Date).toISOString().slice(0, 10)}`;
        const state = await port.updateSubscriptionPrice(r.billing_subscription_ref as string, pin.provider_price_ref, key);
        // Apply the provider-confirmed state now (the webhook would too): the row moves to the MONTHLY term.
        if (this.lifecycle !== undefined) await this.lifecycle.applyProviderState(state, product_key, at);
        counts.moved += 1;
      } catch (e) {
        counts.failed += 1;
        this.log.error(`term rollover failed for subscription ${r.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return counts;
  }
}
