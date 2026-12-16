import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { REVENUE_PIPELINE_MAX_MONTHS } from '@aramo/subscription';
import { BILLABLE_PRODUCT_KEYS, type BillableProductKey } from '@aramo/commerce-contracts';

// CCP-D2 — GET /platform/commercial/finance/revenue (platform:billing:read): platform-wide revenue
// reporting, derived from the commercial records (no ledger). READ-ONLY.
//
// CCP-R3 (Finance amount scope, LOCKED; FA-1 / FA-5): with platform:billing:amount:read the
// money-bearing objects carry mrr_minor / arr_minor (buckets: mrr_minor); without it those fields
// are absent and amount_withheld: FINANCE_SCOPE_REQUIRED is set. Counts, the exclusion reasons and
// the renewal-event counts are returned to every reader.
// There is no tenant filter and no per-tenant row (per-tenant revenue is FA-1 scope material).

export class FinanceRevenueQueryDto {
  @IsOptional() @IsIn([...BILLABLE_PRODUCT_KEYS]) product_key?: BillableProductKey;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(REVENUE_PIPELINE_MAX_MONTHS) months?: number;
}

export type AmountWithheld = 'FINANCE_SCOPE_REQUIRED';

export interface RevenueRenewalBucketDto {
  // 'YYYY-MM' (UTC) or 'LAPSED'
  month: string;
  commitment_end: number;
  period_end: number;
  events: number;
  priced_events: number;
  unpriced_events: number;
  mrr_minor?: number;
  amount_withheld?: AmountWithheld;
}

export interface FinanceRevenueResponseDto {
  as_of: string;
  currency: 'USD';
  billing_interval: 'MONTH';
  // Architect W-1 (2026-10-25): every amount is an illustrative list-price value, never recognized
  // revenue. mrr_minor / arr_minor keep their names for contract stability only.
  basis: 'OPEN_SUBSCRIPTIONS_X_PINNED_LIST_PRICE';
  recognized_revenue: false;
  billing_provider_mode: string;
  // CCP-C5: always { enabled: false, reason: 'STRIPE_TAX_NOT_REGISTERED' }.
  tax: { enabled: false; reason: 'STRIPE_TAX_NOT_REGISTERED' };
  mrr_minor?: number;
  arr_minor?: number;
  amount_withheld?: AmountWithheld;
  by_product: Array<{ product_key: string; subscriptions: number; mrr_minor?: number; arr_minor?: number; amount_withheld?: AmountWithheld }>;
  counts: {
    open_commercial_subscriptions: number;
    included: number;
    excluded: number;
    excluded_by_reason: Record<string, number>;
    not_commercial_by_source: Record<string, number>;
    // CCP-PERSONAL-ARRANGED-1 P-3 — open rows arranged by Aramo at no charge (COMP): never revenue, not an exclusion.
    arranged_no_charge: number;
  };
  renewal_pipeline: {
    months: number;
    from_month: string;
    through_month: string;
    lapsed: RevenueRenewalBucketDto;
    by_month: RevenueRenewalBucketDto[];
  };
}
