import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AramoError } from '@aramo/common';
import {
  ATS_AUDIT_FINANCIALS_PATH,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_KEY_ENV,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  verifyOrgServiceRequest,
} from '@aramo/org-connections';

import { ATS_SERVICE_URL_ENV, AtsAuditFinancialsGateClient } from '../app/organization/ats-audit-financials-gate.client.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-4 — the financials-audit gate
// org-service binds into IdentityModule.forRoot. It asks ats-service over aramo-org-s2s-v2 and FAILS
// CLOSED: every unconfigured / unreachable / non-2xx / malformed answer refuses with 503
// ORG_SERVICE_UNAVAILABLE (never "enabled" by mistake). The network is the replaceable `fetchFn`.

const TENANT = '01900000-0000-7000-8000-0000000000a1';
const SECRET = 'org-s2s-unit-test-secret';
// Phase 3 Amendment A2-1 — org → ATS has its own key (ORG_TO_ATS_S2S_KEY), signed as caller `org`.
const ORG_S2S_SECRET_ENV = ORG_S2S_KEY_ENV.org;

type FetchInit = { method: string; headers: Record<string, string>; signal: AbortSignal };
type FetchResult = { ok: boolean; status: number; json(): Promise<unknown> };

function jsonResponse(status: number, body: unknown): FetchResult {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function clientWith(impl: (url: string, init: FetchInit) => Promise<FetchResult>) {
  const client = new AtsAuditFinancialsGateClient();
  const fetchFn = vi.fn(impl);
  client.fetchFn = fetchFn;
  return { client, fetchFn };
}

async function expectUnavailable(p: Promise<unknown>, reason: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AramoError);
  const e = err as AramoError;
  expect(e.code).toBe('ORG_SERVICE_UNAVAILABLE');
  expect(e.statusCode).toBe(503);
  expect(e.context.details).toEqual({ reason });
}

describe('AtsAuditFinancialsGateClient (org-service → ats-service, aramo-org-s2s-v2, fail closed)', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved[ORG_S2S_SECRET_ENV] = process.env[ORG_S2S_SECRET_ENV];
    saved[ATS_SERVICE_URL_ENV] = process.env[ATS_SERVICE_URL_ENV];
    process.env[ORG_S2S_SECRET_ENV] = SECRET;
    process.env[ATS_SERVICE_URL_ENV] = 'http://ats-service.test:3000/';
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('signs a GET to the exact path + tenant_id query with valid aramo-org-s2s-v2 headers', async () => {
    const { client, fetchFn } = clientWith(async () => jsonResponse(200, { enabled: true }));
    await client.isFinancialsAuditEnabled(TENANT);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const call = fetchFn.mock.calls[0];
    if (call === undefined) throw new Error('expected one fetch call');
    const [url, init] = call;
    const u = new URL(url);
    expect(`${u.protocol}//${u.host}`).toBe('http://ats-service.test:3000');
    expect(u.pathname).toBe(ATS_AUDIT_FINANCIALS_PATH);
    expect(u.searchParams.get('tenant_id')).toBe(TENANT);
    expect([...u.searchParams.keys()]).toEqual(['tenant_id']);
    expect(init.method).toBe('GET');
    expect(init.headers[ORG_S2S_CALLER_HEADER]).toBe('org');
    expect(init.headers[ORG_S2S_TIMESTAMP_HEADER]).toMatch(/^\d+$/);
    expect(init.headers[ORG_S2S_SIGNATURE_HEADER]?.length).toBeGreaterThan(0);

    // The headers verify under the shared scheme (what ats-service's guard checks).
    const verdict = verifyOrgServiceRequest({
      method: 'GET',
      path: u.pathname,
      rawQuery: u.search,
      callerHeader: init.headers[ORG_S2S_CALLER_HEADER],
      timestampHeader: init.headers[ORG_S2S_TIMESTAMP_HEADER],
      signatureHeader: init.headers[ORG_S2S_SIGNATURE_HEADER],
      allowedCallers: ['org'],
      keyFor: () => SECRET,
      nowSec: Math.floor(Date.now() / 1000),
    });
    expect(verdict).toEqual({ ok: true, caller: 'org' });
    // …and NOT under a different key.
    expect(
      verifyOrgServiceRequest({
        method: 'GET',
        path: u.pathname,
        rawQuery: u.search,
        callerHeader: init.headers[ORG_S2S_CALLER_HEADER],
        timestampHeader: init.headers[ORG_S2S_TIMESTAMP_HEADER],
        signatureHeader: init.headers[ORG_S2S_SIGNATURE_HEADER],
        allowedCallers: ['org'],
        keyFor: () => 'another-secret',
        nowSec: Math.floor(Date.now() / 1000),
      }).ok,
    ).toBe(false);
  });

  it('returns true when ats-service answers { enabled: true }', async () => {
    const { client } = clientWith(async () => jsonResponse(200, { enabled: true }));
    await expect(client.isFinancialsAuditEnabled(TENANT)).resolves.toBe(true);
  });

  it('returns false when ats-service answers { enabled: false }', async () => {
    const { client } = clientWith(async () => jsonResponse(200, { enabled: false }));
    await expect(client.isFinancialsAuditEnabled(TENANT)).resolves.toBe(false);
  });

  it('fails closed (503 ORG_SERVICE_UNAVAILABLE) when the signing secret is unset — no request is sent', async () => {
    delete process.env[ORG_S2S_SECRET_ENV];
    const { client, fetchFn } = clientWith(async () => jsonResponse(200, { enabled: true }));
    await expectUnavailable(client.isFinancialsAuditEnabled(TENANT), 'not_configured');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('fails closed when the signing secret is empty', async () => {
    process.env[ORG_S2S_SECRET_ENV] = '';
    const { client, fetchFn } = clientWith(async () => jsonResponse(200, { enabled: true }));
    await expectUnavailable(client.isFinancialsAuditEnabled(TENANT), 'not_configured');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('fails closed on a network error', async () => {
    const { client } = clientWith(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expectUnavailable(client.isFinancialsAuditEnabled(TENANT), 'ats_unreachable');
  });

  it.each([401, 404, 500, 503])('fails closed on a non-2xx answer (%i)', async (status) => {
    const { client } = clientWith(async () => jsonResponse(status, { enabled: true }));
    await expectUnavailable(client.isFinancialsAuditEnabled(TENANT), 'ats_unreachable');
  });

  it('fails closed when the body is not JSON', async () => {
    const { client } = clientWith(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    }));
    await expectUnavailable(client.isFinancialsAuditEnabled(TENANT), 'ats_unreachable');
  });

  it.each([
    ['null', null],
    ['empty object', {}],
    ['string enabled', { enabled: 'true' }],
    ['numeric enabled', { enabled: 1 }],
    ['array', [true]],
  ])('fails closed on a malformed body (%s)', async (_label, body) => {
    const { client } = clientWith(async () => jsonResponse(200, body));
    await expectUnavailable(client.isFinancialsAuditEnabled(TENANT), 'ats_malformed');
  });
});
