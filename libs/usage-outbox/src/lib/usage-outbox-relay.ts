import type { CommerceUsage, UsageIngestEventV1 } from '@aramo/commerce-contracts';

import { USAGE_OUTBOX_TABLE_RE, type UsageOutboxTable } from './usage-outbox.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 (S5) — the relay that drains a product usage outbox into commerce.
//
// ADR-0033 lease-safe shape (libs/events lease-safe-outbox.ts), kept dependency-free so ats-service and
// sign-service share it (libs/outbox-publisher is scope:ats):
//   claim   — FOR UPDATE SKIP LOCKED over the due rows (next_attempt_at <= now, no live lease), a DB-time lease
//             (lease_until = now() + lease) and attempts + 1, in ONE statement: two relays never deliver one row
//             at once; a relay that dies leaves the lease to expire;
//   deliver — one batched commerce ingest (idempotent on event_id / the ledger key, so a retry after a lost
//             answer is safe);
//   settle  — every row commerce answered (recorded / duplicate / refused) is deleted; a refusal is logged with its
//             reason. A row commerce did not answer, or a failed call (timeout, 503, malformed), keeps the row:
//             lease cleared, next_attempt_at = now() + backoff(attempts), last_error recorded.
// Rows NEVER quarantine (a dropped row is lost usage / billing): a row past USAGE_OUTBOX_STUCK_ATTEMPTS logs a
// `usage_outbox_stuck` warning on every pass until it delivers.

export const USAGE_OUTBOX_BATCH = 100;
export const USAGE_OUTBOX_LEASE_SECONDS = 120;
export const USAGE_OUTBOX_BACKOFF_BASE_SECONDS = 30;
export const USAGE_OUTBOX_BACKOFF_MAX_SECONDS = 3_600;
export const USAGE_OUTBOX_STUCK_ATTEMPTS = 10;

/** Seconds before the next attempt after `attempts` failed ones: 30 s, doubling, capped at 1 hour. */
export function usageOutboxBackoffSeconds(attempts: number): number {
  const n = Math.max(1, Math.min(attempts, 16));
  return Math.min(USAGE_OUTBOX_BACKOFF_BASE_SECONDS * 2 ** (n - 1), USAGE_OUTBOX_BACKOFF_MAX_SECONDS);
}

/** The raw-SQL surface the relay needs (any product Prisma client). */
export interface UsageOutboxSql {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

export interface UsageOutboxLog {
  warn(message: string): void;
}

interface ClaimedRow {
  event_id: string;
  kind: string;
  tenant_id: string;
  event_type: string;
  quantity: number;
  occurred_at: Date;
  idempotency_key: string | null;
  source_ref: string | null;
  attempts: number;
}

export interface UsageOutboxPass {
  claimed: number;
  delivered: number;
  refused: number;
  kept: number;
}

export class UsageOutboxRelay {
  private readonly batch: number;
  private readonly leaseSeconds: number;

  constructor(
    private readonly db: UsageOutboxSql,
    private readonly table: UsageOutboxTable,
    private readonly commerce: Pick<CommerceUsage, 'ingest'>,
    private readonly log: UsageOutboxLog,
    opts: { batch?: number; leaseSeconds?: number } = {},
  ) {
    if (!USAGE_OUTBOX_TABLE_RE.test(table)) throw new Error(`not a usage outbox table: ${table}`);
    this.batch = Math.max(1, Math.min(opts.batch ?? USAGE_OUTBOX_BATCH, 200));
    this.leaseSeconds = Math.max(10, opts.leaseSeconds ?? USAGE_OUTBOX_LEASE_SECONDS);
  }

  /** One pass: claim a batch, deliver it, settle it. Throws only on a database error (the worker logs it). */
  async drainOnce(): Promise<UsageOutboxPass> {
    const rows = await this.claim();
    if (rows.length === 0) return { claimed: 0, delivered: 0, refused: 0, kept: 0 };
    const events: UsageIngestEventV1[] = rows.map((r) => ({
      event_id: r.event_id,
      kind: r.kind as UsageIngestEventV1['kind'],
      tenant_id: r.tenant_id,
      event_type: r.event_type,
      quantity: Number(r.quantity),
      occurred_at: new Date(r.occurred_at),
      idempotency_key: r.idempotency_key,
      source_ref: r.source_ref,
    }));
    let answered: Map<string, { outcome: string; reason: string | null }>;
    try {
      const res = await this.commerce.ingest(events);
      answered = new Map(res.results.map((x) => [x.event_id, { outcome: x.outcome, reason: x.reason }]));
    } catch (e) {
      await this.keep(rows, boundedError(e));
      this.warnStuck(rows);
      return { claimed: rows.length, delivered: 0, refused: 0, kept: rows.length };
    }
    const done = rows.filter((r) => answered.has(r.event_id));
    const missing = rows.filter((r) => !answered.has(r.event_id));
    let refused = 0;
    for (const r of done) {
      const a = answered.get(r.event_id);
      if (a?.outcome === 'refused') {
        refused += 1;
        this.log.warn(JSON.stringify({ event: 'usage_outbox_refused', table: this.table, event_id: r.event_id, kind: r.kind, event_type: r.event_type, reason: a.reason }));
      }
    }
    if (done.length > 0) await this.db.$executeRawUnsafe(`DELETE FROM ${this.table} WHERE event_id = ANY($1::uuid[])`, done.map((r) => r.event_id));
    if (missing.length > 0) {
      await this.keep(missing, 'commerce_unanswered');
      this.warnStuck(missing);
    }
    return { claimed: rows.length, delivered: done.length - refused, refused, kept: missing.length };
  }

  private async claim(): Promise<ClaimedRow[]> {
    return this.db.$queryRawUnsafe<ClaimedRow[]>(
      `UPDATE ${this.table} AS o
          SET lease_until = now() + make_interval(secs => $2::int), attempts = o.attempts + 1
         FROM (SELECT event_id FROM ${this.table}
                WHERE next_attempt_at <= now() AND (lease_until IS NULL OR lease_until <= now())
                ORDER BY created_at, event_id
                LIMIT $1::int
                FOR UPDATE SKIP LOCKED) AS due
        WHERE o.event_id = due.event_id
    RETURNING o.event_id::text AS event_id, o.kind, o.tenant_id::text AS tenant_id, o.event_type, o.quantity,
              o.occurred_at, o.idempotency_key, o.source_ref, o.attempts`,
      this.batch,
      this.leaseSeconds,
    );
  }

  /** Release the lease and schedule the next attempt (backoff on the attempts already counted by the claim). */
  private async keep(rows: readonly ClaimedRow[], error: string): Promise<void> {
    const byDelay = new Map<number, string[]>();
    for (const r of rows) {
      const d = usageOutboxBackoffSeconds(Number(r.attempts));
      byDelay.set(d, [...(byDelay.get(d) ?? []), r.event_id]);
    }
    for (const [delay, ids] of byDelay) {
      await this.db.$executeRawUnsafe(
        `UPDATE ${this.table} SET lease_until = NULL, next_attempt_at = now() + make_interval(secs => $2::int), last_error = $3 WHERE event_id = ANY($1::uuid[])`,
        ids,
        delay,
        error,
      );
    }
  }

  private warnStuck(rows: readonly ClaimedRow[]): void {
    const stuck = rows.filter((r) => Number(r.attempts) >= USAGE_OUTBOX_STUCK_ATTEMPTS);
    if (stuck.length > 0) {
      this.log.warn(JSON.stringify({ event: 'usage_outbox_stuck', table: this.table, rows: stuck.length, max_attempts: Math.max(...stuck.map((r) => Number(r.attempts))) }));
    }
  }
}

function boundedError(e: unknown): string {
  const m = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return m.length > 500 ? m.slice(0, 500) : m;
}

// ── the worker knobs (ats-service and sign-service read the same names) ──

/** ON unless USAGE_OUTBOX_RELAY_ENABLED=0 (the outbox replaces an always-on write; off = usage waits in the outbox). */
export function usageOutboxRelayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['USAGE_OUTBOX_RELAY_ENABLED'] !== '0';
}

export const USAGE_OUTBOX_RELAY_DEFAULT_INTERVAL_MS = 10_000;
export const USAGE_OUTBOX_RELAY_MIN_INTERVAL_MS = 1_000;

export function usageOutboxRelayIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env['USAGE_OUTBOX_RELAY_INTERVAL_MS'] ?? USAGE_OUTBOX_RELAY_DEFAULT_INTERVAL_MS);
  return Number.isFinite(n) && n >= USAGE_OUTBOX_RELAY_MIN_INTERVAL_MS ? n : USAGE_OUTBOX_RELAY_DEFAULT_INTERVAL_MS;
}
