import { randomBytes } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PkceService } from '../lib/pkce.service.js';
import { SessionOrchestratorService } from '../lib/session-orchestrator.service.js';
import type { PrincipalDirectory } from '../lib/principal-directory.port.js';

// AUTH-SIGNIN-1 Amendment A1 (LOCKED) — the orchestrator's relay mode: a state sealed
// with a hand-back block is accepted ONLY on the relay (and only such a state there);
// the relay resolves the principal for the sealed organization but mints NOTHING; the
// organization host's hand-back re-proves eligibility, then mints.

const TENANT = '01a1d5ca-d307-72f3-8696-a48f87492424';
const USER = '01900000-0000-7000-8000-000000000001';

function build(opts: { resolveScopes?: unknown } = {}) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ id_token: 'id-token' }) })));
  const pkce = new PkceService();
  const cognito = { verify: vi.fn(async () => ({ sub: 'g-sub', email: 'shop@manjal.co.in', email_verified: true, token_use: 'id', idp: 'google' })) };
  const principals = {
    resolveSession: vi.fn(async () => ({ kind: 'resolved', principal_id: USER, context_id: TENANT, scopes: [], authz_version: 7 })),
    resolveScopes: vi.fn(async () => opts.resolveScopes ?? { kind: 'resolved', scopes: [], authz_version: 9, claims: {} }),
  };
  const refreshTokens = { create: vi.fn(async () => ({ id: 'rt-1' })) };
  const jwtIssuer = { sign: vi.fn(async () => 'jwt') };
  const audit = { record: vi.fn(async () => undefined) };
  const orch = new SessionOrchestratorService(pkce, cognito as never, principals as unknown as PrincipalDirectory, refreshTokens as never, jwtIssuer as never, audit as never);
  const state = (handback: boolean) =>
    pkce.encryptState({
      verifier: 'v'.repeat(64),
      state: 'st',
      consumer: 'org',
      issued_at: Math.floor(Date.now() / 1000),
      host_class: 'TENANT',
      context_id: TENANT,
      return_to: '/org/roles',
      ...(handback ? { handback: { target_host: 'manjal.aramo.ai', nonce_hash: 'nh' } } : {}),
    });
  const run = (cipher: string, relay: boolean) =>
    orch.handleCallback({
      consumer: 'org',
      code: 'c',
      state: 'st',
      cognitoError: undefined,
      cognitoErrorDescription: undefined,
      pkceStateCipher: cipher,
      derivedBase: relay ? 'https://auth.aramo.ai' : 'https://manjal.aramo.ai',
      hostClass: 'TENANT',
      contextId: TENANT,
      relay,
    });
  return { orch, state, run, principals, refreshTokens, jwtIssuer, audit };
}

describe('SessionOrchestratorService — relay mode (AUTH-SIGNIN-1 A1)', () => {
  beforeEach(() => vi.stubEnv('AUTH_PKCE_STATE_KEY', randomBytes(32).toString('base64url')));
  beforeEach(() => {
    vi.stubEnv('AUTH_COGNITO_DOMAIN', 'login.aramo.ai');
    vi.stubEnv('AUTH_COGNITO_CLIENT_ID', 'client');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('on the relay: resolves for the sealed organization and mints nothing', async () => {
    const h = build();
    expect(await h.run(h.state(true), true)).toEqual({
      kind: 'resolved_for_handback',
      principalId: USER,
      contextId: TENANT,
      returnTo: '/org/roles',
      handback: { target_host: 'manjal.aramo.ai', nonce_hash: 'nh' },
    });
    expect(h.principals.resolveSession).toHaveBeenCalledWith(expect.objectContaining({ host_class: 'TENANT', context_id: TENANT }));
    // The exchange used the relay's return address.
    const body = String((vi.mocked(fetch).mock.calls[0]?.[1] as RequestInit).body);
    expect(decodeURIComponent(body)).toContain('redirect_uri=https://auth.aramo.ai/auth/org/callback');
    expect(h.refreshTokens.create).not.toHaveBeenCalled();
    expect(h.jwtIssuer.sign).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('a relay state is refused off the relay, and the relay refuses a plain state (before any exchange)', async () => {
    const h = build();
    expect(await h.run(h.state(true), false)).toEqual({ kind: 'validation_error', reason: 'relay_state_mismatch' });
    expect(await h.run(h.state(false), true)).toEqual({ kind: 'validation_error', reason: 'relay_state_mismatch' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('off the relay a plain state still mints exactly as before', async () => {
    const h = build();
    expect(await h.run(h.state(false), false)).toMatchObject({ kind: 'success', accessJwt: 'jwt', returnTo: '/org/roles' });
    expect(h.jwtIssuer.sign).toHaveBeenCalledWith(expect.objectContaining({ sub: USER, tenant_id: TENANT, authz_version: 7 }));
  });

  it('hand-back mint re-proves eligibility and uses the CURRENT authz version', async () => {
    const h = build();
    expect(await h.orch.mintForHandback({ consumer: 'org', principalId: USER, contextId: TENANT })).toEqual({ kind: 'minted', accessJwt: 'jwt', refreshTokenPlaintext: expect.any(String) });
    expect(h.principals.resolveScopes).toHaveBeenCalledWith({ principal_id: USER, context_id: TENANT, consumer: 'org' });
    expect(h.jwtIssuer.sign).toHaveBeenCalledWith(expect.objectContaining({ authz_version: 9 }));
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ event_type: 'identity.session.issued', context_id: TENANT }));
  });

  it('hand-back mint refused when eligibility is lost (nothing minted)', async () => {
    const h = build({ resolveScopes: { kind: 'denied', reason: 'membership_inactive' } });
    expect(await h.orch.mintForHandback({ consumer: 'org', principalId: USER, contextId: TENANT })).toEqual({ kind: 'auth_error', reason: 'membership_inactive' });
    expect(h.refreshTokens.create).not.toHaveBeenCalled();
  });
});

describe('PkceService — relay tickets', () => {
  beforeEach(() => vi.stubEnv('AUTH_PKCE_STATE_KEY', randomBytes(32).toString('base64url')));
  afterEach(() => vi.unstubAllEnvs());

  it('opens only with the same purpose, unexpired, untampered', () => {
    const p = new PkceService();
    const t = p.seal('relay_start', { target_host: 'manjal.aramo.ai' });
    expect(p.open('relay_start', t, 600)).toMatchObject({ target_host: 'manjal.aramo.ai', purpose: 'relay_start' });
    expect(p.open('relay_signout', t, 600)).toBeNull();
    expect(p.open('relay_start', t.slice(0, -3) + 'abc', 600)).toBeNull();
    expect(p.open('relay_start', undefined, 600)).toBeNull();
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 601_000);
    expect(p.open('relay_start', t, 600)).toBeNull();
    vi.useRealTimers();
  });
});
