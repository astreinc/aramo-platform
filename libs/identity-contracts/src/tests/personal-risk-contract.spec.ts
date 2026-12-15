import { describe, expect, it } from 'vitest';

import {
  SIGN_PERSONAL_RISK_CLOSED_TENANTS_PATH,
  SIGN_PERSONAL_RISK_PHONE_HELD_PATH,
  SIGN_PERSONAL_RISK_RESTRICT_PATH,
  SIGN_PERSONAL_RISK_SEED_PATH,
  SIGN_PERSONAL_RISK_STATE_PATH,
  SIGN_S2S_ROUTE_CALLERS,
  SIGN_S2S_SIGNATURE_HEADER,
  SIGN_S2S_TIMESTAMP_HEADER,
  SignPersonalRiskHttpClient,
  buildSignS2sGet,
  buildSignS2sPost,
  isSignPersonalRiskStateV1,
  signPersonalRiskActionRequestProblem,
  signPersonalRiskClosedTenantsRequestProblem,
  signPersonalRiskPhoneHeldRequestProblem,
  signPersonalRiskRestrictRequestProblem,
  signPersonalRiskSeedRequestProblem,
  signS2sRefusalStatus,
  signS2sRouteCallers,
  verifySignServiceRequest,
  type SignPersonalRiskStateV1,
} from '../lib/personal/personal-risk.contract.js';

// D-7(b) (LOCKED) R-5 (S4b) — the Personal risk contract: the scheme (caller in the signed query, per-caller
// keys, route caller lists), exact-key bodies, the answer shapes and the fail-closed client.

const T = '0190a000-0000-7000-8000-000000000001';
const U = '0190a000-0000-7000-8000-000000000002';
const NOW = 1_800_000_000;
const KEYS = { org: 'org-key', platform: 'platform-key' } as const;

function verify(url: string, method: string, headers: Record<string, string>, nowSec = NOW) {
  const u = new URL(url);
  return verifySignServiceRequest({
    method,
    path: u.pathname,
    rawQuery: u.search,
    timestampHeader: headers[SIGN_S2S_TIMESTAMP_HEADER],
    signatureHeader: headers[SIGN_S2S_SIGNATURE_HEADER],
    allowedCallers: signS2sRouteCallers(u.pathname),
    keyFor: (c) => KEYS[c],
    nowSec,
  });
}

const STATE: SignPersonalRiskStateV1 = {
  tenant_id: T,
  state: 'review',
  step_up_required: true,
  review_pending: false,
  phone_verified_at: null,
  restricted_until: null,
  reason: 'signup_review',
  decided_by: null,
  step_up_cleared_by: null,
  review_clears_phone_step: true,
  created_at: '2026-12-15T10:00:00.000Z',
  updated_at: '2026-12-15T10:00:00.000Z',
};

describe('aramo-sign-s2s-v1 with the caller in the signed query', () => {
  it('a caller on the route list verifies with its own key; the route lists are fixed', () => {
    const get = buildSignS2sGet({ baseUrl: 'http://sign:3003', path: SIGN_PERSONAL_RISK_STATE_PATH, query: { tenant_id: T }, caller: 'platform', secret: KEYS.platform, nowSec: NOW });
    expect(verify(get.url, 'GET', get.headers)).toEqual({ ok: true, caller: 'platform' });
    const post = buildSignS2sPost({ baseUrl: 'http://sign:3003', path: SIGN_PERSONAL_RISK_SEED_PATH, body: { a: 1 }, caller: 'org', secret: KEYS.org, nowSec: NOW });
    expect(verify(post.url, 'POST', post.headers)).toEqual({ ok: true, caller: 'org' });
    expect(Object.keys(SIGN_S2S_ROUTE_CALLERS)).toHaveLength(9);
    expect(SIGN_S2S_ROUTE_CALLERS[SIGN_PERSONAL_RISK_CLOSED_TENANTS_PATH]).toEqual(['org', 'platform']);
    expect(SIGN_S2S_ROUTE_CALLERS[SIGN_PERSONAL_RISK_PHONE_HELD_PATH]).toEqual(['org']);
  });

  it('refuses: caller not on the list (403), another caller key (401), stale (401), unset key (503), no caller', () => {
    const asOrg = buildSignS2sGet({ baseUrl: 'http://sign', path: SIGN_PERSONAL_RISK_STATE_PATH, query: { tenant_id: T }, caller: 'org', secret: KEYS.org, nowSec: NOW });
    const r1 = verify(asOrg.url, 'GET', asOrg.headers);
    expect(r1).toEqual({ ok: false, reason: 'CALLER_NOT_ALLOWED' });
    expect(signS2sRefusalStatus('CALLER_NOT_ALLOWED')).toBe(403);
    const wrongKey = buildSignS2sGet({ baseUrl: 'http://sign', path: SIGN_PERSONAL_RISK_STATE_PATH, query: { tenant_id: T }, caller: 'platform', secret: KEYS.org, nowSec: NOW });
    expect(verify(wrongKey.url, 'GET', wrongKey.headers)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    const ok = buildSignS2sGet({ baseUrl: 'http://sign', path: SIGN_PERSONAL_RISK_STATE_PATH, query: { tenant_id: T }, caller: 'platform', secret: KEYS.platform, nowSec: NOW });
    expect(verify(ok.url, 'GET', ok.headers, NOW + 301)).toEqual({ ok: false, reason: 'STALE' });
    // The caller is signed: re-labelling the request as another caller breaks the signature.
    expect(verify(ok.url.replace('caller=platform', 'caller=org'), 'GET', ok.headers).ok).toBe(false);
    const u = new URL(ok.url);
    expect(
      verifySignServiceRequest({ method: 'GET', path: u.pathname, rawQuery: u.search, timestampHeader: ok.headers[SIGN_S2S_TIMESTAMP_HEADER], signatureHeader: ok.headers[SIGN_S2S_SIGNATURE_HEADER], allowedCallers: ['platform'], keyFor: () => undefined, nowSec: NOW }),
    ).toEqual({ ok: false, reason: 'NO_SECRET' });
    expect(signS2sRefusalStatus('NO_SECRET')).toBe(503);
    expect(verifySignServiceRequest({ method: 'GET', path: SIGN_PERSONAL_RISK_STATE_PATH, rawQuery: `tenant_id=${T}`, timestampHeader: '1', signatureHeader: 'x', allowedCallers: ['platform'], keyFor: () => 'k', nowSec: NOW })).toEqual({ ok: false, reason: 'MISSING' });
    expect(signS2sRouteCallers('/internal/sign/personal-risk/unknown')).toEqual([]);
  });
});

describe('exact-key request bodies', () => {
  it('actions, restrict, closed tenants, phone check and seed', () => {
    expect(signPersonalRiskActionRequestProblem({ tenant_id: T, actor_id: U, reason: null })).toBeNull();
    expect(signPersonalRiskActionRequestProblem({ tenant_id: T, actor_id: U })).toBe('reason');
    expect(signPersonalRiskActionRequestProblem({ tenant_id: T, actor_id: U, reason: 'x', extra: 1 })).toBe('extra');
    expect(signPersonalRiskRestrictRequestProblem({ tenant_id: T, actor_id: U, reason: 'abuse', until: null })).toBeNull();
    expect(signPersonalRiskRestrictRequestProblem({ tenant_id: T, actor_id: U, reason: null, until: null })).toBe('reason');
    expect(signPersonalRiskRestrictRequestProblem({ tenant_id: T, actor_id: U, reason: 'x', until: 'tomorrow' })).toBe('until');
    expect(signPersonalRiskClosedTenantsRequestProblem({ tenant_ids: [T] })).toBeNull();
    expect(signPersonalRiskClosedTenantsRequestProblem({ tenant_ids: ['x'] })).toBe('tenant_ids');
    expect(signPersonalRiskPhoneHeldRequestProblem({ phone_e164: '+14155550100', except_tenant_id: null })).toBeNull();
    expect(signPersonalRiskPhoneHeldRequestProblem({ phone_e164: '4155550100', except_tenant_id: null })).toBe('phone_e164');
    const seed = { tenant_id: T, state: 'clear', step_up_required: false, phone_e164: null, phone_verified_at: null, reason: null, now: '2026-12-15T10:00:00.000Z' };
    expect(signPersonalRiskSeedRequestProblem(seed)).toBeNull();
    expect(signPersonalRiskSeedRequestProblem({ ...seed, state: 'open' })).toBe('state');
    expect(signPersonalRiskSeedRequestProblem({ ...seed, now: undefined })).toBe('now');
  });

  it('the state answer never carries the phone number', () => {
    expect(isSignPersonalRiskStateV1(STATE)).toBe(true);
    expect(Object.keys(STATE)).not.toContain('phone_e164');
    expect(isSignPersonalRiskStateV1({ ...STATE, state: 'paused' })).toBe(false);
  });
});

describe('SignPersonalRiskHttpClient — fail closed, refusals passed through', () => {
  const env = { SIGN_S2S_KEY_PLATFORM: KEYS.platform, SIGN_SERVICE_URL: 'http://sign:3003' };
  const reply = (status: number, body: unknown) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });

  it('state: 200 → the state, 404 → null; unset key, unreachable and malformed → unavailable', async () => {
    expect(await new SignPersonalRiskHttpClient({ caller: 'platform', env, fetchFn: reply(200, STATE) }).state(T)).toEqual(STATE);
    expect(await new SignPersonalRiskHttpClient({ caller: 'platform', env, fetchFn: reply(404, { error: { code: 'NOT_FOUND' } }) }).state(T)).toBeNull();
    await expect(new SignPersonalRiskHttpClient({ caller: 'platform', env: {}, fetchFn: reply(200, STATE) }).state(T)).rejects.toMatchObject({ code: 'SIGN_SERVICE_UNAVAILABLE', reason: 'not_configured' });
    await expect(
      new SignPersonalRiskHttpClient({ caller: 'platform', env, fetchFn: async () => Promise.reject(new Error('ECONNREFUSED')) }).state(T),
    ).rejects.toMatchObject({ reason: 'sign_unreachable' });
    await expect(new SignPersonalRiskHttpClient({ caller: 'platform', env, fetchFn: reply(200, { tenant_id: T }) }).state(T)).rejects.toMatchObject({ reason: 'sign_malformed' });
    await expect(new SignPersonalRiskHttpClient({ caller: 'platform', env, fetchFn: reply(500, {}) }).state(T)).rejects.toMatchObject({ reason: 'status_500' });
  });

  it('an action refused by Sign (400 illegal transition) reaches the caller with its code and details', async () => {
    const refusal = { error: { code: 'VALIDATION_ERROR', message: 'Cannot reinstate', details: { reason: 'illegal_risk_transition' } } };
    const client = new SignPersonalRiskHttpClient({
      caller: 'platform',
      env,
      fetchFn: reply(400, refusal),
      refused: (r) => Object.assign(new Error(r.message), { code: r.code, status: r.status, details: r.details }),
    });
    await expect(client.reinstate({ tenant_id: T, actor_id: U, reason: null })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400, details: { reason: 'illegal_risk_transition' } });
  });

  it('the restrict call signs its body; closed tenants are chunked and checked against the question', async () => {
    const seen: string[] = [];
    const client = new SignPersonalRiskHttpClient({
      caller: 'platform',
      env,
      fetchFn: async (url, init) => {
        seen.push(url);
        expect(init.headers[SIGN_S2S_SIGNATURE_HEADER]).toBeTruthy();
        return { ok: true, status: 200, json: async () => (url.includes('closed-tenants') ? { tenant_ids: [T] } : STATE) };
      },
    });
    await client.restrict({ tenant_id: T, actor_id: U, reason: 'abuse', until: null });
    expect(seen[0]).toContain(`${SIGN_PERSONAL_RISK_RESTRICT_PATH}?caller=platform&body_sha256=`);
    expect(await client.closedTenants([T, U])).toEqual([T]);
    expect(await client.closedTenants([])).toEqual([]);
    const lying = new SignPersonalRiskHttpClient({ caller: 'platform', env, fetchFn: reply(200, { tenant_ids: ['0190a000-0000-7000-8000-0000000000ff'] }) });
    await expect(lying.closedTenants([T])).rejects.toMatchObject({ reason: 'sign_malformed' });
  });
});
