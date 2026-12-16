import { COMMERCE_UUID_RE } from '../plan-access/plan-access-contract.js';
import { CommerceTransport } from '../subscription/subscription-contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 / §3 (S5) — the usage ingest and the usage summary.
//
// Each product records usage in its OWN transactional outbox (ats: ats_usage."UsageOutbox"; sign:
// the Sign schema's UsageOutbox), in the same transaction as the domain write where the site has one; a relay in the product
// delivers the rows here in batches. Commerce owns metering."UsageEvent" and subscription."UsageLedgerEntry":
//   - kind `metering` → one metering."UsageEvent" row, idempotent on (source = the verified caller, event_id);
//     occurred_at is the time the product wrote the outbox row (carried, never the relay time);
//   - kind `ledger`   → the Sign metered-usage ledger (MeteredUsageService.record), idempotent on the ledger's own
//     (tenant_id, idempotency_key) — a replay with a different unit / quantity / source_ref is refused
//     IDEMPOTENCY_CONFLICT exactly as in-process today; priced at occurred_at.
// Each event is answered: recorded | duplicate (already recorded: nothing new) | refused (a permanent refusal with
// its stable reason — the relay logs it and does not retry). A transport failure answers nothing: the relay keeps
// every row of the batch and retries with backoff (never quarantined: a dropped row is lost billing).
//
// The usage summary (F-2): the tenant-reset CLI's PRESERVE check of metering."UsageEvent", counted as of the reset's
// start on the commerce RECORD time, so usage delivered by a relay during the reset never moves the count.

export const COMMERCE_USAGE_EVENTS_PATH = '/internal/commerce/usage-events';
export const COMMERCE_USAGE_SUMMARY_PATH = '/internal/commerce/usage/summary';
/** A batched ingest writes up to the batch limit inside commerce: 10 s, not the 1 s of the per-request reads. */
export const COMMERCE_USAGE_TIMEOUT_MS = 10_000;
export const COMMERCE_USAGE_MAX_EVENTS = 200;

export const USAGE_EVENT_KINDS = ['metering', 'ledger'] as const;
export type UsageEventKind = (typeof USAGE_EVENT_KINDS)[number];

export interface UsageIngestEventV1 {
  /** The outbox row id (uuid) — the durable idempotency anchor of a `metering` event. */
  event_id: string;
  kind: UsageEventKind;
  tenant_id: string;
  /** metering: the event type (e.g. 'selection.state_transition'); ledger: the metered unit (e.g. 'sign.sms_otp'). */
  event_type: string;
  quantity: number;
  occurred_at: Date;
  /** ledger only: the ledger idempotency key and the opaque source reference. */
  idempotency_key: string | null;
  source_ref: string | null;
}

export interface UsageIngestRequestV1 {
  events: UsageIngestEventV1[];
}

export type UsageIngestOutcome = 'recorded' | 'duplicate' | 'refused';

export interface UsageIngestResultV1 {
  results: { event_id: string; outcome: UsageIngestOutcome; reason: string | null }[];
}

export interface UsageSummaryV1 {
  tenant_id: string;
  as_of: Date;
  /** metering."UsageEvent" rows of the tenant recorded at or before as_of. */
  retained_count: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const EVENT_TYPE_RE = /^[a-z][a-z0-9_.-]{0,127}$/;

/** The first invalid field of an ingest event (null: valid). */
export function usageIngestEventProblem(v: unknown): string | null {
  if (!isObj(v)) return 'event';
  if (typeof v['event_id'] !== 'string' || !COMMERCE_UUID_RE.test(v['event_id'])) return 'event_id';
  if (!(USAGE_EVENT_KINDS as readonly unknown[]).includes(v['kind'])) return 'kind';
  if (typeof v['tenant_id'] !== 'string' || !COMMERCE_UUID_RE.test(v['tenant_id'])) return 'tenant_id';
  if (typeof v['event_type'] !== 'string' || !EVENT_TYPE_RE.test(v['event_type'])) return 'event_type';
  if (typeof v['quantity'] !== 'number' || !Number.isInteger(v['quantity']) || v['quantity'] < 1 || v['quantity'] > 1_000_000) return 'quantity';
  if (!(v['occurred_at'] instanceof Date) || Number.isNaN(v['occurred_at'].getTime())) return 'occurred_at';
  const ledger = v['kind'] === 'ledger';
  for (const f of ['idempotency_key', 'source_ref'] as const) {
    const x = v[f];
    if (ledger ? typeof x !== 'string' || x.length === 0 || x.length > 200 : x !== null) return f;
  }
  return null;
}

export function isUsageIngestResultV1(v: unknown, sent: readonly string[]): v is UsageIngestResultV1 {
  if (!isObj(v) || !Array.isArray(v['results'])) return false;
  const ids = new Set(sent);
  return v['results'].every(
    (r) =>
      isObj(r) &&
      typeof r['event_id'] === 'string' &&
      ids.has(r['event_id']) &&
      (r['outcome'] === 'recorded' || r['outcome'] === 'duplicate' || r['outcome'] === 'refused') &&
      (r['reason'] === null || typeof r['reason'] === 'string'),
  );
}

export function isUsageSummaryV1(v: unknown): v is UsageSummaryV1 {
  return isObj(v) && typeof v['tenant_id'] === 'string' && v['as_of'] instanceof Date && typeof v['retained_count'] === 'number' && Number.isInteger(v['retained_count']) && v['retained_count'] >= 0;
}

/** The product side: deliver a batch; read the summary (ats only, F-2). */
export interface CommerceUsage {
  ingest(events: readonly UsageIngestEventV1[]): Promise<UsageIngestResultV1>;
  summary(tenant_id: string, as_of: Date): Promise<UsageSummaryV1>;
}

export const COMMERCE_USAGE = Symbol.for('aramo.commerce.Usage');

export class CommerceUsageClient implements CommerceUsage {
  /** The transport must be built with timeoutMs COMMERCE_USAGE_TIMEOUT_MS (CommerceSubscriptionsModule does). */
  constructor(private readonly t: CommerceTransport) {}

  async ingest(events: readonly UsageIngestEventV1[]): Promise<UsageIngestResultV1> {
    if (events.length === 0) return { results: [] };
    if (events.length > COMMERCE_USAGE_MAX_EVENTS) throw new RangeError(`at most ${String(COMMERCE_USAGE_MAX_EVENTS)} usage events per batch`);
    const sent = events.map((e) => e.event_id);
    const o = await this.t.command(COMMERCE_USAGE_EVENTS_PATH, { events }, (x) => isUsageIngestResultV1(x, sent));
    return o as unknown as UsageIngestResultV1;
  }

  async summary(tenant_id: string, as_of: Date): Promise<UsageSummaryV1> {
    const o = await this.t.read(COMMERCE_USAGE_SUMMARY_PATH, { tenant_id, as_of: as_of.toISOString() }, (x) => x['tenant_id'] === tenant_id && typeof x['retained_count'] === 'number');
    const as = typeof o['as_of'] === 'string' ? new Date(o['as_of']) : o['as_of'];
    const v = { ...o, as_of: as };
    if (!isUsageSummaryV1(v)) throw this.t.fail('commerce_malformed');
    return v;
  }
}
