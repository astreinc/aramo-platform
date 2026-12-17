import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  COMMERCE_CAPABILITY_TENANTS_PATH,
  COMMERCE_GRANTS_PATH,
  COMMERCE_S2S_CALLERS,
  COMMERCE_S2S_CALLER_HEADER,
  COMMERCE_S2S_KEY_ENV,
  COMMERCE_S2S_ROUTE_CALLERS,
  COMMERCE_S2S_SCHEME,
  COMMERCE_S2S_SIGNATURE_HEADER,
  COMMERCE_S2S_TIMESTAMP_HEADER,
  COMMERCE_TENANT_CAPABILITIES_PATH,
  assertCommerceS2sKeys,
  commerceS2sKey,
  commerceS2sRefusalStatus,
  commerceS2sRouteCallers,
  missingCommerceS2sKeys,
  signCommerceServiceRequest,
  verifyCommerceServiceRequest,
  type CommerceS2sCaller,
} from '../index.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-2 — aramo-commerce-s2s-v1: the caller is signed and named in a
// header, one key per caller, each route lists its callers.
const KEYS: Record<CommerceS2sCaller, string> = { ats: 'k-ats', sign: 'k-sign', org: 'k-org', documents: 'k-documents', platform: 'k-platform' };
const NOW = 1_800_000_000;
const PATH = '/internal/commerce/tenants/t1/capabilities';
const URL_ = `http://commerce-service:3007${PATH}?b=2&a=1`;

function verify(
  headers: Record<string, string>,
  over: { path?: string; rawQuery?: string; nowSec?: number; method?: string; allowed?: readonly CommerceS2sCaller[]; keys?: Partial<Record<CommerceS2sCaller, string>> } = {},
) {
  const keys = over.keys ?? KEYS;
  return verifyCommerceServiceRequest({
    method: over.method ?? 'GET',
    path: over.path ?? PATH,
    rawQuery: over.rawQuery ?? 'a=1&b=2',
    callerHeader: headers[COMMERCE_S2S_CALLER_HEADER],
    timestampHeader: headers[COMMERCE_S2S_TIMESTAMP_HEADER],
    signatureHeader: headers[COMMERCE_S2S_SIGNATURE_HEADER],
    allowedCallers: over.allowed ?? ['sign'],
    keyFor: (c) => keys[c],
    nowSec: over.nowSec ?? NOW,
  });
}

describe('aramo-commerce-s2s-v1', () => {
  const headers = signCommerceServiceRequest({ method: 'GET', url: URL_, caller: 'sign', secret: KEYS.sign, nowSec: NOW });

  it('the scheme, the headers and one key per caller', () => {
    expect(COMMERCE_S2S_SCHEME).toBe('aramo-commerce-s2s-v1');
    expect(headers[COMMERCE_S2S_CALLER_HEADER]).toBe('sign');
    expect([...COMMERCE_S2S_CALLERS]).toEqual(['ats', 'sign', 'org', 'documents', 'platform']);
    expect(COMMERCE_S2S_KEY_ENV).toEqual({
      ats: 'COMMERCE_S2S_KEY_ATS',
      sign: 'COMMERCE_S2S_KEY_SIGN',
      org: 'COMMERCE_S2S_KEY_ORG',
      documents: 'COMMERCE_S2S_KEY_DOCUMENTS',
      platform: 'COMMERCE_S2S_KEY_PLATFORM',
    });
  });

  it('signs scheme, caller, method, path, the sorted query and the timestamp', () => {
    const text = [COMMERCE_S2S_SCHEME, 'sign', 'GET', PATH, 'a=1&b=2', String(NOW)].join('\n');
    expect(headers[COMMERCE_S2S_SIGNATURE_HEADER]).toBe(createHmac('sha256', KEYS.sign).update(text, 'utf8').digest('base64'));
    expect(verify(headers)).toEqual({ ok: true, caller: 'sign' });
  });

  it('refuses a caller the route does not list (403) before the signature is checked', () => {
    const r = verify(headers, { allowed: ['ats'] });
    expect(r).toEqual({ ok: false, reason: 'CALLER_NOT_ALLOWED' });
    expect(commerceS2sRefusalStatus('CALLER_NOT_ALLOWED')).toBe(403);
    expect(verify({ ...headers, [COMMERCE_S2S_CALLER_HEADER]: 'auth' })).toEqual({ ok: false, reason: 'UNKNOWN_CALLER' });
  });

  it("verifies with the declared caller's key: another caller's key never opens the route", () => {
    const asAts = signCommerceServiceRequest({ method: 'GET', url: URL_, caller: 'ats', secret: KEYS.sign, nowSec: NOW });
    expect(verify(asAts, { allowed: ['ats', 'sign'] })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('an unset key is 503, never skip', () => {
    expect(verify(headers, { keys: { ...KEYS, sign: undefined } })).toEqual({ ok: false, reason: 'NO_SECRET' });
    expect(commerceS2sRefusalStatus('NO_SECRET')).toBe(503);
  });

  it('stale, tampered, missing and malformed requests are 401', () => {
    expect(verify(headers, { nowSec: NOW + 301 })).toEqual({ ok: false, reason: 'STALE' });
    expect(verify(headers, { method: 'POST' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verify(headers, { path: '/internal/commerce/tenants/t2/capabilities' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verify(headers, { rawQuery: 'a=1&a=2' })).toEqual({ ok: false, reason: 'MALFORMED' });
    expect(verify({ [COMMERCE_S2S_CALLER_HEADER]: 'sign' })).toEqual({ ok: false, reason: 'MISSING' });
    expect(verify({})).toEqual({ ok: false, reason: 'MISSING' });
    expect(commerceS2sRefusalStatus('STALE')).toBe(401);
  });

  it('an org-scheme signature never verifies as commerce', () => {
    const text = ['aramo-org-s2s-v2', 'sign', 'GET', PATH, 'a=1&b=2', String(NOW)].join('\n');
    const orgSig = createHmac('sha256', KEYS.sign).update(text, 'utf8').digest('base64');
    expect(verify({ ...headers, [COMMERCE_S2S_SIGNATURE_HEADER]: orgSig })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('commerce-service holds every caller key and refuses to boot without one (names only)', () => {
    const env = Object.fromEntries(Object.values(COMMERCE_S2S_KEY_ENV).map((k) => [k, 'secret-value'])) as NodeJS.ProcessEnv;
    expect(missingCommerceS2sKeys('commerce-service', env)).toEqual([]);
    expect(() => assertCommerceS2sKeys('commerce-service', env)).not.toThrow();
    const noOrg = { ...env, COMMERCE_S2S_KEY_ORG: '' };
    expect(() => assertCommerceS2sKeys('commerce-service', noOrg)).toThrow(/COMMERCE_S2S_KEY_ORG/);
    expect(() => assertCommerceS2sKeys('commerce-service', noOrg)).not.toThrow(/secret-value/);
    expect(commerceS2sKey('org', noOrg)).toBeUndefined();
  });

  it('S2: each product service holds exactly its own caller key (names only)', () => {
    const own: Record<string, string> = {
      'ats-service': 'COMMERCE_S2S_KEY_ATS',
      'talent-intake-worker': 'COMMERCE_S2S_KEY_ATS',
      'sign-service': 'COMMERCE_S2S_KEY_SIGN',
      'org-service': 'COMMERCE_S2S_KEY_ORG',
      'documents-service': 'COMMERCE_S2S_KEY_DOCUMENTS',
      'platform-admin': 'COMMERCE_S2S_KEY_PLATFORM',
    };
    for (const [svc, key] of Object.entries(own)) {
      expect(missingCommerceS2sKeys(svc as Parameters<typeof missingCommerceS2sKeys>[0], {})).toEqual([key]);
      expect(() => assertCommerceS2sKeys(svc as Parameters<typeof assertCommerceS2sKeys>[0], { [key]: 'v' })).not.toThrow();
    }
  });

  it('S2 + S3 + S4c + S5 routes: exactly these paths, each with exactly its callers; an unlisted path refuses every caller', () => {
    const expected: Record<string, string[]> = {
      '/internal/commerce/tenants/capabilities': ['ats', 'documents', 'org', 'platform', 'sign'],
      '/internal/commerce/capabilities/tenants': ['ats'],
      '/internal/commerce/grants': ['org', 'platform'],
      '/internal/commerce/accounts': ['platform', 'sign'],
      '/internal/commerce/accounts/billing-events': ['platform'],
      '/internal/commerce/sign/template-plan': ['sign'],
      '/internal/commerce/personal/free-subscription': ['sign'],
      '/internal/commerce/allowances/status': ['ats', 'sign'],
      '/internal/commerce/allowances/reserve': ['sign'],
      '/internal/commerce/allowances/consume': ['sign'],
      '/internal/commerce/allowances/release': ['sign'],
      '/internal/commerce/allowances/stale': ['sign'],
      '/internal/commerce/capacity/reserve': ['sign'],
      '/internal/commerce/capacity/release': ['sign'],
      '/internal/commerce/tenants/seat-limit': ['org'],
      '/internal/commerce/legal-acceptances': ['org', 'sign'],
      '/internal/commerce/legal-acceptances/accepted': ['sign'],
      '/internal/commerce/legal-acceptances/in-app': ['sign'],
      '/internal/commerce/legal-notices/in-service': ['sign'],
      '/internal/commerce/legal-notices/acknowledged': ['sign'],
      '/internal/commerce/billing-regions': ['org'],
      // S4c (RQ-2) — the 19 platform console routes, platform only.
      '/internal/commerce/ccp/apply': ['platform'],
      '/internal/commerce/ccp/audit': ['platform'],
      '/internal/commerce/ccp/billing-adjustments': ['platform'],
      '/internal/commerce/ccp/billing-regions': ['platform'],
      '/internal/commerce/ccp/billing-status': ['platform'],
      '/internal/commerce/ccp/billing': ['platform'],
      '/internal/commerce/ccp/catalog': ['platform'],
      '/internal/commerce/ccp/change-requests': ['platform'],
      '/internal/commerce/ccp/contract-payments': ['platform'],
      '/internal/commerce/ccp/contracts': ['platform'],
      '/internal/commerce/ccp/conversions': ['platform'],
      '/internal/commerce/ccp/finance': ['platform'],
      '/internal/commerce/ccp/governance': ['platform'],
      '/internal/commerce/ccp/observability': ['platform'],
      '/internal/commerce/ccp/refund-report': ['platform'],
      '/internal/commerce/ccp/revenue': ['platform'],
      '/internal/commerce/ccp/subscriptions': ['platform'],
      '/internal/commerce/ccp/support-extension': ['platform'],
      '/internal/commerce/ccp/usage': ['platform'],
      // S5 / R-8 + F-2 — the usage ingest (both product relays) and the tenant-reset usage summary (ats only).
      '/internal/commerce/usage-events': ['ats', 'sign'],
      '/internal/commerce/usage/summary': ['ats'],
    };
    expect(Object.keys(COMMERCE_S2S_ROUTE_CALLERS).sort()).toEqual(Object.keys(expected).sort());
    for (const [p, callers] of Object.entries(expected)) expect([...commerceS2sRouteCallers(p)].sort(), p).toEqual(callers);
    expect(COMMERCE_TENANT_CAPABILITIES_PATH in COMMERCE_S2S_ROUTE_CALLERS && COMMERCE_CAPABILITY_TENANTS_PATH in COMMERCE_S2S_ROUTE_CALLERS && COMMERCE_GRANTS_PATH in COMMERCE_S2S_ROUTE_CALLERS).toBe(true);
    expect(commerceS2sRouteCallers(PATH)).toEqual([]);
    expect(commerceS2sRouteCallers('__proto__')).toEqual([]);
  });
});
