import { createVerify } from 'node:crypto';

import type { ExecutionContext } from '@nestjs/common';
import { ORG_S2S_CALLER_HEADER, buildOrgMicrosoftTokenRequest, orgS2sBodyDigest, signOrgServiceRequest } from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgMicrosoftInternalTokenController } from '../app/microsoft/microsoft-internal-token.controller.js';
import { ORG_MICROSOFT_TOKEN_REFRESH_MARGIN_MS } from '../app/microsoft/microsoft-token-cache.js';
import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';

import { CLIENT_ID, MS_TENANT, TENANT, TEST_X5T, harness, setMicrosoftEnv, testKeys, type FetchRoute, type Harness } from './support/org-microsoft-fakes.js';

// Phase 3 R-4 / R-5 / §3 — the S2S token endpoint: signature, replay window, only a CONNECTED
// connection with sign_enabled, app-only (client credentials + certificate assertion), in-memory cache.

const SAVED = { ...process.env };
const SECRET = 'org-s2s-test-secret';
const TOKEN_URL = `https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/token`;

beforeEach(() => setMicrosoftEnv({ ORG_S2S_KEY_SIGN: SECRET, ORG_S2S_KEY_ATS: 'ats-key', ORG_S2S_KEY_DOCUMENTS: 'documents-key' }));
afterEach(() => {
  process.env = { ...SAVED };
  vi.useRealTimers();
});

let minted = 0;
const appTokenRoute: FetchRoute = (c) => (c.url === TOKEN_URL ? { status: 200, body: { access_token: `app-token-${++minted}`, expires_in: 3600, token_type: 'Bearer' } } : undefined);

function withConnection(over: Record<string, unknown> = {}): Harness {
  const h = harness([appTokenRoute]);
  h.db.connections.push({ id: 'c1', tenant_id: TENANT, ms_tenant_id: MS_TENANT, status: 'CONNECTED', sign_enabled: true, ats_enabled: false, ...over });
  return h;
}

describe('mintToken — who gets a token', () => {
  it('a CONNECTED connection with sign_enabled gets an app-only token (client credentials, certificate assertion)', async () => {
    const h = withConnection();
    const out = await h.service.mintToken(TENANT, 'r');
    expect(out.access_token).toMatch(/^app-token-\d+$/);
    expect(Date.parse(out.expires_at)).toBeGreaterThan(Date.now());
    expect(h.calls).toHaveLength(1);
    const form = new URLSearchParams(h.calls[0]?.body);
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.get('scope')).toBe('https://graph.microsoft.com/.default');
    expect(form.get('client_id')).toBe(CLIENT_ID);
    expect(form.get('client_assertion_type')).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    expect(form.has('client_secret')).toBe(false);
    const [head, claims, sig] = (form.get('client_assertion') ?? '').split('.');
    expect(JSON.parse(Buffer.from(head ?? '', 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT', x5t: TEST_X5T });
    const c = JSON.parse(Buffer.from(claims ?? '', 'base64url').toString()) as Record<string, unknown>;
    expect(c).toMatchObject({ aud: TOKEN_URL, iss: CLIENT_ID, sub: CLIENT_ID });
    expect((c['exp'] as number) - (c['iat'] as number)).toBe(600);
    expect(createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(testKeys().publicKey, Buffer.from(sig ?? '', 'base64url'))).toBe(true);
  });

  it('refused (409) when not connected, PENDING, REVOKED, or sign_enabled is off — and nothing is asked of Microsoft', async () => {
    const none = harness([appTokenRoute]);
    await expect(none.service.mintToken(TENANT, 'r')).rejects.toMatchObject({ code: 'ORG_MICROSOFT_CONFLICT', statusCode: 409, context: { details: { reason: 'not_connected' } } });
    for (const status of ['PENDING', 'REVOKED']) {
      await expect(withConnection({ status }).service.mintToken(TENANT, 'r')).rejects.toMatchObject({ context: { details: { reason: 'not_connected' } } });
    }
    const off = withConnection({ sign_enabled: false });
    await expect(off.service.mintToken(TENANT, 'r')).rejects.toMatchObject({ context: { details: { reason: 'product_not_enabled' } } });
    expect(off.calls).toEqual([]);
  });

  it('Microsoft refusing the token ⇒ 503 microsoft_unreachable, nothing cached', async () => {
    const h = harness([(c) => (c.url === TOKEN_URL ? { status: 401 } : undefined)]);
    h.db.connections.push({ id: 'c1', tenant_id: TENANT, ms_tenant_id: MS_TENANT, status: 'CONNECTED', sign_enabled: true });
    await expect(h.service.mintToken(TENANT, 'r')).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE', context: { details: { reason: 'microsoft_unreachable' } } });
    expect(h.cache.size()).toBe(0);
  });
});

describe('mintToken — in-memory cache until a minute before expiry', () => {
  it('reuses the cached token, re-mints inside the last minute, drops it on products off', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 14, 10, 0, 0) });
    const h = withConnection();
    const a = await h.service.mintToken(TENANT, 'r');
    const b = await h.service.mintToken(TENANT, 'r');
    expect(b).toEqual(a);
    expect(h.calls).toHaveLength(1);
    vi.setSystemTime(Date.now() + 3600_000 - ORG_MICROSOFT_TOKEN_REFRESH_MARGIN_MS - 1);
    expect((await h.service.mintToken(TENANT, 'r')).access_token).toBe(a.access_token);
    vi.setSystemTime(Date.now() + 2);
    const c = await h.service.mintToken(TENANT, 'r');
    expect(c.access_token).not.toBe(a.access_token);
    expect(h.calls).toHaveLength(2);
    await h.service.setProducts({ sub: 'u', tenant_id: TENANT, scopes: ['tenant:admin:integrations'] }, { sign_enabled: false }, 'r');
    expect(h.cache.size()).toBe(0);
    await expect(h.service.mintToken(TENANT, 'r')).rejects.toMatchObject({ context: { details: { reason: 'product_not_enabled' } } });
  });
});

// ── the HTTP surface: guard + controller ──

function ctx(req: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

function signedRequest(nowSec: number, tenant = TENANT): { req: Record<string, unknown>; body: Record<string, unknown>; digest: string } {
  const r = buildOrgMicrosoftTokenRequest({ baseUrl: 'http://org-service:3005', tenant_id: tenant, secret: SECRET, nowSec });
  const u = new URL(r.url);
  return { req: { method: 'POST', originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers: r.headers, requestId: 'r' }, body: JSON.parse(r.body) as Record<string, unknown>, digest: u.searchParams.get('body_sha256') ?? '' };
}

describe('OrgS2sRequestGuard (aramo-org-s2s-v2)', () => {
  const guard = new OrgS2sRequestGuard();
  const now = (): number => Math.floor(Date.now() / 1000);

  it('accepts a correctly signed request', () => {
    expect(guard.canActivate(ctx(signedRequest(now()).req))).toBe(true);
  });

  it('replay window: a request signed more than 300 s ago (or ahead) is refused 401', () => {
    expect(() => guard.canActivate(ctx(signedRequest(now() - 301).req))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
    expect(() => guard.canActivate(ctx(signedRequest(now() + 301).req))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED' }));
    expect(guard.canActivate(ctx(signedRequest(now() - 299).req))).toBe(true);
  });

  it('a wrong key, a changed digest, a missing signature are refused 401', () => {
    const r = signedRequest(now());
    process.env['ORG_S2S_KEY_SIGN'] = 'another-secret';
    expect(() => guard.canActivate(ctx(r.req))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED' }));
    process.env['ORG_S2S_KEY_SIGN'] = SECRET;
    const tampered = { ...r.req, originalUrl: `/internal/org/microsoft/token?body_sha256=${'0'.repeat(64)}` };
    expect(() => guard.canActivate(ctx(tampered))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED' }));
    expect(() => guard.canActivate(ctx({ ...r.req, headers: {} }))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED' }));
  });

  // Phase 3 Amendment A2-1 (LOCKED) — only Sign may ask for a Microsoft token.
  it('an ats or documents key on the token route is refused 403 (before the signature is checked)', () => {
    const r = signedRequest(now());
    const url = `http://org-service:3005${String(r.req['originalUrl'])}`;
    for (const [caller, key] of [['ats', 'ats-key'], ['documents', 'documents-key']] as const) {
      const headers = { ...(r.req['headers'] as Record<string, string>), ...signOrgServiceRequest({ method: 'POST', url, caller, secret: key, nowSec: now() }) };
      expect(() => guard.canActivate(ctx({ ...r.req, headers }))).toThrow(expect.objectContaining({ code: 'INSUFFICIENT_PERMISSIONS', statusCode: 403 }));
    }
  });

  it('a sign-signed request whose caller header is changed is refused (403 on this route; never accepted)', () => {
    const r = signedRequest(now());
    const headers = { ...(r.req['headers'] as Record<string, string>), [ORG_S2S_CALLER_HEADER]: 'ats' };
    expect(() => guard.canActivate(ctx({ ...r.req, headers }))).toThrow(expect.objectContaining({ statusCode: 403 }));
  });

  it('a v1-signed request (no caller header) is refused 401', () => {
    const r = signedRequest(now());
    const { [ORG_S2S_CALLER_HEADER]: _dropped, ...v1 } = r.req['headers'] as Record<string, string>;
    expect(() => guard.canActivate(ctx({ ...r.req, headers: v1 }))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
  });

  it('no secret configured ⇒ 503 (fail closed)', () => {
    delete process.env['ORG_S2S_KEY_SIGN'];
    expect(() => guard.canActivate(ctx(signedRequest(now()).req))).toThrow(expect.objectContaining({ code: 'ORG_SERVICE_UNAVAILABLE', statusCode: 503 }));
  });
});

describe('OrgMicrosoftInternalTokenController', () => {
  it('the body must hash to the signed body_sha256 (another tenant in the body is refused 401)', async () => {
    const h = withConnection();
    const controller = new OrgMicrosoftInternalTokenController(h.service);
    const r = signedRequest(Math.floor(Date.now() / 1000));
    expect((await controller.token(r.body, r.digest, 'r')).access_token).toMatch(/^app-token-/);
    await expect(controller.token({ ...r.body, tenant_id: '01900000-0000-7000-8000-0000000000bb' }, r.digest, 'r')).rejects.toMatchObject({ code: 'AUTH_REQUIRED', statusCode: 401 });
    await expect(controller.token(r.body, undefined, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('only { tenant_id: uuid, product: "sign" } is accepted', async () => {
    const controller = new OrgMicrosoftInternalTokenController(withConnection().service);
    for (const body of [{ tenant_id: TENANT, product: 'ats' }, { tenant_id: 'nope', product: 'sign' }, { tenant_id: TENANT, product: 'sign', extra: 1 }]) {
      await expect(controller.token(body, orgS2sBodyDigest(body), 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', context: { details: { reason: 'invalid_body' } } });
    }
  });
});
