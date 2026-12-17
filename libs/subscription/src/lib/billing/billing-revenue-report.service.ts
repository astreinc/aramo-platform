import { Inject, Injectable } from '@nestjs/common';
import {
  BILLABLE_PRODUCT_KEYS,
  assertProductKey,
  type BillableProductKey,
  billingTermOf,
  planVersionTerms,
  type PlanVersionContent,
  FINANCE_CURRENCY,
  FINANCE_SOURCES,
  priceFigure,
  BILLING_PROVIDER_PORT,
  type BillingProviderPort,
  REVENUE_PIPELINE_DEFAULT_MONTHS,
  REVENUE_PIPELINE_MAX_MONTHS,
  RevenueSourceRow,
  RevenueReport,
  computeRevenue,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';

type Tx = Pick<PrismaService, '$queryRawUnsafe' | '$executeRawUnsafe'>;

@Injectable()
export class BillingRevenueReportService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(BILLING_PROVIDER_PORT) private readonly billing: BillingProviderPort,
  ) {}

  private providerMode(): 'test' | 'live' | 'unconfigured' {
    return this.billing.isConfigured() ? this.billing.mode() : 'unconfigured';
  }

  /** One consistent, provably read-only snapshot. */
  private async readOnly<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        return fn(tx);
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  /** MRR / ARR and the renewal pipeline, derived from the open subscriptions and their pinned versions. */
  async revenue(opts: { as_of?: Date; months?: number; product_key?: BillableProductKey } = {}): Promise<RevenueReport> {
    const as_of = opts.as_of ?? new Date();
    const months = opts.months ?? REVENUE_PIPELINE_DEFAULT_MONTHS;
    if (!Number.isInteger(months) || months < 1 || months > REVENUE_PIPELINE_MAX_MONTHS) throw new RangeError(`months must be 1..${REVENUE_PIPELINE_MAX_MONTHS}`);
    const rows = await this.readOnly((tx) =>
      tx.$queryRawUnsafe<RevenueSourceRow[]>(
        `SELECT ts.id::text AS subscription_id, ts.tenant_id::text AS tenant_id, ts.product_key, ts.source, ts.status,
                p.key AS plan_key, v.id::text AS plan_version_id, v.version_number, v.content, v.content_checksum,
                (SELECT c.id::text FROM subscription."Contract" c WHERE c.tenant_subscription_id = ts.id) AS contract_id,
                ts.commitment_end, ts.current_period_end, ts.billing_subscription_ref, ts.term, ts.store_environment, ts.arrangement
           FROM subscription."TenantSubscription" ts
           JOIN subscription."Plan" p ON p.id = ts.plan_id
           JOIN subscription."PlanVersion" v ON v.id = ts.plan_version_id
          WHERE ts.ended_at IS NULL AND ts.composition_role = 'BASE'
          ORDER BY ts.id`,
      ),
    );
    return computeRevenue(rows, { as_of, months, product_key: opts.product_key, billing_provider_mode: this.providerMode() });
  }
}
