import { randomBytes } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectiveAuthorizationResolver } from '@aramo/auth';
import type { HandbackCodeService, RefreshTokenService } from '@aramo/auth-storage';
import { AuthController, PkceService } from '@aramo/auth-core';
import type { CookieVerifierService, HostBaseResolver, RefreshOrchestratorService, SessionOrchestratorService } from '@aramo/auth-core';

// AUTH-SIGNIN-1 Amendment A1 (LOCKED) — the central sign-in relay, end to end through
// the controller: the organization host hops to the relay; the relay re-validates the
// host, starts Cognito with its fixed return, and hands back a single-use code; the
// organization host redeems it and only THEN mints. Sign-out returns the same way.
// Off (the default) = today's per-host flow, byte for byte.

const RELAY = 'auth.aramo.test';
const ORG_HOST = 'manjal.aramo.test';
const ORG_BASE = `https://${ORG_HOST}`;
const TENANT = '01a1d5ca-d307-72f3-8696-a48f87492424';
const OTHER_TENANT = '01a1d5ca-d307-72f3-8696-a48f87490000';
const USER = '01900000-0000-7000-8000-000000000001';

type Res = { cookie: ReturnType<typeof vi.fn>; redirect: ReturnType<typeof vi.fn>; setHeader: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
function makeRes(): Res {
  const r = { cookie: vi.fn(), redirect: vi.fn(), setHeader: vi.fn(), status: vi.fn(), json: vi.fn() };
  r.status.mockReturnValue(r);
  return r;
}
const req = (host: string, cookies: Record<string, string> = {}) => ({ get: (h: string) => (h === 'host' ? host : undefined), cookies, requestId: 'rq' }) as never;
const location = (res: Res) => new URL(String(res.redirect.mock.calls[0]?.[1]));
const cookieSet = (res: Res, name: string) => res.cookie.mock.calls.find(([n, v]) => n === name && v !== '');

function hostBase(active: Record<string, { contextId: string; idp?: string | null }> = { [ORG_HOST]: { contextId: TENANT, idp: 'google' } }) {
  return {
    resolve: vi.fn(async (host: string | undefined) => {
      const h = (host ?? '').toLowerCase();
      const t = active[h];
      if (t !== undefined) return { derivedBase: `https://${h}`, identityProvider: t.idp ?? null, hostClass: 'TENANT', contextId: t.contextId };
      if (h === 'sign.aramo.test') return { derivedBase: 'https://sign.aramo.test', identityProvider: null, hostClass: 'PRODUCT', contextId: null };
      return { derivedBase: null, identityProvider: null, hostClass: null, contextId: null };
    }),
  } as unknown as HostBaseResolver & { resolve: ReturnType<typeof vi.fn> };
}

function build(over: { hostBase?: ReturnType<typeof hostBase>; sessionOrch?: Partial<SessionOrchestratorService>; handbacks?: Partial<HandbackCodeService> } = {}) {
  const pkce = new PkceService();
  const handbacks = { issue: vi.fn(async () => 'H'.repeat(43)), redeem: vi.fn(async () => null), ...(over.handbacks ?? {}) };
  const sessionOrch = { handleCallback: vi.fn(), mintForHandback: vi.fn(), ...(over.sessionOrch ?? {}) };
  const refreshTokens = { revoke: vi.fn(), findByHash: vi.fn() } as unknown as RefreshTokenService;
  const c = new AuthController(
    pkce,
    sessionOrch as unknown as SessionOrchestratorService,
    {} as RefreshOrchestratorService,
    {} as CookieVerifierService,
    refreshTokens,
    { record: vi.fn() } as never,
    over.hostBase ?? hostBase(),
    { resolve: vi.fn() } as unknown as EffectiveAuthorizationResolver,
    handbacks as unknown as HandbackCodeService,
  );
  return { c, pkce, handbacks, sessionOrch };
}

const ENV: Record<string, string> = {
  AUTH_PKCE_STATE_KEY: randomBytes(32).toString('base64url'),
  AUTH_COGNITO_DOMAIN: 'login.aramo.test',
  AUTH_COGNITO_CLIENT_ID: 'client-123',
  AUTH_CENTRAL_SIGNIN: 'on',
  AUTH_CENTRAL_HOST: RELAY,
};

describe('AUTH-SIGNIN-1 A1 — central sign-in relay', () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
  });
  afterEach(() => vi.unstubAllEnvs());

  // Steps 1-2: from the organization host to the relay.
  async function startAtOrg(h = build()) {
    const res = makeRes();
    await h.c.login('org', req(ORG_HOST), res as never, undefined, '/org/roles?from=sign', 'google');
    return { res, h, nonce: String(cookieSet(res, 'aramo_relay_nonce_org')?.[1] ?? ''), ticket: location(res).searchParams.get('t') ?? '' };
  }

  it('the sign-in starts on the organization host and hops to the relay; no PKCE cookie there', async () => {
    const { res, nonce, ticket } = await startAtOrg();
    const u = location(res);
    expect(u.origin + u.pathname).toBe(`https://${RELAY}/auth/org/start`);
    expect(ticket.length).toBeGreaterThan(40);
    expect(nonce.length).toBeGreaterThan(40);
    expect(res.redirect.mock.calls[0]?.[1]).not.toContain(nonce); // only the nonce hash travels (sealed)
    expect(res.cookie.mock.calls.some(([n]) => String(n).startsWith('aramo_pkce'))).toBe(false);
    const nonceOpts = cookieSet(res, 'aramo_relay_nonce_org')?.[2] as { path: string; httpOnly: boolean; domain?: string };
    expect(nonceOpts).toMatchObject({ path: '/auth', httpOnly: true });
    expect(nonceOpts.domain).toBeUndefined(); // host-only
  });

  it('switch off = today: the organization host goes straight to Cognito with its own callback', async () => {
    vi.stubEnv('AUTH_CENTRAL_SIGNIN', '');
    const res = makeRes();
    await build().c.login('org', req(ORG_HOST), res as never);
    const u = location(res);
    expect(u.host).toBe('login.aramo.test');
    expect(u.searchParams.get('redirect_uri')).toBe(`${ORG_BASE}/auth/org/callback`);
  });

  it('the Sign host (PRODUCT) and the sign consumer never use the relay', async () => {
    const res = makeRes();
    await build().c.login('sign', req('sign.aramo.test'), res as never);
    expect(location(res).host).toBe('login.aramo.test');
    expect(location(res).searchParams.get('redirect_uri')).toBe('https://sign.aramo.test/auth/sign/callback');
  });

  it('relay start: re-validates the host, sets its own PKCE cookie with the hand-back, and uses the fixed relay return', async () => {
    const { ticket } = await startAtOrg();
    const h = build();
    const res = makeRes();
    await h.c.relayStart('org', req(RELAY), res as never, ticket);
    const u = location(res);
    expect(u.host).toBe('login.aramo.test');
    expect(u.searchParams.get('redirect_uri')).toBe(`https://${RELAY}/auth/org/callback`);
    expect(u.searchParams.get('identity_provider')).toBe('Google'); // the organization's pin, from the re-validated host
    const cipher = String(res.cookie.mock.calls.find(([n]) => String(n).startsWith('aramo_pkce'))?.[1]);
    const state = h.pkce.decryptState(cipher);
    expect(state).toMatchObject({ consumer: 'org', host_class: 'TENANT', context_id: TENANT, return_to: '/org/roles?from=sign', handback: { target_host: ORG_HOST } });
    expect(state.verifier.length).toBeGreaterThan(40);
    expect(u.toString()).not.toContain(state.verifier);
  });

  it('relay start refuses: on any other host (404), a tampered or reused-as-other-purpose ticket, an inactive organization', async () => {
    const { ticket } = await startAtOrg();
    await expect(build().c.relayStart('org', req(ORG_HOST), makeRes() as never, ticket)).rejects.toMatchObject({ statusCode: 404 });
    // With no trusted host the answer is the 400 JSON (never a redirect improvised from input).
    for (const bad of [ticket.slice(0, -4) + 'AAAA', 'not-a-ticket', build().pkce.seal('relay_signout', { target_host: ORG_HOST })]) {
      const res = makeRes();
      await expect(build().c.relayStart('org', req(RELAY), res as never, bad)).rejects.toMatchObject({ statusCode: 400, context: { details: { reason: 'relay_ticket_invalid' } } });
      expect(res.redirect).not.toHaveBeenCalled();
    }
    await expect(build({ hostBase: hostBase({}) }).c.relayStart('org', req(RELAY), makeRes() as never, ticket)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('relay start refuses a ticket whose host now belongs to another organization', async () => {
    const { ticket } = await startAtOrg();
    const res = makeRes();
    await expect(
      build({ hostBase: hostBase({ [ORG_HOST]: { contextId: OTHER_TENANT } }) }).c.relayStart('org', req(RELAY), res as never, ticket),
    ).rejects.toMatchObject({ context: { details: { reason: 'relay_ticket_invalid' } } });
    expect(res.cookie.mock.calls.some(([n]) => String(n).startsWith('aramo_pkce'))).toBe(false);
  });

  // Step 3: the relay callback resolves but does not mint; it hands back.
  async function relayCallback(h: ReturnType<typeof build>) {
    const { ticket } = await startAtOrg();
    const startRes = makeRes();
    await h.c.relayStart('org', req(RELAY), startRes as never, ticket);
    const cookie = startRes.cookie.mock.calls.find(([n]) => String(n).startsWith('aramo_pkce'))!;
    const res = makeRes();
    await h.c.callback('org', 'code-1', 'st', undefined, undefined, req(RELAY, { [String(cookie[0])]: String(cookie[1]) }), res as never);
    return res;
  }

  it('relay callback: exchanges with the relay return, binds to the re-validated organization, issues a hand-back, sets no session', async () => {
    const h = build({
      sessionOrch: {
        handleCallback: vi.fn(async () => ({ kind: 'resolved_for_handback' as const, principalId: USER, contextId: TENANT, returnTo: '/org/roles', handback: { target_host: ORG_HOST, nonce_hash: 'nh' } })),
      },
    });
    const res = await relayCallback(h);
    expect(h.sessionOrch.handleCallback).toHaveBeenCalledWith(expect.objectContaining({ relay: true, derivedBase: `https://${RELAY}`, hostClass: 'TENANT', contextId: TENANT }));
    expect(h.handbacks.issue).toHaveBeenCalledWith(expect.objectContaining({ target_host: ORG_HOST, context_id: TENANT, consumer_type: 'org', principal_id: USER, nonce_hash: 'nh', return_to: '/org/roles' }));
    const u = location(res);
    expect(u.origin + u.pathname).toBe(`${ORG_BASE}/auth/org/handoff`);
    expect(u.searchParams.get('code')).toBe('H'.repeat(43));
    expect(res.cookie.mock.calls.some(([n, v]) => /access|refresh/.test(String(n)) && v !== '')).toBe(false);
    expect(res.setHeader).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
  });

  it('relay callback errors land on the organization host, never the relay', async () => {
    const h = build({ sessionOrch: { handleCallback: vi.fn(async () => ({ kind: 'auth_error' as const, reason: 'idp_not_permitted_for_tenant' })) } });
    const res = await relayCallback(h);
    expect(location(res).origin).toBe(ORG_BASE);
    expect(location(res).pathname).toBe('/login');
    expect(h.handbacks.issue).not.toHaveBeenCalled();
  });

  // Step 4: the organization host redeems and mints.
  it('hand-back: redeemed once with this host, tenant, consumer and nonce, then minted HERE', async () => {
    const h = build({
      handbacks: { redeem: vi.fn(async () => ({ principal_id: USER, context_id: TENANT, consumer_type: 'org', return_to: '/org/roles' })) },
      sessionOrch: { mintForHandback: vi.fn(async () => ({ kind: 'minted' as const, accessJwt: 'jwt', refreshTokenPlaintext: 'rt' })) },
    });
    const res = makeRes();
    await h.c.handoff('org', req(ORG_HOST, { aramo_relay_nonce_org: 'N'.repeat(43) }), res as never, 'H'.repeat(43));
    expect(h.handbacks.redeem).toHaveBeenCalledWith({ code: 'H'.repeat(43), nonce: 'N'.repeat(43), target_host: ORG_HOST, context_id: TENANT, consumer_type: 'org' });
    expect(h.sessionOrch.mintForHandback).toHaveBeenCalledWith({ consumer: 'org', principalId: USER, contextId: TENANT });
    expect(cookieSet(res, 'aramo_access_token_org')?.[1]).toBe('jwt');
    expect(cookieSet(res, 'aramo_refresh_token_org')?.[1]).toBe('rt');
    expect(res.cookie).toHaveBeenCalledWith('aramo_relay_nonce_org', '', expect.objectContaining({ maxAge: 0 }));
    expect(location(res).origin).toBe(ORG_BASE);
    expect(location(res).pathname).toBe('/org/roles');
  });

  it('hand-back refused: no nonce cookie, an unknown or reused code, a non-organization host, eligibility lost', async () => {
    const noNonce = makeRes();
    const h = build();
    await h.c.handoff('org', req(ORG_HOST), noNonce as never, 'H'.repeat(43));
    expect(h.handbacks.redeem).not.toHaveBeenCalled();
    expect(location(noNonce).searchParams.get('reason')).toBe('handback_invalid');

    const reused = makeRes();
    await build().c.handoff('org', req(ORG_HOST, { aramo_relay_nonce_org: 'N'.repeat(43) }), reused as never, 'H'.repeat(43));
    expect(location(reused).searchParams.get('reason')).toBe('handback_invalid');

    const relayHost = makeRes();
    const hr = build();
    await hr.c.handoff('org', req('sign.aramo.test', { aramo_relay_nonce_org: 'N'.repeat(43) }), relayHost as never, 'H'.repeat(43));
    expect(hr.handbacks.redeem).not.toHaveBeenCalled();

    const suspended = makeRes();
    const hs = build({
      handbacks: { redeem: vi.fn(async () => ({ principal_id: USER, context_id: TENANT, consumer_type: 'org', return_to: null })) },
      sessionOrch: { mintForHandback: vi.fn(async () => ({ kind: 'auth_error' as const, reason: 'tenant_suspended' })) },
    });
    await hs.c.handoff('org', req(ORG_HOST, { aramo_relay_nonce_org: 'N'.repeat(43) }), suspended as never, 'H'.repeat(43));
    expect(location(suspended).searchParams.get('error')).toBe('TENANT_SUSPENDED');
    expect(suspended.cookie.mock.calls.some(([n, v]) => String(n).startsWith('aramo_access') && v !== '')).toBe(false);
  });

  // Sign-out.
  it('sign-out: the organization host clears locally, the relay ends Cognito with its fixed return, then returns to the organization', async () => {
    const h = build();
    const out = makeRes();
    await h.c.logoutRedirect('org', req(ORG_HOST), out as never);
    const hop = location(out);
    expect(hop.origin + hop.pathname).toBe(`https://${RELAY}/auth/org/logout-start`);

    const start = makeRes();
    await h.c.relayLogoutStart('org', req(RELAY), start as never, hop.searchParams.get('t') ?? '');
    const cognito = location(start);
    expect(cognito.host).toBe('login.aramo.test');
    expect(cognito.searchParams.get('logout_uri')).toBe(`https://${RELAY}/auth/org/signed-out`);
    const ret = cookieSet(start, 'aramo_relay_signout');
    expect(ret).toBeDefined();

    const back = makeRes();
    await h.c.relaySignedOut('org', req(RELAY, { aramo_relay_signout: String(ret?.[1]) }), back as never);
    expect(String(back.redirect.mock.calls[0]?.[1])).toBe(`${ORG_BASE}/signed-out`);
  });

  it('the relay sign-out routes answer only on the relay host', async () => {
    await expect(build().c.relaySignedOut('org', req(ORG_HOST), makeRes() as never)).rejects.toMatchObject({ statusCode: 404 });
    await expect(build().c.relayLogoutStart('org', req(ORG_HOST), makeRes() as never, 'x')).rejects.toMatchObject({ statusCode: 404 });
  });
});
