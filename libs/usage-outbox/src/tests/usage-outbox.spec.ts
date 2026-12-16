import { describe, expect, it, vi } from 'vitest';
import type { UsageIngestEventV1, UsageIngestResultV1 } from '@aramo/commerce-contracts';

import {
  ATS_USAGE_OUTBOX_TABLE,
  UsageOutboxRelay,
  UsageOutboxRelayWorker,
  USAGE_OUTBOX_STUCK_ATTEMPTS,
  recordAtsUsage,
  usageOutboxBackoffSeconds,
  usageOutboxRelayEnabled,
  usageOutboxRelayIntervalMs,
  type UsageOutboxSql,
} from '../index.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 (S5) — the product usage outboxes and their relay. Pure units: the
// writes against a recording $executeRaw, the relay against a recording raw-SQL fake and a fake commerce ingest.
// The claim / lease / SKIP LOCKED semantics against real Postgres are the S7 integration carry.

const T = '0190dddd-0000-7000-8000-0000000000a1';
const E1 = '0190dddd-0000-7000-8000-0000000000e1';
const E2 = '0190dddd-0000-7000-8000-0000000000e2';
const AT = new Date('2026-12-16T12:00:00.000Z');

function rawRecorder() {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const prisma = {
    $executeRaw: (t: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ sql: t.join('?').replace(/\s+/g, ' ').trim(), values });
      return 'UNAWAITED' as const;
    },
  };
  return { prisma, calls };
}

describe('usage outbox writes', () => {
  it('UO-1 recordAtsUsage returns the caller-composable UNAWAITED statement into ats_usage."UsageOutbox" (kind metering, DB NOW())', () => {
    const { prisma, calls } = rawRecorder();
    expect(recordAtsUsage(prisma, { tenant_id: T, event_type: 'submittal.state_transition', event_id: E1 })).toBe('UNAWAITED');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain('INSERT INTO ats_usage."UsageOutbox"');
    expect(calls[0]?.sql).toContain("'metering'");
    expect(calls[0]?.sql).toContain('NOW()');
    expect(calls[0]?.values).toEqual([E1, T, 'submittal.state_transition', 1]);
  });

  it('UO-2 recordAtsUsage without a domain event id mints a fresh uuid v7 per call', () => {
    const { prisma, calls } = rawRecorder();
    recordAtsUsage(prisma, { tenant_id: T, event_type: 'x', quantity: 3 });
    recordAtsUsage(prisma, { tenant_id: T, event_type: 'x', quantity: 3 });
    const [a, b] = [calls[0]?.values[0], calls[1]?.values[0]];
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
    expect(a).not.toBe(b);
    expect(calls[0]?.values[3]).toBe(3);
  });
});

interface Row {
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
const row = (event_id: string, attempts = 1, kind = 'metering'): Row => ({
  event_id,
  kind,
  tenant_id: T,
  event_type: 'pipeline.state_transition',
  quantity: 1,
  occurred_at: AT,
  idempotency_key: null,
  source_ref: null,
  attempts,
});

function fakeDb(claimed: Row[][]) {
  const exec: Array<{ sql: string; values: unknown[] }> = [];
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const db: UsageOutboxSql = {
    $queryRawUnsafe: (async (sql: string, ...values: unknown[]) => {
      queries.push({ sql, values });
      return claimed.shift() ?? [];
    }) as UsageOutboxSql['$queryRawUnsafe'],
    $executeRawUnsafe: async (sql: string, ...values: unknown[]) => {
      exec.push({ sql: sql.replace(/\s+/g, ' ').trim(), values });
      return 1;
    },
  };
  return { db, exec, queries };
}

function commerce(answer: (events: UsageIngestEventV1[]) => UsageIngestResultV1['results'] | Error) {
  const sent: UsageIngestEventV1[][] = [];
  return {
    sent,
    port: {
      ingest: vi.fn(async (events: UsageIngestEventV1[]) => {
        sent.push(events);
        const a = answer(events);
        if (a instanceof Error) throw a;
        return { results: a } as UsageIngestResultV1;
      }),
    },
  };
}

const log = () => {
  const lines: string[] = [];
  return { lines, warn: (m: string) => lines.push(m) };
};

describe('UsageOutboxRelay', () => {
  it('UR-1 an empty outbox is one claim and nothing else', async () => {
    const { db, exec, queries } = fakeDb([]);
    const c = commerce(() => []);
    const r = await new UsageOutboxRelay(db, ATS_USAGE_OUTBOX_TABLE, c.port, log()).drainOnce();
    expect(r).toEqual({ claimed: 0, delivered: 0, refused: 0, kept: 0 });
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(queries[0]?.values).toEqual([100, 120]);
    expect(c.port.ingest).not.toHaveBeenCalled();
    expect(exec).toEqual([]);
  });

  it('UR-2 answered rows (recorded / duplicate / refused) are deleted; a refusal is logged with its reason', async () => {
    const { db, exec } = fakeDb([[row(E1), row(E2, 1, 'ledger')]]);
    const c = commerce((ev) => [
      { event_id: ev[0]!.event_id, outcome: 'recorded', reason: null },
      { event_id: ev[1]!.event_id, outcome: 'refused', reason: 'UNIT_NOT_SOLD' },
    ] as UsageIngestResultV1['results']);
    const l = log();
    const r = await new UsageOutboxRelay(db, 'docs_usage."UsageOutbox"', c.port, l).drainOnce();
    expect(r).toEqual({ claimed: 2, delivered: 1, refused: 1, kept: 0 });
    expect(c.sent[0]?.map((e) => e.event_id)).toEqual([E1, E2]);
    expect(c.sent[0]?.[0]?.occurred_at).toEqual(AT);
    expect(exec).toHaveLength(1);
    expect(exec[0]?.sql).toBe('DELETE FROM docs_usage."UsageOutbox" WHERE event_id = ANY($1::uuid[])');
    expect(exec[0]?.values).toEqual([[E1, E2]]);
    expect(l.lines.some((x) => x.includes('usage_outbox_refused') && x.includes('UNIT_NOT_SOLD'))).toBe(true);
  });

  it('UR-3 a failed ingest keeps every row: lease cleared, backoff by attempts, bounded last_error', async () => {
    const { db, exec } = fakeDb([[row(E1, 1), row(E2, 3)]]);
    const c = commerce(() => new Error('x'.repeat(900)));
    const r = await new UsageOutboxRelay(db, ATS_USAGE_OUTBOX_TABLE, c.port, log()).drainOnce();
    expect(r).toEqual({ claimed: 2, delivered: 0, refused: 0, kept: 2 });
    expect(exec.every((e) => e.sql.startsWith('UPDATE ats_usage."UsageOutbox" SET lease_until = NULL'))).toBe(true);
    expect(exec.map((e) => [e.values[0], e.values[1]])).toEqual([
      [[E1], 30],
      [[E2], 120],
    ]);
    expect((exec[0]?.values[2] as string).length).toBe(500);
  });

  it('UR-4 a row commerce did not answer is kept (commerce_unanswered); the answered one is deleted', async () => {
    const { db, exec } = fakeDb([[row(E1), row(E2)]]);
    const c = commerce((ev) => [{ event_id: ev[0]!.event_id, outcome: 'duplicate', reason: null }] as UsageIngestResultV1['results']);
    const r = await new UsageOutboxRelay(db, ATS_USAGE_OUTBOX_TABLE, c.port, log()).drainOnce();
    expect(r).toEqual({ claimed: 2, delivered: 1, refused: 0, kept: 1 });
    expect(exec[0]?.sql.startsWith('DELETE')).toBe(true);
    expect(exec[1]?.values).toEqual([[E2], 30, 'commerce_unanswered']);
  });

  it('UR-5 rows never quarantine: past the stuck threshold a usage_outbox_stuck warning is logged and the row is kept', async () => {
    const { db, exec } = fakeDb([[row(E1, USAGE_OUTBOX_STUCK_ATTEMPTS + 2)]]);
    const l = log();
    await new UsageOutboxRelay(db, ATS_USAGE_OUTBOX_TABLE, commerce(() => new Error('503')).port, l).drainOnce();
    expect(exec.some((e) => e.sql.startsWith('DELETE'))).toBe(false);
    expect(l.lines.some((x) => x.includes('usage_outbox_stuck'))).toBe(true);
  });

  it('UR-0 the relay refuses a table that is not a usage outbox (the name is interpolated into SQL)', () => {
    const { db } = fakeDb([]);
    for (const t of ['ats_usage."UsageEvent"', 'x; DROP TABLE y', 'Ats."UsageOutbox"']) {
      expect(() => new UsageOutboxRelay(db, t, commerce(() => []).port, log())).toThrow('not a usage outbox table');
    }
  });

  it('UR-6 backoff is 30 s doubling, capped at one hour', () => {
    expect([1, 2, 3, 4, 7, 8, 50].map(usageOutboxBackoffSeconds)).toEqual([30, 60, 120, 240, 1920, 3600, 3600]);
  });

  it('UR-7 relay knobs: ON unless exactly 0; interval default 10 s with a 1 s floor', () => {
    expect(usageOutboxRelayEnabled({})).toBe(true);
    expect(usageOutboxRelayEnabled({ USAGE_OUTBOX_RELAY_ENABLED: 'false' })).toBe(true);
    expect(usageOutboxRelayEnabled({ USAGE_OUTBOX_RELAY_ENABLED: '0' })).toBe(false);
    expect(usageOutboxRelayIntervalMs({})).toBe(10_000);
    expect(usageOutboxRelayIntervalMs({ USAGE_OUTBOX_RELAY_INTERVAL_MS: '2500' })).toBe(2_500);
    expect(usageOutboxRelayIntervalMs({ USAGE_OUTBOX_RELAY_INTERVAL_MS: '10' })).toBe(10_000);
    expect(usageOutboxRelayIntervalMs({ USAGE_OUTBOX_RELAY_INTERVAL_MS: 'nope' })).toBe(10_000);
  });
});

describe('UsageOutboxRelayWorker', () => {
  const relayOf = (passes: Array<{ claimed: number; kept: number } | Error>) => {
    const drainOnce = vi.fn(async () => {
      const p = passes.shift() ?? { claimed: 0, kept: 0 };
      if (p instanceof Error) throw p;
      return { delivered: p.claimed - p.kept, refused: 0, ...p };
    });
    return { relay: { drainOnce } as unknown as UsageOutboxRelay, drainOnce };
  };

  it('UW-1 drains until a pass claims nothing', async () => {
    const { relay, drainOnce } = relayOf([{ claimed: 100, kept: 0 }, { claimed: 4, kept: 0 }]);
    expect(await new UsageOutboxRelayWorker(relay, 'ats', {}).tick()).toBe('RAN');
    expect(drainOnce).toHaveBeenCalledTimes(3);
  });

  it('UW-2 stops the tick when a pass kept a row (commerce unavailable)', async () => {
    const { relay, drainOnce } = relayOf([{ claimed: 3, kept: 3 }, { claimed: 9, kept: 0 }]);
    await new UsageOutboxRelayWorker(relay, 'ats', {}).tick();
    expect(drainOnce).toHaveBeenCalledTimes(1);
  });

  it('UW-3 a database error is logged and returns FAILED, never thrown', async () => {
    const { relay } = relayOf([new Error('db down')]);
    expect(await new UsageOutboxRelayWorker(relay, 'sign', {}).tick()).toBe('FAILED');
  });

  it('UW-4 OFF (USAGE_OUTBOX_RELAY_ENABLED=0) schedules nothing; ON schedules and shutdown clears', async () => {
    const { relay } = relayOf([]);
    const off = new UsageOutboxRelayWorker(relay, 'ats', { USAGE_OUTBOX_RELAY_ENABLED: '0' });
    off.onApplicationBootstrap();
    expect(off.scheduled).toBe(false);
    const on = new UsageOutboxRelayWorker(relay, 'ats', {});
    on.onApplicationBootstrap();
    expect(on.scheduled).toBe(true);
    await on.onApplicationShutdown();
    expect(on.scheduled).toBe(false);
    expect(await on.tick()).toBe('SKIPPED');
  });
});
