import { describe, expect, it } from 'vitest';

import {
  AUTH_S2S_BODY_DIGEST_PARAM,
  AUTH_S2S_CALLER_HEADER,
  AUTH_S2S_ROUTE_CALLERS,
  AUTH_S2S_SIGNATURE_HEADER,
  AUTH_S2S_TIMESTAMP_HEADER,
  AUTH_SIGN_IN_EMAIL_MATCHES_PATH,
  AUTH_SIGN_IN_EMAIL_MATCHES_USERS_MAX,
  AUTH_SIGN_IN_EMAIL_PROOF_PATH,
  AUTH_SIGN_IN_IDPS_PATH,
  AUTH_SIGN_IN_LINK_CREATE_PATH,
  AUTH_SIGN_IN_LINK_FACTS_PATH,
  AUTH_SIGN_IN_LINKS_REMOVE_PATH,
  AuthServiceUnavailableError,
  AuthSignInLinksHttpClient,
  assertAuthS2sKeys,
  authS2sBodyDigest,
  authS2sRefusalStatus,
  authS2sRouteCallers,
  authSignInEmailMatchesRequestProblem,
  authSignInEmailProofRequestProblem,
  authSignInLinkCreateRequestProblem,
  authSignInLinkFactsRequestProblem,
  authSignInLinksRemoveRequestProblem,
  missingAuthS2sKeys,
  signAuthServiceRequest,
  verifyAuthServiceRequest,
  type AuthS2sCaller,
  type AuthS2sFetch,
} from '../index.js';

// D-7(b) (LOCKED) R-2 / R-5, PO ruling H1 — aramo-auth-s2s-v1 and the sign-in link contracts.
const KEYS: Record<AuthS2sCaller, string> = { org: 'k-org', sign: 'k-sign' };
const NOW = 1_800_000_000;
const USER = '00000000-0000-7000-8000-00000000a001';

function verify(headers: Record<string, string>, over: { path?: string; rawQuery?: string; nowSec?: number; allowed?: readonly AuthS2sCaller[]; method?: string } = {}) {
  return verifyAuthServiceRequest({
    method: over.method ?? 'GET',
    path: over.path ?? AUTH_SIGN_IN_IDPS_PATH,
    rawQuery: over.rawQuery ?? `user_id=${USER}`,
    callerHeader: headers[AUTH_S2S_CALLER_HEADER],
    timestampHeader: headers[AUTH_S2S_TIMESTAMP_HEADER],
    signatureHeader: headers[AUTH_S2S_SIGNATURE_HEADER],
    allowedCallers: over.allowed ?? authS2sRouteCallers(over.path ?? AUTH_SIGN_IN_IDPS_PATH),
    keyFor: (c) => KEYS[c],
    nowSec: over.nowSec ?? NOW,
  });
}

const signed = (caller: AuthS2sCaller, url = `http://auth-service:3001${AUTH_SIGN_IN_IDPS_PATH}?user_id=${USER}`, method = 'GET') =>
  signAuthServiceRequest({ method, url, caller, secret: KEYS[caller], nowSec: NOW });

describe('aramo-auth-s2s-v1', () => {
  it('verifies the route caller with its own key', () => {
    expect(verify(signed('sign'))).toEqual({ ok: true, caller: 'sign' });
  });

  it('refuses a caller the route does not list BEFORE the signature (403)', () => {
    const v = verify(signed('org'));
    expect(v).toEqual({ ok: false, reason: 'CALLER_NOT_ALLOWED' });
    expect(authS2sRefusalStatus('CALLER_NOT_ALLOWED')).toBe(403);
  });

  it('refuses an unknown caller (403), a missing caller header, a stale timestamp and a tampered query (401)', () => {
    expect(verify({ ...signed('sign'), [AUTH_S2S_CALLER_HEADER]: 'ats' })).toEqual({ ok: false, reason: 'UNKNOWN_CALLER' });
    expect(verify({})).toEqual({ ok: false, reason: 'MISSING' });
    expect(verify(signed('sign'), { nowSec: NOW + 301 })).toEqual({ ok: false, reason: 'STALE' });
    expect(verify(signed('sign'), { rawQuery: 'user_id=00000000-0000-7000-8000-00000000a002' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(authS2sRefusalStatus('BAD_SIGNATURE')).toBe(401);
  });

  it('binds the caller into the signature: the header renamed to another listed caller fails', () => {
    const h = signed('sign');
    expect(verify({ ...h, [AUTH_S2S_CALLER_HEADER]: 'org' }, { allowed: ['sign', 'org'] })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('an org S2S signature can never pass as an auth request (own scheme string)', () => {
    const h = signed('sign');
    // A replay under the same headers with another path is refused.
    expect(verify(h, { path: AUTH_SIGN_IN_LINKS_REMOVE_PATH, allowed: ['sign'] })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('per-route caller lists: remove + facts take org only; idps takes sign only; unlisted takes none', () => {
    expect(AUTH_S2S_ROUTE_CALLERS[AUTH_SIGN_IN_LINKS_REMOVE_PATH]).toEqual(['org']);
    expect(AUTH_S2S_ROUTE_CALLERS[AUTH_SIGN_IN_LINK_FACTS_PATH]).toEqual(['org']);
    expect(AUTH_S2S_ROUTE_CALLERS[AUTH_SIGN_IN_IDPS_PATH]).toEqual(['sign']);
    expect(authS2sRouteCallers('/internal/auth/other')).toEqual([]);
  });

  it('boot checks: each holder names its missing keys, never values', () => {
    expect(missingAuthS2sKeys('auth-service', {})).toEqual(['AUTH_S2S_KEY_ORG', 'AUTH_S2S_KEY_SIGN']);
    expect(missingAuthS2sKeys('org-service', { AUTH_S2S_KEY_ORG: 'x' })).toEqual([]);
    expect(() => assertAuthS2sKeys('sign-service', { AUTH_S2S_KEY_SIGN: '' })).toThrow(/AUTH_S2S_KEY_SIGN/);
  });
});

describe('sign-in link request bodies', () => {
  it('remove: user_id + request_id only', () => {
    expect(authSignInLinksRemoveRequestProblem({ user_id: USER, request_id: 'r1' })).toBeNull();
    expect(authSignInLinksRemoveRequestProblem({ user_id: 'nope', request_id: 'r1' })).toBe('user_id');
    expect(authSignInLinksRemoveRequestProblem({ user_id: USER, request_id: 'r1', extra: 1 })).toBe('extra');
    expect(authSignInLinksRemoveRequestProblem({ user_id: USER })).toBe('request_id');
  });

  it('facts: bounded email list', () => {
    expect(authSignInLinkFactsRequestProblem({ user_id: USER, emails: ['a@example.com'], request_id: 'r1' })).toBeNull();
    expect(authSignInLinkFactsRequestProblem({ user_id: USER, emails: Array.from({ length: 21 }, () => 'a@b.c'), request_id: 'r1' })).toBe('emails');
    expect(authSignInLinkFactsRequestProblem({ user_id: USER, emails: [''], request_id: 'r1' })).toBe('emails');
  });
});

describe('AuthSignInLinksHttpClient', () => {
  function client(fetchFn: AuthS2sFetch, caller: AuthS2sCaller = 'org', env: NodeJS.ProcessEnv = { AUTH_S2S_KEY_ORG: 'k-org', AUTH_S2S_KEY_SIGN: 'k-sign', AUTH_SERVICE_URL: 'http://auth:1' }) {
    return new AuthSignInLinksHttpClient({ caller, fetchFn, env });
  }

  it('removal: a signed POST with the body digest; the counts come back', async () => {
    let seen: { url: string; headers: Record<string, string>; body?: string } | undefined;
    const c = client(async (url, init) => {
      seen = { url, headers: init.headers, body: init.body };
      return { ok: true, status: 200, json: async () => ({ user_id: USER, external_identities: 2, external_identity_idps: 1, pending_links: 0 }) };
    });
    const r = await c.removeForUser({ user_id: USER, request_id: 'pr-1' });
    expect(r.external_identities).toBe(2);
    expect(seen?.url).toBe(`http://auth:1${AUTH_SIGN_IN_LINKS_REMOVE_PATH}?${AUTH_S2S_BODY_DIGEST_PARAM}=${authS2sBodyDigest({ user_id: USER, request_id: 'pr-1' })}`);
    expect(seen?.headers[AUTH_S2S_CALLER_HEADER]).toBe('org');
  });

  it('fails closed: no key, unreachable, non-2xx, malformed, another user', async () => {
    await expect(client(async () => ({ ok: true, status: 200, json: async () => ({}) }), 'org', {}).removeForUser({ user_id: USER, request_id: 'r' })).rejects.toMatchObject({ reason: 'not_configured' });
    await expect(client(async () => { throw new Error('down'); }).removeForUser({ user_id: USER, request_id: 'r' })).rejects.toBeInstanceOf(AuthServiceUnavailableError);
    await expect(client(async () => ({ ok: false, status: 503, json: async () => ({}) })).facts({ user_id: USER, emails: [], request_id: 'r' })).rejects.toMatchObject({ reason: 'status_503' });
    await expect(client(async () => ({ ok: true, status: 200, json: async () => ({ user_id: USER }) })).facts({ user_id: USER, emails: [], request_id: 'r' })).rejects.toMatchObject({ reason: 'auth_malformed' });
    await expect(
      client(async () => ({ ok: true, status: 200, json: async () => ({ user_id: '00000000-0000-7000-8000-00000000a009', idps: [] }) }), 'sign').recordedIdps({ user_id: USER }),
    ).rejects.toMatchObject({ reason: 'auth_malformed' });
  });

  it('idps: a signed GET as sign; the provider names come back', async () => {
    const c = client(async (url, init) => {
      expect(url).toBe(`http://auth:1${AUTH_SIGN_IN_IDPS_PATH}?user_id=${USER}`);
      expect(init.headers[AUTH_S2S_CALLER_HEADER]).toBe('sign');
      return { ok: true, status: 200, json: async () => ({ user_id: USER, idps: ['google'] }) };
    }, 'sign');
    expect((await c.recordedIdps({ user_id: USER })).idps).toEqual(['google']);
  });
});

// D-7(b) S4b part 2 — email-proof (sign), email-matches (org; PO ruling 2026-12-15) and link (org).
describe('S4b part 2 contracts', () => {
  const OTHER = '00000000-0000-7000-8000-00000000a0ff';
  function client(fetchFn: AuthS2sFetch, caller: AuthS2sCaller) {
    return new AuthSignInLinksHttpClient({ caller, fetchFn, env: { AUTH_S2S_KEY_ORG: 'k-org', AUTH_S2S_KEY_SIGN: 'k-sign', AUTH_SERVICE_URL: 'http://auth:1' } });
  }
  const answer = (b: unknown): AuthS2sFetch => async () => ({ ok: true, status: 200, json: async () => b });

  it('caller lists: email-proof sign only; email-matches and link org only', () => {
    expect(AUTH_S2S_ROUTE_CALLERS[AUTH_SIGN_IN_EMAIL_PROOF_PATH]).toEqual(['sign']);
    expect(AUTH_S2S_ROUTE_CALLERS[AUTH_SIGN_IN_EMAIL_MATCHES_PATH]).toEqual(['org']);
    expect(AUTH_S2S_ROUTE_CALLERS[AUTH_SIGN_IN_LINK_CREATE_PATH]).toEqual(['org']);
  });

  it('request checks: exact keys, uuids, bounded distinct ids, nullable snapshot', () => {
    expect(authSignInEmailProofRequestProblem({ user_id: USER, email: 'a@b.c', request_id: 'r' })).toBeNull();
    expect(authSignInEmailProofRequestProblem({ user_id: USER, email: 'a@b.c', request_id: 'r', x: 1 })).toBe('x');
    expect(authSignInEmailProofRequestProblem({ user_id: 'u', email: 'a@b.c', request_id: 'r' })).toBe('user_id');
    expect(authSignInEmailMatchesRequestProblem({ user_ids: [USER], email: 'a@b.c', request_id: 'r' })).toBeNull();
    expect(authSignInEmailMatchesRequestProblem({ user_ids: [], email: 'a@b.c', request_id: 'r' })).toBe('user_ids');
    expect(authSignInEmailMatchesRequestProblem({ user_ids: [USER, USER], email: 'a@b.c', request_id: 'r' })).toBe('user_ids');
    const many = Array.from({ length: AUTH_SIGN_IN_EMAIL_MATCHES_USERS_MAX + 1 }, (_, i) => `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`);
    expect(authSignInEmailMatchesRequestProblem({ user_ids: many, email: 'a@b.c', request_id: 'r' })).toBe('user_ids');
    expect(authSignInLinkCreateRequestProblem({ user_id: USER, provider: 'cognito', provider_subject: 's', email_snapshot: null, request_id: 'r' })).toBeNull();
    expect(authSignInLinkCreateRequestProblem({ user_id: USER, provider: 'cognito', provider_subject: '', email_snapshot: null, request_id: 'r' })).toBe('provider_subject');
  });

  it('clients: shapes checked; an answer for another user or an id that was not asked about fails closed', async () => {
    expect(await client(answer({ user_id: USER, proven_at: null }), 'sign').emailProof({ user_id: USER, email: 'a@b.c', request_id: 'r' })).toEqual({ user_id: USER, proven_at: null });
    await expect(client(answer({ user_id: OTHER, proven_at: null }), 'sign').emailProof({ user_id: USER, email: 'a@b.c', request_id: 'r' })).rejects.toBeInstanceOf(AuthServiceUnavailableError);
    expect(await client(answer({ user_ids: [USER] }), 'org').emailMatches({ user_ids: [USER], email: 'a@b.c', request_id: 'r' })).toEqual({ user_ids: [USER] });
    await expect(client(answer({ user_ids: [OTHER] }), 'org').emailMatches({ user_ids: [USER], email: 'a@b.c', request_id: 'r' })).rejects.toBeInstanceOf(AuthServiceUnavailableError);
    expect(await client(answer({ user_id: USER, outcome: 'linked' }), 'org').createLink({ user_id: USER, provider: 'cognito', provider_subject: 's', email_snapshot: null, request_id: 'r' })).toEqual({ user_id: USER, outcome: 'linked' });
    await expect(client(answer({ user_id: USER, outcome: 'relinked' }), 'org').createLink({ user_id: USER, provider: 'cognito', provider_subject: 's', email_snapshot: null, request_id: 'r' })).rejects.toBeInstanceOf(AuthServiceUnavailableError);
  });
});
