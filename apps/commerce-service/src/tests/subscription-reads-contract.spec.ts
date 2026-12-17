import 'reflect-metadata';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AramoExceptionFilter, RequestIdMiddleware } from '@aramo/common';
import {
  COMMERCE_ALLOWANCE_RESERVE_PATH,
  COMMERCE_LEGAL_ACCEPTANCES_PATH,
  COMMERCE_S2S_KEY_ENV,
  COMMERCE_SERVICE_URL_ENV,
  CommerceAccountsClient,
  CommerceAllowancesClient,
  CommerceBillingRegionsClient,
  CommerceCapacityClient,
  CommerceFreePersonalClient,
  CommerceLegalAcceptancesClient,
  CommerceLegalNoticesClient,
  CommerceSeatLimitsClient,
  CommerceTemplatePlansClient,
  CommerceTransport,
  LEGAL_DOCUMENTS,
  buildCommercePost,
  decodeCommerceWire,
  encodeCommerceWire,
  type CommerceS2sCaller,
} from '@aramo/commerce-contracts';
import {
  AllowanceService,
  BillingRegionService,
  CapacityService,
  FreePersonalSubscriptionService,
  LegalAcceptanceService,
  LegalChangeNoticeRepository,
  SeatBillingService,
  SignTemplateEntitlementService,
  SubscriptionLifecycleService,
} from '@aramo/subscription';

import { CommerceS2sRequestGuard } from '../app/s2s/commerce-s2s-request.guard.js';
import { SubscriptionReadsInternalController } from '../app/subscription-reads/subscription-reads-internal.controller.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S3 — the subscription read/command contracts end to end over real HTTP: each
// caller-side client signs, the real CommerceS2sRequestGuard verifies, SubscriptionReadsInternalController answers
// from in-memory stand-ins for the libs/subscription services (their Prisma semantics stay covered by the
// subscription specs). Dates survive the wire with their type; POST bodies are bound to the signature; every refusal
// reaches the caller as 503 COMMERCE_SERVICE_UNAVAILABLE (fail closed).

const KEYS: Record<CommerceS2sCaller, string> = { ats: 'k-ats', sign: 'k-sign', org: 'k-org', documents: 'k-documents', platform: 'k-platform' };
const T1 = '11111111-1111-4111-8111-111111111111';
const U1 = '22222222-2222-4222-8222-222222222222';
const AT = new Date('2026-12-16T10:00:00.000Z');
const PERIOD_END = new Date('2027-01-01T00:00:00.000Z');
const DOC = LEGAL_DOCUMENTS[0]!;

const status = { subscribed: true, plan_key: 'sign.business', allowance: 10, used: 3, reserved: 1, remaining: 6, period_end: PERIOD_END };

const fakes = {
  lifecycle: {
    account: vi.fn(async () => ({ subscription: { plan_key: 'sign.business', current_period_end: PERIOD_END }, allowance: status, storage: null, billing_available: true })),
    recentBillingEvents: vi.fn(async () => [{ event_type: 'invoice.paid', outcome: 'APPLIED', detail: null, event_created_at: AT, received_at: AT }]),
  },
  templatePlans: { of: vi.fn(async () => ({ kind: 'INCLUDED', limit: 5 })) },
  free: { ensure: vi.fn(async () => ({ ok: true, created: false })) },
  allowances: {
    getStatus: vi.fn(async () => status),
    reserve: vi.fn(async () => ({ ok: true, status })),
    consume: vi.fn(async () => 'CONSUMED' as const),
    release: vi.fn(async () => true),
    staleReservations: vi.fn(async () => ['send-a', 'send-b', 'send-c']),
  },
  capacity: { reserve: vi.fn(async () => ({ ok: true })), release: vi.fn(async () => false) },
  seats: { seatLimit: vi.fn(async () => 7) },
  legal: {
    record: vi.fn(async () => undefined),
    acceptedBy: vi.fn(async () => [{ document_key: DOC.key, version: DOC.version, sha256: DOC.sha256 }]),
    recordInApp: vi.fn(async () => 'RECORDED' as const),
  },
  notices: {
    recordInService: vi.fn(async () => undefined),
    acknowledgedInService: vi.fn(async () => new Set(['sign.privacy_policy@1.1', 'sign.terms_of_service@2.0'])),
  },
  regions: { get: vi.fn(async () => null) },
};

describe('commerce subscription contracts (clients ↔ guard ↔ controller over HTTP)', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SubscriptionReadsInternalController],
      providers: [
        CommerceS2sRequestGuard,
        { provide: SubscriptionLifecycleService, useValue: fakes.lifecycle },
        { provide: SignTemplateEntitlementService, useValue: fakes.templatePlans },
        { provide: FreePersonalSubscriptionService, useValue: fakes.free },
        { provide: AllowanceService, useValue: fakes.allowances },
        { provide: CapacityService, useValue: fakes.capacity },
        { provide: SeatBillingService, useValue: fakes.seats },
        { provide: LegalAcceptanceService, useValue: fakes.legal },
        { provide: LegalChangeNoticeRepository, useValue: fakes.notices },
        { provide: BillingRegionService, useValue: fakes.regions },
        { provide: APP_FILTER, useClass: AramoExceptionFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    const requestId = new RequestIdMiddleware();
    app.use((req: express.Request, res: express.Response, next: express.NextFunction) => requestId.use(req as never, res as never, next));
    app.use(express.json());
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
    for (const group of Object.values(fakes)) for (const fn of Object.values(group)) (fn as ReturnType<typeof vi.fn>).mockClear();
  });

  const transport = (caller: CommerceS2sCaller | undefined) => new CommerceTransport(caller === undefined ? {} : { caller });

  async function refusalOf(p: Promise<unknown>): Promise<{ status: number; code: string; reason: unknown }> {
    try {
      await p;
    } catch (e) {
      const err = e as { statusCode: number; code: string; context?: { details?: { reason?: unknown } } };
      return { status: err.statusCode, code: err.code, reason: err.context?.details?.reason };
    }
    throw new Error('expected a refusal');
  }

  it('the wire codec keeps Dates typed and drops undefined fields', () => {
    const wire = encodeCommerceWire({ a: AT, b: undefined, c: [PERIOD_END, { d: null }] });
    expect(JSON.parse(JSON.stringify(wire))).toEqual({ a: { $date: AT.toISOString() }, c: [{ $date: PERIOD_END.toISOString() }, { d: null }] });
    expect(decodeCommerceWire(JSON.parse(JSON.stringify(wire)))).toEqual({ a: AT, c: [PERIOD_END, { d: null }] });
  });

  it('account (sign, platform): the view arrives with real Dates; `at` reaches the service', async () => {
    for (const caller of ['sign', 'platform'] as const) {
      const v = await new CommerceAccountsClient(transport(caller)).account(T1, 'sign', 'esign.envelopes', AT);
      expect(v.subscription?.current_period_end).toEqual(PERIOD_END);
      expect(v.allowance).toMatchObject({ remaining: 6 });
      expect((v.allowance as { period_end: Date }).period_end).toBeInstanceOf(Date);
    }
    expect(fakes.lifecycle.account).toHaveBeenLastCalledWith(T1, 'sign', 'esign.envelopes', AT);
  });

  it('billing events (platform only) and the limit parameter', async () => {
    const ev = await new CommerceAccountsClient(transport('platform')).recentBillingEvents(T1, 5);
    expect(ev).toEqual([{ event_type: 'invoice.paid', outcome: 'APPLIED', detail: null, event_created_at: AT, received_at: AT }]);
    expect(fakes.lifecycle.recentBillingEvents).toHaveBeenLastCalledWith(T1, 5);
    await new CommerceAccountsClient(transport('platform')).recentBillingEvents(T1);
    expect(fakes.lifecycle.recentBillingEvents).toHaveBeenLastCalledWith(T1);
    expect(await refusalOf(new CommerceAccountsClient(transport('sign')).recentBillingEvents(T1))).toMatchObject({ status: 503, reason: 'status_403' });
  });

  it('template plan and free personal subscription (sign)', async () => {
    expect(await new CommerceTemplatePlansClient(transport('sign')).of(T1)).toEqual({ kind: 'INCLUDED', limit: 5 });
    expect(fakes.templatePlans.of).toHaveBeenLastCalledWith(T1);
    const out = await new CommerceFreePersonalClient(transport('sign')).ensure({ tenant_id: T1, product_key: 'sign', tenant_kind: 'PERSONAL', tenant_status: 'ACTIVE', mode: 'open', at: AT });
    expect(out).toEqual({ ok: true, created: false });
    expect(fakes.free.ensure).toHaveBeenLastCalledWith({ tenant_id: T1, product_key: 'sign', tenant_kind: 'PERSONAL', tenant_status: 'ACTIVE', mode: 'open', at: AT });
  });

  it('allowance status (sign, ats) and R-9 reserve → consume / release (sign only)', async () => {
    for (const caller of ['sign', 'ats'] as const) {
      expect(await new CommerceAllowancesClient(transport(caller)).getStatus(T1, 'sign', 'esign.envelopes')).toEqual(status);
    }
    const a = new CommerceAllowancesClient(transport('sign'));
    const key = { tenant_id: T1, product_key: 'sign' as const, allowance_key: 'esign.envelopes', send_key: 'env-1' };
    expect(await a.reserve({ ...key, at: AT, ttl_ms: 60_000 })).toEqual({ ok: true, status });
    expect(fakes.allowances.reserve).toHaveBeenLastCalledWith({ ...key, at: AT, ttl_ms: 60_000 });
    expect(await a.consume({ ...key, usage_event_type: 'esign.envelope.sent' })).toBe('CONSUMED');
    expect(await a.release(key)).toBe(true);
    expect(await refusalOf(new CommerceAllowancesClient(transport('ats')).reserve(key))).toMatchObject({ status: 503, reason: 'status_403' });
  });

  it('resolveStale: commerce lists the stale keys, the caller decides each (consume / release / leave)', async () => {
    fakes.allowances.consume.mockResolvedValueOnce('CONSUMED');
    const decide: Record<string, 'ACCEPTED' | 'NOT_ACCEPTED' | 'UNKNOWN'> = { 'send-a': 'ACCEPTED', 'send-b': 'NOT_ACCEPTED', 'send-c': 'UNKNOWN' };
    const tally = await new CommerceAllowancesClient(transport('sign')).resolveStale({
      tenant_id: T1,
      product_key: 'sign',
      allowance_key: 'esign.envelopes',
      usage_event_type: 'esign.envelope.sent',
      at: AT,
      outcome: async (k: string) => decide[k]!,
    });
    expect(tally).toEqual({ consumed: 1, released: 1, unknown: 1 });
    expect(fakes.allowances.staleReservations).toHaveBeenLastCalledWith(T1, 'sign', 'esign.envelopes', AT);
    expect(fakes.allowances.consume).toHaveBeenCalledTimes(1);
    expect(fakes.allowances.release).toHaveBeenCalledTimes(1);
  });

  it('capacity (sign), seat limit (org, R-10), billing region (org)', async () => {
    const c = new CommerceCapacityClient(transport('sign'));
    const ck = { tenant_id: T1, product_key: 'sign' as const, capacity_key: 'esign.storage_bytes', ref: 'upload-1' };
    expect(await c.reserve({ ...ck, quantity: 1024, enforce: true })).toEqual({ ok: true });
    expect(await c.release(ck)).toBe(false);
    expect(await new CommerceSeatLimitsClient(transport('org')).seatLimit(T1, 'sign')).toBe(7);
    fakes.seats.seatLimit.mockResolvedValueOnce(null as never);
    expect(await new CommerceSeatLimitsClient(transport('org')).seatLimit(T1, 'sign')).toBeNull();
    expect(await new CommerceBillingRegionsClient(transport('org')).get('IN')).toBeNull();
    expect(fakes.regions.get).toHaveBeenLastCalledWith('IN');
    expect(await refusalOf(new CommerceSeatLimitsClient(transport('sign')).seatLimit(T1, 'sign'))).toMatchObject({ status: 503, reason: 'status_403' });
  });

  it('legal acceptances (org, sign): the server resolves its own registry entry; a mismatched hash is refused', async () => {
    const l = new CommerceLegalAcceptancesClient(transport('org'));
    const input = { document: DOC, context: 'SIGNUP' as const, context_ref: 'signup-1', tenant_id: T1, user_id: U1, subject_email: 'owner@example.test', accepted_at: AT };
    await l.record(input);
    expect(fakes.legal.record).toHaveBeenLastCalledWith(expect.objectContaining({ document: DOC, accepted_at: AT, tenant_id: T1 }));
    expect(await refusalOf(l.record({ ...input, document: { ...DOC, sha256: '0'.repeat(64) } }))).toMatchObject({ status: 503, reason: 'status_400' });
    expect(fakes.legal.record).toHaveBeenCalledTimes(1);
    const s = new CommerceLegalAcceptancesClient(transport('sign'));
    expect(await s.acceptedBy({ tenant_id: T1, user_id: U1, keys: [DOC.key] })).toEqual([{ document_key: DOC.key, version: DOC.version, sha256: DOC.sha256 }]);
    expect(await s.recordInApp({ document: DOC, tenant_id: T1, user_id: U1, subject_email: null, ip: null, user_agent: null, accepted_at: AT })).toBe('RECORDED');
    expect(await refusalOf(new CommerceLegalAcceptancesClient(transport('org')).recordInApp({ document: DOC, tenant_id: T1, user_id: U1, subject_email: null, ip: null, user_agent: null, accepted_at: AT }))).toMatchObject({ reason: 'status_403' });
  });

  it('legal change notices (sign): event recorded with its `now`; acknowledged keys come back as a Set', async () => {
    const n = new CommerceLegalNoticesClient(transport('sign'));
    const notice = { document_key: 'sign.terms_of_service', version: '2.0', effective_date: '2026-11-02', user_id: U1, tenant_id: T1, event: 'SHOWN' as const };
    await n.recordInService(notice, AT);
    expect(fakes.notices.recordInService).toHaveBeenLastCalledWith(notice, AT);
    const acked = await n.acknowledgedInService(U1, [{ document_key: 'sign.terms_of_service', version: '2.0' }]);
    expect(acked).toEqual(new Set(['sign.privacy_policy@1.1', 'sign.terms_of_service@2.0']));
  });

  it('the body is bound to the signature: a swapped body is refused 401 and never reaches the service', async () => {
    const body = encodeCommerceWire({ tenant_id: T1, product_key: 'sign', allowance_key: 'esign.envelopes', send_key: 'env-1' }) as object;
    const r = buildCommercePost({ baseUrl, path: COMMERCE_ALLOWANCE_RESERVE_PATH, body, caller: 'sign', secret: KEYS.sign, nowSec: Math.floor(Date.now() / 1000) });
    const res = await fetch(r.url, { method: 'POST', headers: r.headers, body: JSON.stringify({ ...body, send_key: 'env-2' }) });
    expect(res.status).toBe(401);
    expect(fakes.allowances.reserve).not.toHaveBeenCalled();
  });

  it('fails closed: wrong key (401), unset key, no caller, unreachable, malformed answer', async () => {
    const body = { document: DOC, context: 'SIGNUP', context_ref: 'x', tenant_id: null, user_id: null, subject_email: null, accepted_at: AT };
    const r = buildCommercePost({ baseUrl, path: COMMERCE_LEGAL_ACCEPTANCES_PATH, body: encodeCommerceWire(body) as object, caller: 'org', secret: 'wrong', nowSec: Math.floor(Date.now() / 1000) });
    expect((await fetch(r.url, { method: 'POST', headers: r.headers, body: r.body })).status).toBe(401);
    vi.stubEnv(COMMERCE_S2S_KEY_ENV.sign, '');
    expect(await refusalOf(new CommerceAccountsClient(transport('sign')).account(T1, 'sign', 'esign.envelopes'))).toEqual({ status: 503, code: 'COMMERCE_SERVICE_UNAVAILABLE', reason: 'not_configured' });
    expect(await refusalOf(new CommerceSeatLimitsClient(transport(undefined)).seatLimit(T1, 'sign'))).toMatchObject({ status: 503, reason: 'not_configured' });
    vi.stubEnv(COMMERCE_SERVICE_URL_ENV, 'http://127.0.0.1:1');
    expect(await refusalOf(new CommerceSeatLimitsClient(transport('org')).seatLimit(T1, 'sign'))).toMatchObject({ status: 503, reason: 'commerce_unreachable' });
    const lying = new CommerceTransport({ caller: 'org', fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ seat_limit: -1 }) }) });
    expect(await refusalOf(new CommerceSeatLimitsClient(lying).seatLimit(T1, 'sign'))).toMatchObject({ status: 503, reason: 'commerce_malformed' });
  });

  it('a malformed parameter is 400 at commerce (→ 503 status_400 at the caller)', async () => {
    expect(await refusalOf(new CommerceAccountsClient(transport('sign')).account('not-a-uuid', 'sign', 'esign.envelopes'))).toMatchObject({ status: 503, reason: 'status_400' });
    expect(await refusalOf(new CommerceBillingRegionsClient(transport('org')).get('india'))).toMatchObject({ status: 503, reason: 'status_400' });
    expect(fakes.lifecycle.account).not.toHaveBeenCalled();
  });
});
