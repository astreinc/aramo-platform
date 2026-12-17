import { type BillableProductKey } from '../../billing/billable-products.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of usage-rollup.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-D1 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.4 row D1; the architecture metering
// prerequisite, doc/architecture/aramo-platform-console-enterprise-architecture.md:209) — the
// watermark roll-up worker, period aggregation, the reconciliation check and the read side.
//
// Source of truth: the AllowanceUsage ledger (unchanged; this service only READS it). Every
// roll-up row is DERIVED and recomputable: recovery is "disable the worker" or `rebuild`.
//
// Watermark (pre-execution D1-C4, re-pointed by D1-R under the TD-D1-3 ruling). Every
// AllowanceUsage INSERT / UPDATE / DELETE appends one provenance row to the append-only change log
// AllowanceUsageChange (the ledger's AFTER trigger): the writing transaction id (change_xid) and the
// bucket keys before and after. The ledger itself carries no D1 column. A run is ONE REPEATABLE READ
// transaction: it recomputes every bucket named (old or new keys) by a change with
// change_xid >= the watermark (every ledger bucket on the first, FULL, run), then sets the watermark
// to pg_snapshot_xmin of its own snapshot. Transactions below that xmin have finished (visible to
// the run if committed); transactions at or above it carry an xid the next run still selects.
// So a late commit, a back-dated row, a period move or a DELETE is never skipped.
//
// Idempotency (D1-C5). A dirty bucket (tenant × metric × period_start) is RECOMPUTED from the
// source and its derived rows REPLACED; nothing is incremented. Re-runs and rewound / overlapping
// windows converge on the same rows. Two concurrent runs: the second gets BUSY (try-lock); one
// whose snapshot predates the other's commit fails serialization on the watermark row and writes
// nothing (CONFLICT).
//
// Reconciliation (D1-C7), exact, never approximate:
//   R1  every bucket with no change at or above the watermark: daily rows and the period row equal
//       the source counts (CONSUMED, CONSUMED SEND, CONSUMED HISTORICAL, RESERVED). A source
//       bucket without roll-up, or a roll-up without source, is a mismatch. Buckets touched after
//       the watermark are PENDING (reported, not compared).
//   R2  per tenant: Σ UsageEvent.quantity of the metric's event type = CONSUMED SEND rows.
//   R3  per tenant with no pending bucket: Σ roll-up CONSUMED SEND = that UsageEvent total.
//
// Read-only (D1-C8): no allowance, entitlement, billing or limit decision reads a roll-up. The
// analytics read refuses unless the live status is RECONCILED. No money, price or rate is
// computed anywhere (usage-based pricing is out).

export const USAGE_ROLLUP_LOCK_KEY = 'ccp-d1:usage-rollup';

export const USAGE_RECONCILIATION_MISMATCH_LIMIT = 50;

export const USAGE_PERIODS_DEFAULT_LIMIT = 100;

export const USAGE_PERIODS_MAX_LIMIT = 500;

export type UsageReconciliationStatus = 'NOT_RUN' | 'RECONCILED' | 'NOT_RECONCILED';

export type UsageRollupMode = 'FULL' | 'INCREMENTAL' | 'REBUILD';

export interface UsageCounts {
  readonly consumed: number;
  readonly consumed_send: number;
  readonly consumed_historical: number;
  readonly reserved: number;
}

export interface UsageMismatch {
  readonly kind: 'PERIOD' | 'DAILY' | 'USAGE_EVENT' | 'ROLLUP_USAGE_EVENT';
  readonly tenant_id: string;
  readonly period_start: string | null;
  readonly expected: UsageCounts | number;
  readonly actual: UsageCounts | number | null;
}

export interface UsageMetricReconciliation {
  readonly metric_key: string;
  readonly product_key: BillableProductKey;
  readonly status: UsageReconciliationStatus;
  readonly watermark: string | null;
  readonly last_run_id: string | null;
  readonly buckets: { readonly source: number; readonly rollup: number; readonly pending: number; readonly compared: number; readonly mismatched: number };
  // Over the COMPARED (non-pending) buckets: the ledger and the roll-up must be equal.
  readonly compared_totals: { readonly allowance_usage: UsageCounts; readonly rollup: UsageCounts };
  readonly usage_event: {
    readonly event_type: string | null;
    readonly tenants: number;
    readonly mismatched_tenants: number;
    readonly allowance_usage_consumed_send: number;
    readonly usage_event_quantity: number;
  };
  readonly mismatch_count: number;
  readonly mismatches: readonly UsageMismatch[];
}

export interface UsageReconciliation {
  readonly product_key: BillableProductKey;
  readonly status: UsageReconciliationStatus;
  readonly checked_at: Date;
  readonly metrics: readonly UsageMetricReconciliation[];
}

export interface UsageMetricRunResult {
  readonly metric_key: string;
  readonly run_id: string;
  readonly mode: UsageRollupMode;
  readonly from_xid: string | null;
  readonly to_xid: string;
  readonly buckets_recomputed: number;
  readonly rows_scanned: number;
  readonly reconciliation: Exclude<UsageReconciliationStatus, 'NOT_RUN'>;
  readonly mismatch_count: number;
  readonly pending_bucket_count: number;
}

export type UsageRollupRunResult =
  | { readonly status: 'COMPLETED'; readonly metrics: readonly UsageMetricRunResult[] }
  | { readonly status: 'BUSY' | 'CONFLICT'; readonly metrics: readonly [] };

export interface UsageRollupRunOptions {
  /** REBUILD deletes every derived row of the metric and recomputes from the ledger. */
  readonly rebuild?: boolean;
  /**
   * Test / operator overlap: rescan from this xid instead of the stored watermark (an
   * overlapping window). Must not be above the stored watermark. Ignored on FULL / REBUILD.
   */
  readonly rescan_from_xid?: bigint;
  readonly now?: Date;
}

export interface UsagePeriodRow {
  readonly tenant_id: string;
  readonly metric_key: string;
  readonly product_key: string;
  readonly period_start: Date;
  readonly period_end: Date | null;
  readonly alignment: 'ALIGNED' | 'UNALIGNED';
  readonly subscription_id: string | null;
  readonly plan_version_id: string | null;
  readonly included_quantity: number | null;
  readonly unlimited: boolean | null;
  readonly counts: UsageCounts;
  // A row of this bucket was written after the last run: these counts are not yet current.
  readonly stale: boolean;
  readonly computed_at: Date;
  readonly days?: ReadonlyArray<{ readonly usage_date: string; readonly counts: UsageCounts }>;
}

export interface UsagePeriodsQuery {
  readonly product_key: BillableProductKey;
  readonly metric_key?: string;
  readonly tenant_id?: string;
  readonly from?: Date;
  readonly to?: Date;
  readonly include_daily?: boolean;
  readonly limit?: number;
}

export type UsagePeriodsResult =
  | { readonly ok: true; readonly reconciliation: UsageReconciliation; readonly periods: readonly UsagePeriodRow[]; readonly truncated: boolean }
  | { readonly ok: false; readonly reconciliation: UsageReconciliation };
