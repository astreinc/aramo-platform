// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of usage-provider-report.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// Sign usage / metered billing (Feature Parity D-2, A1) — delivers recorded usage to the billing
// provider's metered prices. Each UsageLedgerEntry has one UsageProviderReport row (PENDING at
// record time). A tick:
//   - claims due PENDING rows with a lease (a conditional UPDATE: concurrent ticks never send the
//     same row twice, and a crashed tick's row becomes due again when the lease ends);
//   - per row, OUTSIDE any transaction, reports one meter event keyed by the ledger entry id (the
//     provider de-duplicates on it, so a resend after a lost response never counts twice) under the
//     unit's deterministic meter event name (meterEventNameOf). The provider aggregates the
//     period's meter events into the ONE consolidated period invoice (Amendment A3): nothing here
//     charges a payment method per event;
//   - records the outcome: REPORTED; SKIPPED NOT_PROVIDER_BILLED (the subscription is not billed
//     by the provider, e.g. an Aramo-managed MANUAL subscription invoiced outside it: its usage is
//     in the period summary); FAILED OUTSIDE_PROVIDER_WINDOW (older than the provider accepts),
//     PROVIDER_REFUSED (a 4xx) or PROVIDER_RETRIES_EXHAUSTED; PENDING with a reason and a later
//     attempt for transient provider errors (exponential backoff). The provider's meters and metered
//     prices are set up outside Aramo (open decision D4) BEFORE the flag is turned on: an event
//     name with no meter is a provider 4xx (FAILED PROVIDER_REFUSED, visible to reconciliation).
// HELD (nothing claimed, nothing sent) while SIGN_USAGE_BILLING_ENABLED is not '1', while no
// provider key is configured, and for a live-mode key (live billing is not authorized; as the
// CCP-C1 command outbox). The ledger is never changed here.

export const USAGE_REPORT_BATCH = 50;

export const USAGE_REPORT_LEASE_MS = 5 * 60 * 1000;

export const USAGE_REPORT_MAX_ATTEMPTS = 10;

export const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;

export type UsageReportHold = 'DISABLED' | 'NOT_CONFIGURED' | 'LIVE_MODE';

export interface UsageReportTick {
  readonly held: UsageReportHold | null;
  readonly claimed: number;
  readonly reported: number;
  readonly skipped: number;
  readonly failed: number;
  readonly deferred: number;
}

export function usageReportBackoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** Math.max(0, attempts - 1));
}
