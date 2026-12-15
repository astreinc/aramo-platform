import { createHash } from 'node:crypto';

import type { AuthContextType } from '@aramo/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { digest, newClientSecret, pkceMatches } from '../app/integrations/credentials.js';
import { SignOAuthAuthorizeService, redirectUriAllowed } from '../app/integrations/oauth-authorize.service.js';
import { SignPublicApiGate } from '../app/integrations/public-api.gate.js';
import { SignApiRateLimiter } from '../app/integrations/rate-limit.js';
import { SignUserGrantTokenService } from '../app/integrations/user-grant-token.service.js';
import { SignFeatureGate } from '../app/sign-feature.gate.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-2, R-7, R-9 — third-party user
// authorization (authorization code + PKCE), refresh rotation, revocation, the activation
// switch and the plan gate.

const TENANT = '11111111-1111-7111-8111-111111111111';
const USER = '22222222-2222-7222-8222-222222222222';
const APP_ID = '33333333-3333-7333-8333-333333333333';
const INST_ID = '44444444-4444-7444-8444-444444444444';
const CRED_ID = '55555555-5555-7555-8555-555555555555';
const GRANT_ID = '66666666-6666-7666-8666-666666666666';
const VERIFIER = 'a'.repeat(43) + '-._~0123456789';
const CHALLENGE = createHash('sha256').update(VERIFIER, 'ascii').digest('base64url');
const REDIRECT = 'https://app.example.com/callback';

const app = (over: Record<string, unknown> = {}) => ({
  id: APP_ID,
  key: 'example-app',
  name: 'Example App',
  kind: 'THIRD_PARTY',
  status: 'ACTIVE',
  requested_permissions: ['sign:envelope:read', 'sign:envelope:create', 'sign:envelope:send'],
  modes: ['USER'],
  assertable_roles: [],
  delegation_profile: [],
  delegation_required_scope: null,
  created_at: new Date(),
  updated_at: new Date(),
  redirect_uris: [REDIRECT, 'http://127.0.0.1/cb'],
  owner_tenant_id: null,
  publisher: 'Example Inc',
  description: null,
  ...over,
});
const installation = (over: Record<string, unknown> = {}) => ({
  id: INST_ID,
  tenant_id: TENANT,
  application_id: APP_ID,
  status: 'ACTIVE',
  granted_permissions: ['sign:envelope:read', 'sign:envelope:create', 'sign:envelope:send'],
  modes: ['USER'],
  integration_role: null,
  role_assertion_enabled: false,
  first_party_auto: false,
  approved_by: null,
  approved_at: new Date(),
  revoked_by: null,
  revoked_at: null,
  created_at: new Date(),
  updated_at: new Date(),
  application: app(),
  role_mappings: [],
  ...over,
});
const SECRET = newClientSecret();
const cred = (over: Record<string, unknown> = {}) => ({
  id: CRED_ID,
  application_id: APP_ID,
  installation_id: null,
  client_id: 'sgc_example',
  secret_hash: digest(SECRET),
  status: 'ACTIVE',
  client_type: 'CONFIDENTIAL',
  created_by: null,
  created_at: new Date(),
  expires_at: null,
  last_used_at: null,
  revoked_at: null,
  application: app(),
  ...over,
});
const sender = (scopes = ['sign:envelope:read', 'sign:envelope:create', 'sign:envelope:send', 'sign:contact:read']): AuthContextType => ({
  sub: USER,
  consumer_type: 'sign',
  actor_kind: 'user',
  tenant_id: TENANT,
  scopes,
  iat: 0,
  exp: 0,
});

const plans = (included: boolean | 'throw') => ({
  planFeatureEnabled: vi.fn(async () => {
    if (included === 'throw') throw new Error('store down');
    return included;
  }),
});
const gate = (included: boolean | 'throw' = true) => new SignPublicApiGate(new SignFeatureGate(), plans(included));

let savedSwitch: string | undefined;
beforeEach(() => {
  savedSwitch = process.env['SIGN_PUBLIC_API_ENABLED'];
  process.env['SIGN_PUBLIC_API_ENABLED'] = '1';
});
afterEach(() => {
  if (savedSwitch === undefined) delete process.env['SIGN_PUBLIC_API_ENABLED'];
  else process.env['SIGN_PUBLIC_API_ENABLED'] = savedSwitch;
  vi.restoreAllMocks();
});

const reason = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return undefined;
  } catch (e) {
    return ((e as { context?: { details?: { reason?: string } } }).context?.details ?? {}).reason;
  }
};

describe('redirect URIs and PKCE', () => {
  it('exact match for confidential clients; loopback any port only for public clients', () => {
    expect(redirectUriAllowed(REDIRECT, [REDIRECT], false)).toBe(true);
    expect(redirectUriAllowed(`${REDIRECT}/x`, [REDIRECT], false)).toBe(false);
    expect(redirectUriAllowed('http://127.0.0.1:53121/cb', ['http://127.0.0.1/cb'], true)).toBe(true);
    expect(redirectUriAllowed('http://127.0.0.1:53121/cb', ['http://127.0.0.1/cb'], false)).toBe(false);
    expect(redirectUriAllowed('http://127.0.0.1:53121/other', ['http://127.0.0.1/cb'], true)).toBe(false);
    expect(redirectUriAllowed('https://127.0.0.1:53121/cb', ['http://127.0.0.1/cb'], true)).toBe(false);
  });
  it('S256 verifier must match the challenge', () => {
    expect(pkceMatches(VERIFIER, CHALLENGE)).toBe(true);
    expect(pkceMatches('b'.repeat(43), CHALLENGE)).toBe(false);
    expect(pkceMatches('short', CHALLENGE)).toBe(false);
    expect(pkceMatches(undefined, CHALLENGE)).toBe(false);
  });
});

describe('switch and plan gate (R-7, R-9)', () => {
  it('first-party applications are exempt, even with the switch off', async () => {
    delete process.env['SIGN_PUBLIC_API_ENABLED'];
    await expect(gate(false).assertThirdParty('FIRST_PARTY', TENANT, 'sign.api', 'r')).resolves.toBeUndefined();
  });
  it('switch off → public_api_not_enabled', async () => {
    delete process.env['SIGN_PUBLIC_API_ENABLED'];
    expect(await reason(gate(true).assertThirdParty('THIRD_PARTY', TENANT, 'sign.api', 'r'))).toBe('public_api_not_enabled');
  });
  it('not in the plan, or the plan store unreadable → plan_feature_not_included', async () => {
    expect(await reason(gate(false).assertThirdParty('THIRD_PARTY', TENANT, 'sign.api', 'r'))).toBe('plan_feature_not_included');
    expect(await reason(gate('throw').assertThirdParty('THIRD_PARTY', TENANT, 'sign.api', 'r'))).toBe('plan_feature_not_included');
  });
  it('switch on and in the plan → allowed', async () => {
    await expect(gate(true).assertThirdParty('THIRD_PARTY', TENANT, 'sign.api', 'r')).resolves.toBeUndefined();
  });
});

function authorizeHarness(opts: { kind?: string; inst?: ReturnType<typeof installation> | null; credential?: ReturnType<typeof cred>; included?: boolean } = {}) {
  const credential = opts.credential ?? cred();
  const inst = opts.inst === undefined ? installation() : opts.inst;
  const grants = {
    findCredentialWithApplication: vi.fn(async (id: string) => (id === credential.client_id ? credential : null)),
    upsertGrant: vi.fn(async (input: Record<string, unknown>) => ({ id: GRANT_ID, ...input })),
    createCode: vi.fn(async () => undefined),
  };
  const integrations = {
    findInstallation: vi.fn(async () => inst),
    findInstallationById: vi.fn(async () => inst),
  };
  const ctx = { tenantOf: vi.fn(async () => ({ id: TENANT, name: 'Astre Consulting', kind: opts.kind ?? 'BUSINESS' })) };
  const svc = new SignOAuthAuthorizeService(integrations as never, grants as never, ctx as never, gate(opts.included ?? true));
  return { svc, grants };
}
const params = (over: Record<string, unknown> = {}) => ({
  response_type: 'code',
  client_id: 'sgc_example',
  redirect_uri: REDIRECT,
  scope: 'sign:envelope:read sign:envelope:create',
  state: 'xyz',
  code_challenge: CHALLENGE,
  code_challenge_method: 'S256',
  ...over,
});

describe('authorization endpoint (R-2)', () => {
  it('describes the app, the organization and the scopes the user can give', async () => {
    const { svc } = authorizeHarness();
    const d = await svc.describe(sender(), params(), 'r');
    expect(d.application).toMatchObject({ name: 'Example App', publisher: 'Example Inc' });
    expect(d.organization.name).toBe('Astre Consulting');
    expect(d.scopes).toEqual(['sign:envelope:create', 'sign:envelope:read']);
  });
  it('Allow → a single-use code (stored as a digest) and the state, back to the redirect URI', async () => {
    const { svc, grants } = authorizeHarness();
    const r = await svc.decide(sender(), { ...params(), decision: 'allow' }, 'r');
    const url = new URL(r.redirect_to);
    expect(`${url.origin}${url.pathname}`).toBe(REDIRECT);
    expect(url.searchParams.get('state')).toBe('xyz');
    const code = url.searchParams.get('code') ?? '';
    expect(code.startsWith('sgz_')).toBe(true);
    const stored = grants.createCode.mock.calls[0]?.[0] as unknown as { code_hash: string; code_challenge: string };
    expect(stored.code_hash).toBe(digest(code));
    expect(stored.code_challenge).toBe(CHALLENGE);
  });
  it('Cancel → access_denied, nothing stored', async () => {
    const { svc, grants } = authorizeHarness();
    const r = await svc.decide(sender(), { ...params(), decision: 'cancel' }, 'r');
    expect(new URL(r.redirect_to).searchParams.get('error')).toBe('access_denied');
    expect(grants.upsertGrant).not.toHaveBeenCalled();
  });
  it('refuses: Personal account, no installation, unknown redirect, plain PKCE, scope beyond the user, app off', async () => {
    expect(await reason(authorizeHarness({ kind: 'PERSONAL' }).svc.describe(sender(), params(), 'r'))).toBe('personal_account');
    expect(await reason(authorizeHarness({ inst: null }).svc.describe(sender(), params(), 'r'))).toBe('installation_required');
    expect(await reason(authorizeHarness({ inst: installation({ status: 'REVOKED' }) }).svc.describe(sender(), params(), 'r'))).toBe('installation_required');
    expect(await reason(authorizeHarness().svc.describe(sender(), params({ redirect_uri: 'https://evil.example/cb' }), 'r'))).toBe('invalid_redirect_uri');
    expect(await reason(authorizeHarness().svc.describe(sender(), params({ code_challenge_method: 'plain' }), 'r'))).toBe('invalid_request');
    expect(await reason(authorizeHarness().svc.describe(sender(['sign:envelope:read']), params(), 'r'))).toBe('scope_not_granted');
    expect(await reason(authorizeHarness({ included: false }).svc.describe(sender(), params(), 'r'))).toBe('plan_feature_not_included');
    expect(await reason(authorizeHarness({ credential: cred({ application: app({ owner_tenant_id: '99999999-9999-7999-8999-999999999999' }) }) }).svc.describe(sender(), params(), 'r'))).toBe('invalid_client');
  });
});

function tokenHarness(opts: { credential?: ReturnType<typeof cred>; userScopes?: string[]; redemption?: unknown; rotation?: unknown } = {}) {
  const credential = opts.credential ?? cred();
  const grant = { id: GRANT_ID, tenant_id: TENANT, user_id: USER, application_id: APP_ID, installation_id: INST_ID, scopes: ['sign:envelope:read', 'sign:envelope:create'], revoked_at: null, application: app(), installation: installation() };
  const grants = {
    findCredentialWithApplication: vi.fn(async () => credential),
    redeemCode: vi.fn(async () => opts.redemption ?? { ok: true, code: { credential_id: CRED_ID, redirect_uri: REDIRECT, code_challenge: CHALLENGE, scopes: grant.scopes, grant_id: GRANT_ID }, grant }),
    rotateRefreshToken: vi.fn(async () => opts.rotation ?? { ok: true, previous: { credential_id: CRED_ID, scopes: grant.scopes, grant_id: GRANT_ID }, grant }),
    createRefreshToken: vi.fn(async () => undefined),
    touchGrant: vi.fn(async () => undefined),
    findRefreshToken: vi.fn(async () => ({ grant_id: GRANT_ID, credential_id: CRED_ID })),
    revokeGrantById: vi.fn(async () => undefined),
  };
  const integrations = {
    findInstallationById: vi.fn(async () => installation()),
    createToken: vi.fn(async () => ({})),
    touchCredential: vi.fn(async () => undefined),
    findTokenByHash: vi.fn(async () => null),
    revokeAccessToken: vi.fn(async () => undefined),
  };
  // D-7(b) R-1 — the user's current Sign scopes come from org-service's authorization endpoint.
  const currentAuthorization = { resolveCurrent: vi.fn(async () => ({ status: 'ok' as const, scopes: opts.userScopes ?? ['sign:envelope:read', 'sign:envelope:create', 'sign:envelope:send'] })) };
  const svc = new SignUserGrantTokenService(grants as never, integrations as never, gate(true), currentAuthorization);
  return { svc, grants, integrations };
}
const codeReq = (over: Record<string, unknown> = {}) => ({ grant_type: 'authorization_code', client_id: 'sgc_example', client_secret: SECRET, code: 'sgz_x', redirect_uri: REDIRECT, code_verifier: VERIFIER, ...over });

describe('token endpoint user grants (R-2)', () => {
  it('authorization_code → access token for the user (grant-bound) and a refresh token', async () => {
    const { svc, integrations, grants } = tokenHarness();
    const t = await svc.issue(codeReq(), 'r');
    expect(t).toMatchObject({ token_type: 'Bearer', mode: 'USER', tenant_id: TENANT, installation_id: INST_ID, scope: 'sign:envelope:create sign:envelope:read' });
    expect(t.access_token.startsWith('sgt_')).toBe(true);
    expect(t.refresh_token.startsWith('sgr_')).toBe(true);
    expect(integrations.createToken.mock.calls[0]?.[0]).toMatchObject({ mode: 'USER', subject_id: USER, grant_id: GRANT_ID });
    expect(grants.createRefreshToken.mock.calls[0]?.[0]).toMatchObject({ token_hash: digest(t.refresh_token), grant_id: GRANT_ID });
  });
  it('a public client sends no secret; a confidential client must', async () => {
    await expect(tokenHarness({ credential: cred({ client_type: 'PUBLIC' }) }).svc.issue(codeReq({ client_secret: undefined }), 'r')).resolves.toBeDefined();
    expect(await reason(tokenHarness({ credential: cred({ client_type: 'PUBLIC' }) }).svc.issue(codeReq(), 'r'))).toBe('invalid_client');
    expect(await reason(tokenHarness().svc.issue(codeReq({ client_secret: undefined }), 'r'))).toBe('invalid_client');
  });
  it('wrong verifier, wrong redirect, used or unknown code → invalid_grant', async () => {
    expect(await reason(tokenHarness().svc.issue(codeReq({ code_verifier: 'b'.repeat(43) }), 'r'))).toBe('invalid_grant');
    expect(await reason(tokenHarness().svc.issue(codeReq({ redirect_uri: `${REDIRECT}2` }), 'r'))).toBe('invalid_grant');
    expect(await reason(tokenHarness({ redemption: { ok: false, reason: 'used' } }).svc.issue(codeReq(), 'r'))).toBe('invalid_grant');
  });
  it('the user’s current role narrows the token; no authority left → invalid_grant', async () => {
    const t = await tokenHarness({ userScopes: ['sign:envelope:read'] }).svc.issue(codeReq(), 'r');
    expect(t.scope).toBe('sign:envelope:read');
    expect(await reason(tokenHarness({ userScopes: [] }).svc.issue(codeReq(), 'r'))).toBe('invalid_grant');
  });
  it('refresh rotates; it may only narrow the scope; a reused token is refused', async () => {
    const t = await tokenHarness().svc.issue({ grant_type: 'refresh_token', client_id: 'sgc_example', client_secret: SECRET, refresh_token: 'sgr_x', scope: 'sign:envelope:read' }, 'r');
    expect(t.scope).toBe('sign:envelope:read');
    expect(await reason(tokenHarness().svc.issue({ grant_type: 'refresh_token', client_id: 'sgc_example', client_secret: SECRET, refresh_token: 'sgr_x', scope: 'sign:envelope:send' }, 'r'))).toBe('invalid_scope');
    expect(await reason(tokenHarness({ rotation: { ok: false, reason: 'reused' } }).svc.issue({ grant_type: 'refresh_token', client_id: 'sgc_example', client_secret: SECRET, refresh_token: 'sgr_x' }, 'r'))).toBe('invalid_grant');
  });
  it('revoking a refresh token revokes its grant (RFC 7009 returns 200 either way)', async () => {
    const { svc, grants } = tokenHarness();
    await expect(svc.revoke({ client_id: 'sgc_example', client_secret: SECRET, token: 'sgr_abc' }, 'r')).resolves.toEqual({});
    expect(grants.revokeGrantById).toHaveBeenCalledWith(GRANT_ID);
  });
});

describe('rate limits (R-5)', () => {
  const headers = () => {
    const h: Record<string, string> = {};
    return { h, res: { setHeader: (k: string, v: string) => (h[k] = v) } };
  };
  it('within the limit: headers only; over it: 429 with Retry-After', async () => {
    let n = 0;
    const limiter = new SignApiRateLimiter({ hit: vi.fn(async () => ++n), deleteBefore: vi.fn() } as never);
    const now = new Date('2026-12-13T10:00:30.000Z');
    const a = headers();
    await limiter.consume('inst:x', 2, 'r', a.res, now);
    expect(a.h).toMatchObject({ 'RateLimit-Limit': '2', 'RateLimit-Remaining': '1', 'RateLimit-Reset': '30' });
    await limiter.consume('inst:x', 2, 'r', a.res, now);
    const b = headers();
    await expect(limiter.consume('inst:x', 2, 'r', b.res, now)).rejects.toMatchObject({ statusCode: 429, code: 'ESIGN_RATE_LIMITED' });
    expect(b.h['Retry-After']).toBe('30');
  });
  it('a counter failure never blocks the request', async () => {
    const limiter = new SignApiRateLimiter({ hit: vi.fn(async () => { throw new Error('db'); }) } as never);
    await expect(limiter.consume('inst:x', 1, 'r')).resolves.toBeUndefined();
  });
});
