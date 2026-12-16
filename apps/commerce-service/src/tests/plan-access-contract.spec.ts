import 'reflect-metadata';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AramoExceptionFilter, RequestIdMiddleware } from '@aramo/common';
import {
  COMMERCE_GRANTS_PATH,
  COMMERCE_S2S_KEY_ENV,
  COMMERCE_SERVICE_URL_ENV,
  COMMERCE_TENANT_CAPABILITIES_PATH,
  CommercePlanAccessHttpClient,
  buildCommercePost,
  type Capability,
  type CommerceS2sCaller,
} from '@aramo/commerce-contracts';
import { EntitlementRepository } from '@aramo/entitlement';

import { PlanAccessInternalController } from '../app/plan-access/plan-access-internal.controller.js';
import { CommerceS2sRequestGuard } from '../app/s2s/commerce-s2s-request.guard.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S2 — the plan-access contracts end to end over real HTTP: the caller-side
// CommercePlanAccessHttpClient signs, the real CommerceS2sRequestGuard verifies, PlanAccessInternalController
// answers from an in-memory stand-in for the entitlement repository (the Prisma semantics are covered by the
// entitlement specs). Every refusal reaches the caller as 503 COMMERCE_SERVICE_UNAVAILABLE (fail closed).

const KEYS: Record<CommerceS2sCaller, string> = { ats: 'k-ats', sign: 'k-sign', org: 'k-org', documents: 'k-documents', platform: 'k-platform' };
const T1 = '11111111-1111-4111-8111-111111111111';

/** Rows: tenant → capability → revoked. */
class FakeEntitlements {
  rows = new Map<string, Map<Capability, boolean>>();
  grants: unknown[] = [];

  async getCapabilities(tenantId: string): Promise<Set<Capability>> {
    const m = this.rows.get(tenantId) ?? new Map<Capability, boolean>();
    return new Set([...m].filter(([, revoked]) => !revoked).map(([c]) => c));
  }

  async listTenantIdsWithCapabilityPage(capability: Capability, after: string | null, limit: number) {
    const all = [...this.rows].filter(([, m]) => m.get(capability) === false).map(([t]) => t).sort();
    const rest = after === null ? all : all.filter((t) => t > after);
    const page = rest.slice(0, limit);
    return { tenant_ids: page, next_after: rest.length > limit ? (page[page.length - 1] ?? null) : null };
  }

  async grantCapabilities(args: { tenant_id: string; capabilities: readonly Capability[]; granted_source: string; granted_by?: string | null }) {
    this.grants.push(args);
    const m = this.rows.get(args.tenant_id) ?? new Map<Capability, boolean>();
    this.rows.set(args.tenant_id, m);
    const out = { granted: [] as Capability[], already_held: [] as Capability[], withheld_revoked: [] as Capability[] };
    for (const c of args.capabilities) {
      const cur = m.get(c);
      if (cur === undefined) {
        m.set(c, false);
        out.granted.push(c);
      } else if (cur) out.withheld_revoked.push(c);
      else out.already_held.push(c);
    }
    return out;
  }
}

function tenantId(n: number): string {
  return `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
}

describe('commerce plan-access contracts (client ↔ guard ↔ controller over HTTP)', () => {
  let app: INestApplication;
  let baseUrl: string;
  const repo = new FakeEntitlements();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [PlanAccessInternalController],
      providers: [CommerceS2sRequestGuard, { provide: EntitlementRepository, useValue: repo }, { provide: APP_FILTER, useClass: AramoExceptionFilter }],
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
    repo.rows.clear();
    repo.grants = [];
  });

  const client = (caller: CommerceS2sCaller | undefined, onFailure?: (r: string) => void) =>
    new CommercePlanAccessHttpClient({ ...(caller === undefined ? {} : { caller }), ...(onFailure ? { onFailure } : {}) });

  async function refusalOf(p: Promise<unknown>): Promise<{ status: number; code: string; reason: unknown }> {
    try {
      await p;
    } catch (e) {
      const err = e as { statusCode: number; code: string; context?: { details?: { reason?: unknown } } };
      return { status: err.statusCode, code: err.code, reason: err.context?.details?.reason };
    }
    throw new Error('expected a refusal');
  }

  it('reads a tenant’s non-revoked capabilities, for every listed caller', async () => {
    repo.rows.set(T1, new Map<Capability, boolean>([['sign', false], ['ats', true]]));
    for (const caller of ['ats', 'sign', 'org', 'documents', 'platform'] as const) {
      expect([...(await client(caller).getCapabilities(T1))]).toEqual(['sign']);
    }
  });

  it('pages capability → tenants until next_after is null (D-14), ascending', async () => {
    const ids = Array.from({ length: 2_345 }, (_, i) => tenantId(i + 1));
    for (const t of ids) repo.rows.set(t, new Map<Capability, boolean>([['intelligence', false]]));
    repo.rows.set(tenantId(9_999), new Map<Capability, boolean>([['intelligence', true]]));
    const spy = vi.spyOn(repo, 'listTenantIdsWithCapabilityPage');
    expect(await client('ats').listTenantIdsWithCapability('intelligence')).toEqual(ids);
    expect(spy).toHaveBeenCalledTimes(3);
    spy.mockRestore();
  });

  it('grants (R-11): org signup and platform provisioning; the resurrection guard reaches the caller', async () => {
    repo.rows.set(T1, new Map<Capability, boolean>([['ats', true]]));
    const out = await client('org').grantCapabilities({ tenant_id: T1, capabilities: ['sign', 'ats'], granted_source: 'SIGNUP' });
    expect(out).toEqual({ granted: ['sign'], already_held: [], withheld_revoked: ['ats'] });
    expect(repo.grants).toEqual([{ tenant_id: T1, capabilities: ['sign', 'ats'], granted_source: 'SIGNUP', granted_by: null }]);
    const again = await client('platform').grantCapabilities({ tenant_id: T1, capabilities: ['sign'], granted_source: 'PROVISIONING', granted_by: 'op-1' });
    expect(again).toEqual({ granted: [], already_held: ['sign'], withheld_revoked: [] });
  });

  it('an empty grant is a no-op without a round trip', async () => {
    expect(await client('org').grantCapabilities({ tenant_id: T1, capabilities: [], granted_source: 'SIGNUP' })).toEqual({ granted: [], already_held: [], withheld_revoked: [] });
    expect(repo.grants).toEqual([]);
  });

  it('fails closed: a caller the route does not list (403 at commerce) → 503 status_403', async () => {
    const reasons: string[] = [];
    expect(await refusalOf(client('sign', (r) => reasons.push(r)).listTenantIdsWithCapability('ats'))).toEqual({ status: 503, code: 'COMMERCE_SERVICE_UNAVAILABLE', reason: 'status_403' });
    expect(await refusalOf(client('ats').grantCapabilities({ tenant_id: T1, capabilities: ['sign'], granted_source: 'SIGNUP' }))).toMatchObject({ status: 503, reason: 'status_403' });
    expect(reasons).toEqual(['status_403']);
  });

  it('fails closed: a wrong key (401 at commerce), an unset key, no caller', async () => {
    // The caller and commerce-service share this process's env, so a wrong key is signed by hand.
    const r = buildCommercePost({ baseUrl, path: COMMERCE_GRANTS_PATH, body: { tenant_id: T1, capabilities: ['sign'], granted_source: 'SIGNUP', granted_by: null }, caller: 'org', secret: 'wrong', nowSec: Math.floor(Date.now() / 1000) });
    expect((await fetch(r.url, { method: r.method, headers: r.headers, body: r.body })).status).toBe(401);
    vi.stubEnv(COMMERCE_S2S_KEY_ENV.documents, '');
    expect(await refusalOf(client('documents').getCapabilities(T1))).toMatchObject({ status: 503, reason: 'not_configured' });
    expect(await refusalOf(client(undefined).getCapabilities(T1))).toMatchObject({ status: 503, reason: 'not_configured' });
  });

  it('the body is bound to the signature: a swapped body is refused 401', async () => {
    const r = buildCommercePost({ baseUrl, path: COMMERCE_GRANTS_PATH, body: { tenant_id: T1, capabilities: ['sign'], granted_source: 'SIGNUP', granted_by: null }, caller: 'org', secret: KEYS.org, nowSec: Math.floor(Date.now() / 1000) });
    const res = await fetch(r.url, { method: 'POST', headers: r.headers, body: JSON.stringify({ tenant_id: T1, capabilities: ['ats', 'sign'], granted_source: 'SIGNUP', granted_by: null }) });
    expect(res.status).toBe(401);
    expect(repo.grants).toEqual([]);
  });

  it('a malformed parameter is 400 (→ 503 status_400 at the caller); an unknown body field is refused', async () => {
    expect(await refusalOf(client('sign').getCapabilities('not-a-uuid'))).toMatchObject({ status: 503, reason: 'status_400' });
    const body = { tenant_id: T1, capabilities: ['sign'], granted_source: 'SIGNUP', granted_by: null, extra: 1 };
    const r = buildCommercePost({ baseUrl, path: COMMERCE_GRANTS_PATH, body, caller: 'org', secret: KEYS.org, nowSec: Math.floor(Date.now() / 1000) });
    const res = await fetch(r.url, { method: 'POST', headers: r.headers, body: r.body });
    expect(res.status).toBe(400);
    const governed = { tenant_id: T1, capabilities: ['sign'], granted_source: 'COMMERCIAL', granted_by: null };
    const g = buildCommercePost({ baseUrl, path: COMMERCE_GRANTS_PATH, body: governed, caller: 'org', secret: KEYS.org, nowSec: Math.floor(Date.now() / 1000) });
    expect((await fetch(g.url, { method: 'POST', headers: g.headers, body: g.body })).status).toBe(400);
    expect(repo.grants).toEqual([]);
  });

  it('fails closed on an unreachable commerce-service and on a timeout (1 s default, never retried)', async () => {
    vi.stubEnv(COMMERCE_SERVICE_URL_ENV, 'http://127.0.0.1:1');
    expect(await refusalOf(client('sign').getCapabilities(T1))).toMatchObject({ status: 503, reason: 'commerce_unreachable' });
    let calls = 0;
    const slow = new CommercePlanAccessHttpClient({
      caller: 'sign',
      timeoutMs: 20,
      fetchFn: (_u, init) => {
        calls += 1;
        return new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
      },
    });
    expect(await refusalOf(slow.getCapabilities(T1))).toMatchObject({ status: 503, reason: 'timeout' });
    expect(calls).toBe(1);
  });

  it('a malformed or mismatched answer is refused (commerce_malformed)', async () => {
    const lying = new CommercePlanAccessHttpClient({ caller: 'sign', fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ tenant_id: 'someone-else', capabilities: ['sign'] }) }) });
    expect(await refusalOf(lying.getCapabilities(T1))).toMatchObject({ status: 503, reason: 'commerce_malformed' });
    const stuck = new CommercePlanAccessHttpClient({ caller: 'ats', fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ capability: 'ats', tenant_ids: [T1], next_after: T1 }) }) });
    expect(await refusalOf(stuck.listTenantIdsWithCapability('ats'))).toMatchObject({ status: 503, reason: 'commerce_malformed' });
  });

  it('the path constants are the routes the controller serves', () => {
    expect(COMMERCE_TENANT_CAPABILITIES_PATH).toBe('/internal/commerce/tenants/capabilities');
    expect(COMMERCE_GRANTS_PATH).toBe('/internal/commerce/grants');
  });
});
