import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import type { UsageIngestEventV1 } from '@aramo/commerce-contracts';

import type { PrismaService } from '../lib/prisma/prisma.service.js';
import { UsageIngestService } from '../lib/usage/usage-ingest.service.js';
import type { UsageRecorder, UsageRecordResult } from '../lib/usage/usage-recorder.port.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 + F-2 (S5) — commerce's side of the product usage outboxes, against a
// recording Prisma and a fake ledger. The ON CONFLICT / recorded_at semantics against real Postgres are the S7
// integration carry.

const T = '0190dddd-0000-7000-8000-0000000000a1';
const E1 = '0190dddd-0000-7000-8000-0000000000e1';
const AT = new Date('2026-12-16T12:00:00.000Z');
const m: UsageIngestEventV1 = { event_id: E1, kind: 'metering', tenant_id: T, event_type: 'selection.state_transition', quantity: 2, occurred_at: AT, idempotency_key: null, source_ref: null };
const l: UsageIngestEventV1 = { ...m, kind: 'ledger', event_type: 'sign.sms_otp', quantity: 1, idempotency_key: 'k1', source_ref: 'sign:unit:sign.sms_otp' };

function setup(inserted = 1, ledgerResult: UsageRecordResult = { ok: true, entry_id: 'e', replayed: false, unit: 'sign.sms_otp', quantity: 1, unit_price_minor: 5, amount_minor: 5, currency: 'USD', period_start: AT, period_end: AT }) {
  const sql: Array<{ text: string; values: unknown[] }> = [];
  const prisma = {
    $executeRaw: vi.fn(async (t: TemplateStringsArray, ...values: unknown[]) => {
      sql.push({ text: t.join('?').replace(/\s+/g, ' ').trim(), values });
      return inserted;
    }),
    $queryRaw: vi.fn(async (t: TemplateStringsArray, ...values: unknown[]) => {
      sql.push({ text: t.join('?').replace(/\s+/g, ' ').trim(), values });
      return [{ n: 9n }];
    }),
  };
  const ledger: UsageRecorder = { check: vi.fn(), record: vi.fn(async () => ledgerResult) };
  return { svc: new UsageIngestService(prisma as unknown as PrismaService, ledger), sql, ledger };
}

describe('UsageIngestService', () => {
  it('UI-1 metering from ats: one idempotent UsageEvent insert carrying source, source_event_id and occurred_at', async () => {
    const { svc, sql } = setup(1);
    expect(await svc.ingest('ats', [m])).toEqual([{ event_id: E1, outcome: 'recorded', reason: null }]);
    expect(sql[0]?.text).toContain('INSERT INTO metering."UsageEvent"');
    expect(sql[0]?.text).toContain('ON CONFLICT (source, source_event_id) DO NOTHING');
    expect(sql[0]?.values.slice(1)).toEqual([T, 'selection.state_transition', 2, AT, 'ats', E1]);
  });

  it('UI-2 a metering replay (conflict, 0 rows) is a duplicate', async () => {
    const { svc } = setup(0);
    expect(await svc.ingest('ats', [m])).toEqual([{ event_id: E1, outcome: 'duplicate', reason: null }]);
  });

  it('UI-3 ledger from sign goes to the metered-usage ledger priced at occurred_at; replayed → duplicate', async () => {
    const { svc, ledger, sql } = setup();
    expect(await svc.ingest('sign', [l])).toEqual([{ event_id: E1, outcome: 'recorded', reason: null }]);
    expect(ledger.record).toHaveBeenCalledWith({ tenant_id: T, unit: 'sign.sms_otp', quantity: 1, idempotency_key: 'k1', source_ref: 'sign:unit:sign.sms_otp', occurred_at: AT });
    expect(sql).toEqual([]);
    const replay = setup(1, { ok: true, entry_id: 'e', replayed: true, unit: 'sign.sms_otp', quantity: 1, unit_price_minor: 5, amount_minor: 5, currency: 'USD', period_start: AT, period_end: AT });
    expect((await replay.svc.ingest('sign', [l]))[0]?.outcome).toBe('duplicate');
  });

  it('UI-4 a ledger refusal is answered refused with its stable reason', async () => {
    const { svc } = setup(1, { ok: false, reason: 'UNIT_NOT_SOLD', message: 'not sold' });
    expect(await svc.ingest('sign', [l])).toEqual([{ event_id: E1, outcome: 'refused', reason: 'UNIT_NOT_SOLD' }]);
  });

  it('UI-5 a kind the caller may not send is refused kind_not_allowed_for_caller and writes nothing', async () => {
    const { svc, sql, ledger } = setup();
    expect(await svc.ingest('sign', [m])).toEqual([{ event_id: E1, outcome: 'refused', reason: 'kind_not_allowed_for_caller' }]);
    expect(await svc.ingest('ats', [l])).toEqual([{ event_id: E1, outcome: 'refused', reason: 'kind_not_allowed_for_caller' }]);
    expect(sql).toEqual([]);
    expect(ledger.record).not.toHaveBeenCalled();
  });

  it('UI-6 summary counts on the commerce record time at or before as_of (F-2)', async () => {
    const { svc, sql } = setup();
    expect(await svc.summary(T, AT)).toEqual({ tenant_id: T, as_of: AT, retained_count: 9 });
    expect(sql[0]?.text).toContain('recorded_at <= ?');
    expect(sql[0]?.values).toEqual([T, AT]);
  });
});
