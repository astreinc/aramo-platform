import type { ExecutionContext } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_SIGN_IN_EMAIL_MATCHES_PATH,
  AUTH_SIGN_IN_EMAIL_PROOF_PATH,
  AUTH_SIGN_IN_IDPS_PATH,
  AUTH_SIGN_IN_LINK_CREATE_PATH,
  AUTH_SIGN_IN_LINK_FACTS_PATH,
  AUTH_SIGN_IN_LINKS_REMOVE_PATH,
  authS2sBodyDigest,
  buildAuthS2sGet,
  buildAuthS2sPost,
  type AuthS2sCaller,
} from '@aramo/auth-connections';

import { AuthS2sRequestGuard, AuthSignInLinksController } from '../app/auth/sign-in-links.controller.js';
import type { SignInLinkStore } from '../app/auth/sign-in-link-store.adapter.js';

// D-7(b) (LOCKED) R-2 / R-5, PO ruling H1 — auth-service's sign-in link contracts: the aramo-auth-s2s-v1 guard
// (per-route caller lists, per-caller keys) and the three routes over the SIGN_IN_LINK_STORE port.

const USER = '00000000-0000-7000-8000-00000000b001';
const KEYS = { AUTH_S2S_KEY_ORG: 'k-org-test', AUTH_S2S_KEY_SIGN: 'k-sign-test' };

function ctx(req: { method: string; url: string; headers: Record<string, string> }): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => ({ ...req, originalUrl: req.url, requestId: 'rq-1' }) }) } as unknown as ExecutionContext;
}

function signedGet(caller: AuthS2sCaller, secret: string, path = AUTH_SIGN_IN_IDPS_PATH, user = USER) {
  const r = buildAuthS2sGet({ baseUrl: 'http://auth-service:3001', path, query: { user_id: user }, caller, secret, nowSec: Math.floor(Date.now() / 1000) });
  return { method: 'GET', url: r.url.replace('http://auth-service:3001', ''), headers: r.headers };
}

function signedPost(caller: AuthS2sCaller, secret: string, path: string, body: object) {
  const r = buildAuthS2sPost({ baseUrl: 'http://auth-service:3001', path, body, caller, secret, nowSec: Math.floor(Date.now() / 1000) });
  return { method: 'POST', url: r.url.replace('http://auth-service:3001', ''), headers: r.headers };
}

describe('AuthS2sRequestGuard (aramo-auth-s2s-v1)', () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(KEYS)) vi.stubEnv(k, v);
  });
  afterEach(() => vi.unstubAllEnvs());

  const guard = new AuthS2sRequestGuard();

  it('admits sign on idps and org on remove / facts, each with its own key', () => {
    expect(guard.canActivate(ctx(signedGet('sign', KEYS.AUTH_S2S_KEY_SIGN)))).toBe(true);
    expect(guard.canActivate(ctx(signedPost('org', KEYS.AUTH_S2S_KEY_ORG, AUTH_SIGN_IN_LINKS_REMOVE_PATH, { user_id: USER, request_id: 'r' })))).toBe(true);
    expect(guard.canActivate(ctx(signedPost('org', KEYS.AUTH_S2S_KEY_ORG, AUTH_SIGN_IN_LINK_FACTS_PATH, { user_id: USER, emails: [], request_id: 'r' })))).toBe(true);
  });

  it('refuses sign on remove (403 caller_not_allowed) — Sign can never remove sign-in links', () => {
    expect(() => guard.canActivate(ctx(signedPost('sign', KEYS.AUTH_S2S_KEY_SIGN, AUTH_SIGN_IN_LINKS_REMOVE_PATH, { user_id: USER, request_id: 'r' })))).toThrow(
      expect.objectContaining({ statusCode: 403 }) as unknown as Error,
    );
  });

  it('refuses org on idps (403) and an unlisted path (403)', () => {
    expect(() => guard.canActivate(ctx(signedGet('org', KEYS.AUTH_S2S_KEY_ORG)))).toThrow(expect.objectContaining({ statusCode: 403 }) as unknown as Error);
    expect(() => guard.canActivate(ctx(signedGet('sign', KEYS.AUTH_S2S_KEY_SIGN, '/internal/auth/other')))).toThrow(expect.objectContaining({ statusCode: 403 }) as unknown as Error);
  });

  it('refuses a signature made with another caller key (401) and an unset key (503)', () => {
    expect(() => guard.canActivate(ctx(signedGet('sign', KEYS.AUTH_S2S_KEY_ORG)))).toThrow(expect.objectContaining({ statusCode: 401 }) as unknown as Error);
    vi.stubEnv('AUTH_S2S_KEY_SIGN', '');
    expect(() => guard.canActivate(ctx(signedGet('sign', KEYS.AUTH_S2S_KEY_SIGN)))).toThrow(expect.objectContaining({ statusCode: 503, code: 'AUTH_SERVICE_UNAVAILABLE' }) as unknown as Error);
  });
});

describe('AuthSignInLinksController', () => {
  const store = {
    removeAllForUser: vi.fn(async () => ({ external_identities: 2, external_identity_idps: 1, pending_links: 1 })),
    retirementFacts: vi.fn(async () => ({ cognito_sub: 'sub-1', links: 2, shared_identity_users: 0 })),
    recordedIdps: vi.fn(async () => ['google', 'google', 'apple']),
  } as unknown as SignInLinkStore;
  const c = new AuthSignInLinksController(store);

  it('remove: digest-bound body → counts for the user', async () => {
    const body = { user_id: USER, request_id: 'pr-1' };
    await expect(c.remove(body, authS2sBodyDigest(body), 'rq')).resolves.toEqual({ user_id: USER, external_identities: 2, external_identity_idps: 1, pending_links: 1 });
    expect(store.removeAllForUser).toHaveBeenCalledWith(USER);
  });

  it('remove: missing digest 400, mismatched digest 401, bad body 400', async () => {
    const body = { user_id: USER, request_id: 'pr-1' };
    await expect(c.remove(body, undefined, 'rq')).rejects.toMatchObject({ statusCode: 400 });
    await expect(c.remove(body, authS2sBodyDigest({ ...body, request_id: 'x' }), 'rq')).rejects.toMatchObject({ statusCode: 401 });
    const bad = { user_id: 'nope', request_id: 'pr-1' };
    await expect(c.remove(bad, authS2sBodyDigest(bad), 'rq')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('facts: the sign-in part of the dependency check', async () => {
    const body = { user_id: USER, emails: ['ada@example.com'], request_id: 'pr-1' };
    await expect(c.facts(body, authS2sBodyDigest(body), 'rq')).resolves.toEqual({ user_id: USER, cognito_sub: 'sub-1', links: 2, shared_identity_users: 0 });
    expect(store.retirementFacts).toHaveBeenCalledWith(USER, ['ada@example.com']);
  });

  it('idps: distinct, sorted provider names only', async () => {
    await expect(c.idps(USER, 'rq')).resolves.toEqual({ user_id: USER, idps: ['apple', 'google'] });
    await expect(c.idps('x', 'rq')).rejects.toMatchObject({ statusCode: 400 });
  });
});

// D-7(b) S4b part 2 — the three routes the move adds: email-proof (caller sign; W2 rule 1), email-matches (caller org;
// PO ruling 2026-12-15, the verified-email lookup) and link (caller org; operator-created accounts, S4B2-DV-2).
describe('S4b part 2 routes — callers', () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(KEYS)) vi.stubEnv(k, v);
  });
  afterEach(() => vi.unstubAllEnvs());
  const guard = new AuthS2sRequestGuard();
  const proof = { user_id: USER, email: 'ada@example.com', request_id: 'r' };
  const matches = { user_ids: [USER], email: 'ada@example.com', request_id: 'r' };
  const link = { user_id: USER, provider: 'cognito', provider_subject: 'sub-1', email_snapshot: null, request_id: 'r' };

  it('email-proof admits sign only; email-matches and link admit org only (403 otherwise)', () => {
    expect(guard.canActivate(ctx(signedPost('sign', KEYS.AUTH_S2S_KEY_SIGN, AUTH_SIGN_IN_EMAIL_PROOF_PATH, proof)))).toBe(true);
    expect(guard.canActivate(ctx(signedPost('org', KEYS.AUTH_S2S_KEY_ORG, AUTH_SIGN_IN_EMAIL_MATCHES_PATH, matches)))).toBe(true);
    expect(guard.canActivate(ctx(signedPost('org', KEYS.AUTH_S2S_KEY_ORG, AUTH_SIGN_IN_LINK_CREATE_PATH, link)))).toBe(true);
    const refused = expect.objectContaining({ statusCode: 403 }) as unknown as Error;
    expect(() => guard.canActivate(ctx(signedPost('org', KEYS.AUTH_S2S_KEY_ORG, AUTH_SIGN_IN_EMAIL_PROOF_PATH, proof)))).toThrow(refused);
    expect(() => guard.canActivate(ctx(signedPost('sign', KEYS.AUTH_S2S_KEY_SIGN, AUTH_SIGN_IN_EMAIL_MATCHES_PATH, matches)))).toThrow(refused);
    expect(() => guard.canActivate(ctx(signedPost('sign', KEYS.AUTH_S2S_KEY_SIGN, AUTH_SIGN_IN_LINK_CREATE_PATH, link)))).toThrow(refused);
  });
});

describe('S4b part 2 routes — AuthSignInLinksController', () => {
  const OTHER = '00000000-0000-7000-8000-00000000b002';
  function controller(over: { proven?: Date | null; matched?: string[]; linked?: { user_id: string; created: boolean } } = {}) {
    const store = {
      emailProvenAt: vi.fn(async () => (over.proven === undefined ? new Date('2026-01-02T03:04:05.000Z') : over.proven)),
      usersWithFederatedEmailLink: vi.fn(async () => over.matched ?? [USER]),
      link: vi.fn(async () => ({ id: 'l-1', ...(over.linked ?? { user_id: USER, created: true }) })),
    } as unknown as SignInLinkStore & Record<string, ReturnType<typeof vi.fn>>;
    return { c: new AuthSignInLinksController(store), store };
  }

  it('email-proof: the earliest proving link as ISO, or null; a bad or tampered body never reaches the store', async () => {
    const body = { user_id: USER, email: 'ada@example.com', request_id: 'r' };
    const x = controller();
    await expect(x.c.emailProof(body, authS2sBodyDigest(body), 'rq')).resolves.toEqual({ user_id: USER, proven_at: '2026-01-02T03:04:05.000Z' });
    expect(x.store['emailProvenAt']).toHaveBeenCalledWith(USER, 'ada@example.com');
    await expect(controller({ proven: null }).c.emailProof(body, authS2sBodyDigest(body), 'rq')).resolves.toEqual({ user_id: USER, proven_at: null });
    const y = controller();
    await expect(y.c.emailProof(body, authS2sBodyDigest({ ...body, email: 'eve@example.com' }), 'rq')).rejects.toMatchObject({ statusCode: 401 });
    const extra = { ...body, extra: 1 };
    await expect(y.c.emailProof(extra, authS2sBodyDigest(extra), 'rq')).rejects.toMatchObject({ statusCode: 400 });
    expect(y.store['emailProvenAt']).not.toHaveBeenCalled();
  });

  it('email-matches: only requested ids come back, distinct and sorted; more than 20 ids is 400', async () => {
    const body = { user_ids: [OTHER, USER], email: 'ada@example.com', request_id: 'r' };
    const x = controller({ matched: [USER, USER, '00000000-0000-7000-8000-00000000ffff'] });
    await expect(x.c.emailMatches(body, authS2sBodyDigest(body), 'rq')).resolves.toEqual({ user_ids: [USER] });
    const tooMany = { user_ids: Array.from({ length: 21 }, (_, i) => `00000000-0000-7000-8000-${String(i).padStart(12, '0')}`), email: 'ada@example.com', request_id: 'r' };
    await expect(x.c.emailMatches(tooMany, authS2sBodyDigest(tooMany), 'rq')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('link: linked / already_linked / subject_linked_to_other_user (an existing link is never re-pointed)', async () => {
    const body = { user_id: USER, provider: 'cognito', provider_subject: 'sub-1', email_snapshot: 'ada@example.com', request_id: 'r' };
    await expect(controller().c.link(body, authS2sBodyDigest(body), 'rq')).resolves.toEqual({ user_id: USER, outcome: 'linked' });
    await expect(controller({ linked: { user_id: USER, created: false } }).c.link(body, authS2sBodyDigest(body), 'rq')).resolves.toEqual({ user_id: USER, outcome: 'already_linked' });
    await expect(controller({ linked: { user_id: OTHER, created: false } }).c.link(body, authS2sBodyDigest(body), 'rq')).resolves.toEqual({ user_id: USER, outcome: 'subject_linked_to_other_user' });
  });
});
