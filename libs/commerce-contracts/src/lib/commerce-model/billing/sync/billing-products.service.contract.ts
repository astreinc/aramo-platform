import { type BillingInterval, type BillingProvider } from './billing-product.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of billing-products.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export type BillingSyncStatus = 'PENDING' | 'SYNCED' | 'NEEDS_ATTENTION' | 'FAILED' | 'NOT_CONFIGURED';

/** Backoff of a transient failure; after the last step a person is needed (NEEDS_ATTENTION). */
export const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 3 * 3_600_000, 6 * 3_600_000];

/** A provider that is not configured is re-checked hourly (it syncs once its credentials are set). */
export const NOT_CONFIGURED_RECHECK_MS = 3_600_000;

export const LEASE_MS = 5 * 60_000;

export class BillingProductsError extends Error {
  constructor(
    readonly code: 'NOT_FOUND' | 'INVALID' | 'NOT_RETRYABLE',
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'BillingProductsError';
  }
}

export interface BillingProductView {
  provider: BillingProvider;
  interval: BillingInterval;
  product_id: string;
  origin: 'CREATED' | 'ADOPTED' | null;
  sync: null | {
    id: string;
    change_request_id: string;
    plan_version_id: string;
    status: BillingSyncStatus;
    attempts: number;
    store_state: string | null;
    last_error: string | null;
    synced_at: string | null;
    next_attempt_at: string;
  };
  /** The purchase link on THIS version (the channel sells it). */
  linked: boolean;
}

export interface MismatchEntry {
  plan_key: string;
  plan_version_id: string;
  provider: BillingProvider;
  interval: BillingInterval;
  product_id: string;
  country: string;
  currency: string;
  catalog_amount_minor: number;
  live_amount_minor: number | null;
  status: 'MATCH' | 'MISMATCH' | 'MISSING_IN_STORE' | 'STORE_PRICE_UNAVAILABLE';
}

export const BILLING_SYNC_TIMING = { BACKOFF_MS, NOT_CONFIGURED_RECHECK_MS, LEASE_MS };
