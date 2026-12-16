import 'reflect-metadata';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AramoExceptionFilter, RequestIdMiddleware } from '@aramo/common';
import {
  COMMERCE_S2S_KEY_ENV,
  COMMERCE_SERVICE_URL_ENV,
  COMMERCE_USAGE_MAX_EVENTS,
  COMMERCE_USAGE_TIMEOUT_MS,
  CommerceTransport,
  CommerceUsageClient,
  isUsageIngestResultV1,
  isUsageSummaryV1,
  usageIngestEventProblem,
  type CommerceS2sCaller,
  type UsageIngestEventV1,
} from '@aramo/commerce-contracts';
import { UsageIngestService } from '@aramo/subscription';

import { CommerceS2sRequestGuard } from '../app/s2s/commerce-s2s-request.guard.js';
import { UsageInternalController } from '../app/usage/usage-internal.controller.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 + F-2 (S5) — the usage contracts end to end over real HTTP: the product
// client signs, the real CommerceS2sRequestGuard verifies, UsageInternalController validates and answers from an
// in-memory stand-in for UsageIngestService (its SQL semantics: usage-ingest.service.spec in libs/subscription).
// The source of every event is the VERIFIED caller; refusals reach the caller as 503 (the relay keeps the batch).

const KEYS: Record<CommerceS2sCaller, string> = { ats: 'k-ats', sign: 'k-sign', org: 'k-org', documents: 'k-documents', platform: 'k-platform' };
const T1 = '11111111-1111-4111-8111-111111111111';
const E1 = '33333333-3333-4333-8333-333333333331';
const E2 = '33333333-3333-4333-8333-333333333332';
const AT = new Date('2026-12-16T10:00:00.000Z');

const metering = (event_id: string): UsageIngestEventV1 => ({ event_id, kind: 'metering', tenant_id: T1, event_type: 'pipeline.state_transition', quantity: 1, occurred_at: AT, idempotency_key: null, source_ref: null });
const ledger = (event_id: string): UsageIngestEventV1 => ({ event_id, kind: 'ledger', tenant_id: T1, event_type: 'sign.sms_otp', quantity: 1, occurred_at: AT, idempotency_key: 'sign-message:d1', source_ref: 'sign:envelope:e1' });

const fake = {
  ingest: vi.fn(async (_source: string, events: UsageIngestEventV1[]) => events.map((e) => ({ event_id: e.event_id, outcome: 'recorded' as const, reason: null }))),
  summary: vi.fn(async (tenant_id: string, as_of: Date) => ({ tenant_id, as_of, retained_count: 7 })),
};

describe('commerce usage contracts (clients ↔ guard ↔ controller over HTTP)', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [UsageInternalController],
      providers: [CommerceS2sRequestGuard, { provide: UsageIngestService, useValue: fake }, { provide: APP_FILTER, useClass: AramoExceptionFilter }],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    const requestId = new RequestIdMiddleware();
    app.use((req: express.Request, res: express.Response, next: express.NextFunction) => requestId.use(req as never, res as never, next));
    app.use(express.json({ limit: '1mb' }));
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${String((app.getHttpServer().address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    vi.unstubAllEnvs();
    for (const c of Object.keys(KEYS) as CommerceS2sCaller[]) vi.stubEnv(COMMERCE_S2S_KEY_ENV[c], KEYS[c]);
    vi.stubEnv(COMMERCE_SERVICE_URL_ENV, baseUrl);
    fake.ingest.mockClear();
    fake.summary.mockClear();
  });

  const client = (caller: CommerceS2sCaller) => new CommerceUsageClient(new CommerceTransport({ caller, timeoutMs: COMMERCE_USAGE_TIMEOUT_MS }));

  async function refusalOf(p: Promise<unknown>): Promise<{ status: number; reason: unknown }> {
    try {
      await p;
    } catch (e) {
      const err = e as { statusCode: number; context?: { details?: { reason?: unknown } } };
      return { status: err.statusCode, reason: err.context?.details?.reason };
    }
    throw new Error('expected a refusal');
  }

  it('US-1 ats delivers metering events: source = the verified caller, occurred_at arrives as a Date', async () => {
    const r = await client('ats').ingest([metering(E1), metering(E2)]);
    expect(r.results).toEqual([
      { event_id: E1, outcome: 'recorded', reason: null },
      { event_id: E2, outcome: 'recorded', reason: null },
    ]);
    expect(fake.ingest).toHaveBeenCalledTimes(1);
    const [source, events] = fake.ingest.mock.calls[0]!;
    expect(source).toBe('ats');
    expect(events[0]?.occurred_at).toEqual(AT);
    expect(events[0]?.occurred_at).toBeInstanceOf(Date);
  });

  it('US-2 sign delivers ledger events as source sign', async () => {
    await client('sign').ingest([ledger(E1)]);
    expect(fake.ingest.mock.calls[0]?.[0]).toBe('sign');
    expect(fake.ingest.mock.calls[0]?.[1][0]).toMatchObject({ idempotency_key: 'sign-message:d1', source_ref: 'sign:envelope:e1' });
  });

  it('US-3 a caller outside the route list is refused 403 (fail closed 503 at the client)', async () => {
    for (const caller of ['org', 'documents', 'platform'] as const) {
      expect(await refusalOf(client(caller).ingest([metering(E1)]))).toMatchObject({ status: 503, reason: 'status_403' });
    }
    expect(await refusalOf(client('sign').summary(T1, AT))).toMatchObject({ status: 503, reason: 'status_403' });
    expect(fake.ingest).not.toHaveBeenCalled();
  });

  it('US-4 an invalid event or a repeated event_id is 400 and nothing is recorded', async () => {
    expect(await refusalOf(client('ats').ingest([{ ...metering(E1), quantity: 0 }]))).toMatchObject({ status: 503, reason: 'status_400' });
    expect(await refusalOf(client('ats').ingest([metering(E1), metering(E1)]))).toMatchObject({ status: 503, reason: 'status_400' });
    expect(await refusalOf(client('sign').ingest([{ ...ledger(E1), source_ref: null }]))).toMatchObject({ status: 503, reason: 'status_400' });
    expect(fake.ingest).not.toHaveBeenCalled();
  });

  it('US-5 the client bounds the batch: empty is a no-op, over the max throws before any call', async () => {
    expect(await client('ats').ingest([])).toEqual({ results: [] });
    const many = Array.from({ length: COMMERCE_USAGE_MAX_EVENTS + 1 }, () => metering(E1));
    await expect(client('ats').ingest(many)).rejects.toBeInstanceOf(RangeError);
    expect(fake.ingest).not.toHaveBeenCalled();
  });

  it('US-6 summary (ats): the as_of reaches the service as a Date and the count returns', async () => {
    const s = await client('ats').summary(T1, AT);
    expect(s).toEqual({ tenant_id: T1, as_of: AT, retained_count: 7 });
    expect(fake.summary).toHaveBeenLastCalledWith(T1, AT);
  });

  it('US-7 a result naming an event that was not sent is malformed (the relay keeps the batch)', async () => {
    fake.ingest.mockResolvedValueOnce([{ event_id: E2, outcome: 'recorded', reason: null }]);
    expect(await refusalOf(client('ats').ingest([metering(E1)]))).toMatchObject({ status: 503 });
  });
});

describe('usage contract validators', () => {
  it('UV-1 usageIngestEventProblem names the first invalid field', () => {
    expect(usageIngestEventProblem(metering(E1))).toBeNull();
    expect(usageIngestEventProblem(ledger(E1))).toBeNull();
    expect(usageIngestEventProblem({ ...metering(E1), event_id: 'x' })).toBe('event_id');
    expect(usageIngestEventProblem({ ...metering(E1), kind: 'other' })).toBe('kind');
    expect(usageIngestEventProblem({ ...metering(E1), event_type: 'Bad Type' })).toBe('event_type');
    expect(usageIngestEventProblem({ ...metering(E1), quantity: 1.5 })).toBe('quantity');
    expect(usageIngestEventProblem({ ...metering(E1), occurred_at: '2026-12-16' })).toBe('occurred_at');
    expect(usageIngestEventProblem({ ...metering(E1), idempotency_key: 'k' })).toBe('idempotency_key');
    expect(usageIngestEventProblem({ ...ledger(E1), idempotency_key: '' })).toBe('idempotency_key');
    expect(usageIngestEventProblem({ ...ledger(E1), source_ref: 'x'.repeat(201) })).toBe('source_ref');
  });

  it('UV-2 result and summary guards', () => {
    expect(isUsageIngestResultV1({ results: [{ event_id: E1, outcome: 'duplicate', reason: null }] }, [E1])).toBe(true);
    expect(isUsageIngestResultV1({ results: [{ event_id: E1, outcome: 'lost', reason: null }] }, [E1])).toBe(false);
    expect(isUsageSummaryV1({ tenant_id: T1, as_of: AT, retained_count: 0 })).toBe(true);
    expect(isUsageSummaryV1({ tenant_id: T1, as_of: AT, retained_count: -1 })).toBe(false);
  });
});
