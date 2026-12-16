import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ExecutionContext } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  exportSPKI,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type KeyObject,
} from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { JwtAuthGuard, assertTierTripwire, isPlatformRoutePath } from '../lib/jwt-auth.guard.js';
import { PLATFORM_TENANT_SENTINEL_ID } from '../lib/auth-context.types.js';
import type {
  EffectiveAuthorizationResolution,
  EffectiveAuthorizationResolver,
} from '../lib/effective-authorization-resolver.port.js';

type SignKey = CryptoKey | KeyObject;

// HF-AUTH-1 — a stub resolver so the guard's server-side scope hydration + the
// stale/unresolvable branches can be asserted without a DB/cache. `next` is what
// the guard receives from the app-layer resolver port on the next resolve().
class StubResolver implements EffectiveAuthorizationResolver {
  next: EffectiveAuthorizationResolution = { status: 'ok', scopes: ['consent:write'] };
  async resolve(): Promise<EffectiveAuthorizationResolution> {
    return this.next;
  }
}

const ISSUER = 'Aramo Core Auth';
const AUDIENCE = 'aramo-test';
const ALG = 'RS256';

interface MutableRequest {
  headers: Record<string, string>;
  cookies: Record<string, string>;
  path?: string;
  requestId?: string;
  authContext?: unknown;
  header(name: string): string | undefined;
}

function makeRequest(
  headers: Record<string, string>,
  cookies: Record<string, string> = {},
  path = '/v1/consents',
): MutableRequest {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    headers: lower,
    cookies,
    path,
    requestId: 'test-req',
    header(name: string): string | undefined {
      return lower[name.toLowerCase()];
    },
  };
}

function makeContext(request: MutableRequest): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({}),
    }),
  } as unknown as ExecutionContext;
}

interface KeyPair {
  publicPem: string;
  privateKey: SignKey;
}

let keyPair: KeyPair;

beforeAll(async () => {
  const kp = await generateKeyPair(ALG);
  keyPair = {
    publicPem: await exportSPKI(kp.publicKey as never),
    privateKey: kp.privateKey as SignKey,
  };
});

async function makeToken(
  overrides: Record<string, unknown> = {},
  options: { issuer?: string; audience?: string; expiresIn?: string } = {},
): Promise<string> {
  const claims = {
    sub: 'user-1',
    consumer_type: 'recruiter',
    actor_kind: 'user',
    tenant_id: '00000000-0000-0000-0000-000000000001',
    // HF-AUTH-1 — compact token: authorization REVISION, no scopes claim.
    authz_version: 1,
    ...overrides,
  };
  return new SignJWT(claims)
    .setProtectedHeader({ alg: ALG })
    .setIssuedAt()
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience(options.audience ?? AUDIENCE)
    .setExpirationTime(options.expiresIn ?? '1h')
    .sign(keyPair.privateKey);
}

describe('JwtAuthGuard', () => {
  let guard: JwtAuthGuard;
  let resolver: StubResolver;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    resolver = new StubResolver();
    guard = new JwtAuthGuard(resolver);
    process.env['AUTH_PUBLIC_KEY'] = keyPair.publicPem;
    process.env['AUTH_AUDIENCE'] = AUDIENCE;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('throws AUTH_REQUIRED when Authorization header is missing', async () => {
    const request = makeRequest({});
    await expect(guard.canActivate(makeContext(request))).rejects.toBeInstanceOf(
      AramoError,
    );
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      statusCode: 401,
    });
  });

  it('throws AUTH_REQUIRED when Authorization header is not Bearer', async () => {
    const request = makeRequest({ Authorization: 'Basic abc' });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });
  });

  it('throws INVALID_TOKEN for malformed token', async () => {
    const request = makeRequest({ Authorization: 'Bearer not-a-jwt' });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      statusCode: 401,
    });
  });

  it('throws INVALID_TOKEN when issuer is wrong', async () => {
    const token = await makeToken({}, { issuer: 'Some Other Issuer' });
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
  });

  it('throws INVALID_TOKEN when audience is wrong', async () => {
    const token = await makeToken({}, { audience: 'wrong-aud' });
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
  });

  it('throws INVALID_TOKEN when token is expired', async () => {
    const token = await makeToken({}, { expiresIn: '-1m' });
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
  });

  it('throws INVALID_TOKEN when tenant_id claim is missing', async () => {
    const token = await makeToken({ tenant_id: undefined });
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
  });

  it('throws INVALID_TOKEN when authz_version claim is missing', async () => {
    const token = await makeToken({ authz_version: undefined });
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
  });

  // HF-AUTH-1 — the token carries NO scopes claim; even if one is (maliciously)
  // present it is IGNORED — scopes come only from the server-side resolver.
  it('ignores any scopes claim on the token and hydrates from the resolver', async () => {
    resolver.next = { status: 'ok', scopes: ['pipeline:read'] };
    const token = await makeToken({ scopes: ['requisition:delete', 'billing:admin'] });
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    const result = await guard.canActivate(makeContext(request));
    expect(result).toBe(true);
    expect(request.authContext).toMatchObject({ scopes: ['pipeline:read'] });
  });

  // COMMERCE-OWNER-1 R-4 — the resolver's plan capabilities become AuthContext.resolved_capabilities; a token
  // claim of the same name is never trusted.
  it('carries resolved plan capabilities from the resolver only (never from the token)', async () => {
    resolver.next = { status: 'ok', scopes: ['pipeline:read'], capabilities: ['core', 'sign'] };
    const request = makeRequest({ Authorization: `Bearer ${await makeToken({ resolved_capabilities: ['ats'] })}` });
    await guard.canActivate(makeContext(request));
    expect(request.authContext).toMatchObject({ resolved_capabilities: ['core', 'sign'] });
    resolver.next = { status: 'ok', scopes: ['pipeline:read'] };
    const plain = makeRequest({ Authorization: `Bearer ${await makeToken({ resolved_capabilities: ['ats'] })}` });
    await guard.canActivate(makeContext(plain));
    expect(plain.authContext).not.toHaveProperty('resolved_capabilities');
  });

  // HF-AUTH-1 — immediate revocation: a bumped authz_version resolves `stale` → 401.
  it('throws INVALID_TOKEN (authz_version_stale) when the resolver reports stale', async () => {
    resolver.next = { status: 'stale' };
    const token = await makeToken();
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      statusCode: 401,
    });
  });

  // D-ORG Gate-6 V2 — the authorization version is per (tenant, principal), not
  // per consumer: a bump invalidates the recruiter AND the org token of the same
  // identity (no consumer keeps a silently stale session).
  it('D-ORG-4: a stale authz_version invalidates every consumer token of the identity (recruiter and org alike)', async () => {
    resolver.next = { status: 'stale' };
    for (const consumer_type of ['recruiter', 'org'] as const) {
      const token = await makeToken({ consumer_type });
      const request = makeRequest({ Authorization: `Bearer ${token}` });
      await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({ code: 'INVALID_TOKEN', statusCode: 401 });
    }
  });

  // HF-AUTH-1 — fail closed: an unprovable authorization resolves `unresolvable` →
  // deny (401), never trusting the token's own claims.
  it('throws INVALID_TOKEN (fail closed) when the resolver reports unresolvable', async () => {
    resolver.next = { status: 'unresolvable' };
    const token = await makeToken();
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      statusCode: 401,
    });
  });

  // HF-AUTH-1 — fail closed when NO resolver is bound (the @Optional injection is
  // absent in a graph): a valid token is DENIED, never allowed. This is what makes
  // the guard safe to provide in every AuthModule-importing sub-graph.
  it('throws INVALID_TOKEN (fail closed) when no resolver is bound at all', async () => {
    const unboundGuard = new JwtAuthGuard(); // @Optional resolver → undefined
    const token = await makeToken();
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(unboundGuard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      statusCode: 401,
    });
  });

  it('throws INVALID_TOKEN when consumer_type is not in the closed set', async () => {
    const token = await makeToken({ consumer_type: 'admin' });
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
  });

  it('throws INVALID_TOKEN when env is not configured', async () => {
    delete process.env['AUTH_PUBLIC_KEY'];
    const token = await makeToken();
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    });
  });

  it('populates request.authContext on a valid token', async () => {
    const token = await makeToken();
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    const result = await guard.canActivate(makeContext(request));
    expect(result).toBe(true);
    expect(request.authContext).toMatchObject({
      sub: 'user-1',
      consumer_type: 'recruiter',
      actor_kind: 'user',
      tenant_id: '00000000-0000-0000-0000-000000000001',
      scopes: ['consent:write'],
    });
  });

  // PR-8.0b §9 case 1: cookie-only success — no Authorization header, valid
  // cookie token populates authContext.
  it('accepts a valid token from the aramo_access_token cookie when no Authorization header is present', async () => {
    const token = await makeToken({ sub: 'cookie-sub' });
    const request = makeRequest({}, { aramo_access_token: token });
    const result = await guard.canActivate(makeContext(request));
    expect(result).toBe(true);
    expect(request.authContext).toMatchObject({
      sub: 'cookie-sub',
      consumer_type: 'recruiter',
      actor_kind: 'user',
    });
  });

  // PR-8.0b §9 case 2: bearer precedence — when both bearer and cookie are
  // present, the bearer token wins.
  it('prefers the Bearer header over the cookie when both are present', async () => {
    const bearerToken = await makeToken({ sub: 'bearer-sub' });
    const cookieToken = await makeToken({ sub: 'cookie-sub' });
    const request = makeRequest(
      { Authorization: `Bearer ${bearerToken}` },
      { aramo_access_token: cookieToken },
    );
    const result = await guard.canActivate(makeContext(request));
    expect(result).toBe(true);
    expect(request.authContext).toMatchObject({ sub: 'bearer-sub' });
  });

  // PR-8.0b §9 case 3: bearer + empty cookie — bearer succeeds; empty cookie
  // does not poison the request.
  it('accepts a Bearer token when the cookie is present but empty', async () => {
    const token = await makeToken({ sub: 'bearer-sub' });
    const request = makeRequest(
      { Authorization: `Bearer ${token}` },
      { aramo_access_token: '' },
    );
    const result = await guard.canActivate(makeContext(request));
    expect(result).toBe(true);
    expect(request.authContext).toMatchObject({ sub: 'bearer-sub' });
  });

  // PR-8.0b §9 case 4: empty cookie failure — no header, empty cookie is
  // treated as absent → AUTH_REQUIRED.
  it('throws AUTH_REQUIRED when no header is present and the cookie is empty', async () => {
    const request = makeRequest({}, { aramo_access_token: '' });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      statusCode: 401,
    });
  });

  // PR-8.0b §9 case 5: malformed Authorization header — AUTH_REQUIRED with NO
  // cookie fallback even when a valid cookie is present.
  it('throws AUTH_REQUIRED for a malformed Authorization header and does not fall back to a valid cookie', async () => {
    const cookieToken = await makeToken({ sub: 'cookie-sub' });
    const request = makeRequest(
      { Authorization: 'Basic abc' },
      { aramo_access_token: cookieToken },
    );
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      statusCode: 401,
    });
    expect(request.authContext).toBeUndefined();
  });

  // PR-8.0b §9 case 6: invalid cookie token — no header, garbage cookie value
  // fails verification with INVALID_TOKEN.
  it('throws INVALID_TOKEN when the cookie value is not a valid JWT', async () => {
    const request = makeRequest({}, { aramo_access_token: 'not-a-jwt' });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      statusCode: 401,
    });
  });

  // PR-8.0b §9 case 7: missing actor_kind claim → INVALID_TOKEN.
  it('throws INVALID_TOKEN when the actor_kind claim is missing', async () => {
    const token = await makeToken({ actor_kind: undefined });
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      statusCode: 401,
    });
  });

  // PR-8.0b §9 case 8: actor_kind not in the closed set → INVALID_TOKEN.
  it('throws INVALID_TOKEN when actor_kind is outside the closed set', async () => {
    const token = await makeToken({ actor_kind: 'robot' });
    const request = makeRequest({ Authorization: `Bearer ${token}` });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      statusCode: 401,
    });
  });

  // PR-8.0b §9 case 9 (Path-B filesystem-read drift detection, HC.16):
  // the cookie name `aramo_access_token` is duplicated between the guard
  // (this library) and the auth-service controller. This test reads the
  // controller source via filesystem and asserts byte-equality of the
  // literal. Failure means the two literals have drifted; HALT and surface
  // — do NOT modify either literal to "fix" this test.
  it('D-ORG-4: libs/auth and the auth callback controller share ONE cookie-naming authority (session-cookie-names.ts) — no hand-copied literal on either side', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const authController = resolve(here, '../../../../libs/auth-core/src/lib/auth.controller.ts');
    const guard = resolve(here, '../lib/jwt-auth.guard.ts');
    const controllerSource = await readFile(authController, 'utf8');
    const guardSource = await readFile(guard, 'utf8');
    expect(controllerSource).toContain('accessCookieName(');
    expect(controllerSource).toContain('LEGACY_ACCESS_COOKIE');
    expect(controllerSource).not.toContain("'aramo_access_token'");
    expect(guardSource).toContain("from './session-cookie-names.js'");
    expect(guardSource).not.toContain("'aramo_access_token'");
  });
});

// IC-2 PR-5 — the GENERIC both-direction tier tripwire (AUTHZ-2 DDR §13.1;
// IC-0 §F.2 rule 2). Replaces reliance on per-route hand-placed assertions.
describe('JwtAuthGuard — generic tier tripwire (PR-5)', () => {
  let guard: JwtAuthGuard;
  let resolver: StubResolver;
  const originalEnv = { ...process.env };
  beforeEach(() => {
    resolver = new StubResolver();
    guard = new JwtAuthGuard(resolver);
    process.env['AUTH_PUBLIC_KEY'] = keyPair.publicPem;
    process.env['AUTH_AUDIENCE'] = AUDIENCE;
  });
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('a platform token on a tenant-facing route → 403 INSUFFICIENT_PERMISSIONS (platform_token_on_tenant_route)', async () => {
    const token = await makeToken({ consumer_type: 'platform', tenant_id: PLATFORM_TENANT_SENTINEL_ID });
    const request = makeRequest({ Authorization: `Bearer ${token}` }, {}, '/v1/tenant/users');
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INSUFFICIENT_PERMISSIONS',
      statusCode: 403,
      context: { details: { reason: 'platform_token_on_tenant_route' } },
    });
    expect(request.authContext).toBeUndefined();
  });

  it('a platform token on a platform route → allowed', async () => {
    const token = await makeToken({ consumer_type: 'platform', tenant_id: PLATFORM_TENANT_SENTINEL_ID });
    const request = makeRequest({ Authorization: `Bearer ${token}` }, {}, '/platform/tenants');
    expect(await guard.canActivate(makeContext(request))).toBe(true);
  });

  it('a tenant (recruiter) token on a platform route → 403 INSUFFICIENT_PERMISSIONS (tenant_token_on_platform_route)', async () => {
    const token = await makeToken();
    const request = makeRequest({ Authorization: `Bearer ${token}` }, {}, '/platform/tenants');
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INSUFFICIENT_PERMISSIONS',
      statusCode: 403,
      context: { details: { reason: 'tenant_token_on_platform_route' } },
    });
  });

  it('a non-platform, non-portal token carrying the platform SENTINEL tenant → 403 (sentinel_tenant_requires_platform_consumer)', async () => {
    const token = await makeToken({ consumer_type: 'recruiter', tenant_id: PLATFORM_TENANT_SENTINEL_ID });
    const request = makeRequest({ Authorization: `Bearer ${token}` }, {}, '/v1/consents');
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INSUFFICIENT_PERMISSIONS',
      statusCode: 403,
      context: { details: { reason: 'sentinel_tenant_requires_platform_consumer' } },
    });
  });

  it('a portal token carrying the sentinel tenant on a portal route → allowed (portal sessions carry the sentinel by design)', async () => {
    resolver.next = { status: 'ok', scopes: ['portal:profile:read'] };
    const token = await makeToken({ consumer_type: 'portal', tenant_id: PLATFORM_TENANT_SENTINEL_ID });
    const request = makeRequest({ Authorization: `Bearer ${token}` }, {}, '/v1/portal/profile');
    expect(await guard.canActivate(makeContext(request))).toBe(true);
  });

  it('isPlatformRoutePath: exact prefix only', () => {
    expect(isPlatformRoutePath('/platform')).toBe(true);
    expect(isPlatformRoutePath('/platform/tenants')).toBe(true);
    expect(isPlatformRoutePath('/platforms')).toBe(false);
    expect(isPlatformRoutePath('/v1/platform')).toBe(false);
    expect(isPlatformRoutePath('')).toBe(false);
  });

  it('assertTierTripwire is pure: the matrix', () => {
    const ok = (c: string, t: string, p: string) => assertTierTripwire({ consumer_type: c as never, tenant_id: t }, p, 'r');
    expect(() => ok('recruiter', 't-1', '/v1/x')).not.toThrow();
    expect(() => ok('sign', 't-1', '/v1/sign/sender')).not.toThrow();
    expect(() => ok('platform', PLATFORM_TENANT_SENTINEL_ID, '/platform/x')).not.toThrow();
    expect(() => ok('portal', PLATFORM_TENANT_SENTINEL_ID, '/v1/portal/x')).not.toThrow();
    expect(() => ok('platform', PLATFORM_TENANT_SENTINEL_ID, '/v1/x')).toThrow();
    expect(() => ok('recruiter', 't-1', '/platform/x')).toThrow();
    expect(() => ok('sign', PLATFORM_TENANT_SENTINEL_ID, '/v1/x')).toThrow();
    expect(() => ok('ingestion', PLATFORM_TENANT_SENTINEL_ID, '/v1/x')).toThrow();
  });
});

// D-ORG (§3.I) — the `org` consumer is a TENANT-tier credential: admitted on
// tenant routes, refused on /platform/* by the tier tripwire, and never allowed to
// carry the platform sentinel tenant.
describe('JwtAuthGuard — org consumer is tenant-tier (D-ORG)', () => {
  let guard: JwtAuthGuard;
  let resolver: StubResolver;
  const originalEnv = { ...process.env };
  beforeEach(() => {
    resolver = new StubResolver();
    guard = new JwtAuthGuard(resolver);
    process.env['AUTH_PUBLIC_KEY'] = keyPair.publicPem;
    process.env['AUTH_AUDIENCE'] = AUDIENCE;
  });
  afterEach(() => {
    process.env = { ...originalEnv };
  });
  it('an org token on a tenant route → allowed; consumer_type is carried into the AuthContext', async () => {
    const token = await makeToken({ consumer_type: 'org' });
    const request = makeRequest({ Authorization: `Bearer ${token}` }, {}, '/v1/tenant/users');
    expect(await guard.canActivate(makeContext(request))).toBe(true);
    expect(request.authContext?.consumer_type).toBe('org');
  });
  it('an org token on a platform route → 403 (tenant_token_on_platform_route)', async () => {
    const token = await makeToken({ consumer_type: 'org' });
    const request = makeRequest({ Authorization: `Bearer ${token}` }, {}, '/platform/tenants');
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INSUFFICIENT_PERMISSIONS',
      statusCode: 403,
      context: { details: { reason: 'tenant_token_on_platform_route' } },
    });
  });
  it('an org token carrying the platform sentinel tenant → 403 (sentinel_tenant_requires_platform_consumer)', async () => {
    const token = await makeToken({ consumer_type: 'org', tenant_id: PLATFORM_TENANT_SENTINEL_ID });
    const request = makeRequest({ Authorization: `Bearer ${token}` }, {}, '/v1/consents');
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INSUFFICIENT_PERMISSIONS',
      statusCode: 403,
      context: { details: { reason: 'sentinel_tenant_requires_platform_consumer' } },
    });
  });
});

// D-ORG-4 (§3.G) — consumer-isolated cookies at the API guard: the front end names
// its consumer; the guard reads THAT consumer's cookie, verifies the token's own
// consumer_type against the declaration, falls back to the legacy cookie during the
// transition, and refuses an ambiguous header-less jar.
describe('JwtAuthGuard — consumer-isolated session cookies (D-ORG-4)', () => {
  let guard: JwtAuthGuard;
  let resolver: StubResolver;
  const originalEnv = { ...process.env };
  beforeEach(() => {
    resolver = new StubResolver();
    guard = new JwtAuthGuard(resolver);
    process.env['AUTH_PUBLIC_KEY'] = keyPair.publicPem;
    process.env['AUTH_AUDIENCE'] = AUDIENCE;
  });
  afterEach(() => {
    process.env = { ...originalEnv };
  });
  it('X-Aramo-Consumer selects that consumer\'s cookie even when another consumer\'s cookie is present', async () => {
    const recruiter = await makeToken({ consumer_type: 'recruiter' });
    const org = await makeToken({ consumer_type: 'org' });
    const request = makeRequest({ 'X-Aramo-Consumer': 'org' }, { aramo_access_token_recruiter: recruiter, aramo_access_token_org: org });
    expect(await guard.canActivate(makeContext(request))).toBe(true);
    expect(request.authContext?.consumer_type).toBe('org');
  });
  it('a declared consumer whose cookie carries ANOTHER consumer\'s token → 401 consumer_header_mismatch (no session stands in for another)', async () => {
    const recruiter = await makeToken({ consumer_type: 'recruiter' });
    const request = makeRequest({ 'X-Aramo-Consumer': 'org' }, { aramo_access_token_org: recruiter });
    await expect(guard.canActivate(makeContext(request))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      statusCode: 401,
      context: { details: { reason: 'consumer_header_mismatch', declared: 'org', actual: 'recruiter' } },
    });
  });
  it('transition: a declared consumer with only the LEGACY cookie present is read (and must still match the token\'s consumer)', async () => {
    const recruiter = await makeToken({ consumer_type: 'recruiter' });
    const ok = makeRequest({ 'X-Aramo-Consumer': 'recruiter' }, { aramo_access_token: recruiter });
    expect(await guard.canActivate(makeContext(ok))).toBe(true);
    const bad = makeRequest({ 'X-Aramo-Consumer': 'sign' }, { aramo_access_token: recruiter });
    await expect(guard.canActivate(makeContext(bad))).rejects.toMatchObject({ code: 'INVALID_TOKEN', context: { details: { reason: 'consumer_header_mismatch' } } });
  });
  it('no header: a single consumer cookie is unambiguous and used; two consumer cookies → 401 ambiguous_consumer_cookie (fail closed)', async () => {
    const org = await makeToken({ consumer_type: 'org' });
    const one = makeRequest({}, { aramo_access_token_org: org });
    expect(await guard.canActivate(makeContext(one))).toBe(true);
    expect(one.authContext?.consumer_type).toBe('org');
    const recruiter = await makeToken({ consumer_type: 'recruiter' });
    const two = makeRequest({}, { aramo_access_token_org: org, aramo_access_token_recruiter: recruiter });
    await expect(guard.canActivate(makeContext(two))).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      statusCode: 401,
      context: { details: { reason: 'ambiguous_consumer_cookie' } },
    });
  });
  it('an unknown consumer header → 401 invalid_consumer_header; a Bearer header always wins over cookies', async () => {
    const org = await makeToken({ consumer_type: 'org' });
    await expect(guard.canActivate(makeContext(makeRequest({ 'X-Aramo-Consumer': 'bogus' }, { aramo_access_token_org: org })))).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      context: { details: { reason: 'invalid_consumer_header' } },
    });
    const bearer = makeRequest({ Authorization: `Bearer ${org}`, 'X-Aramo-Consumer': 'org' }, { aramo_access_token_recruiter: await makeToken({ consumer_type: 'recruiter' }) });
    expect(await guard.canActivate(makeContext(bearer))).toBe(true);
    expect(bearer.authContext?.consumer_type).toBe('org');
  });
});

// AUTH-SIGNIN-1 Amendment M-A1 §3.7 — the native-client security context. A
// native token is a `sign` token carrying `client: 'native'` + `dsid`; the guard
// surfaces both on AuthContext and applies no browser host assertion (it never
// reads a Host). A browser token's AuthContext shape is unchanged.
describe('JwtAuthGuard — native client context (M-A1)', () => {
  let guard: JwtAuthGuard;
  const originalEnv = { ...process.env };
  const DSID = '0190d5a4-7e01-7e2a-a4d3-3d4f1c2b1a99';
  beforeEach(() => {
    guard = new JwtAuthGuard(new StubResolver());
    process.env['AUTH_PUBLIC_KEY'] = keyPair.publicPem;
    process.env['AUTH_AUDIENCE'] = AUDIENCE;
  });
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('a native sign Bearer token exposes client + dsid on AuthContext, with no Host header on the request', async () => {
    const token = await makeToken({ consumer_type: 'sign', client: 'native', dsid: DSID });
    const req = makeRequest({ Authorization: `Bearer ${token}`, 'X-Aramo-Consumer': 'sign' });
    expect(req.header('host')).toBeUndefined();
    expect(await guard.canActivate(makeContext(req))).toBe(true);
    expect(req.authContext).toMatchObject({ consumer_type: 'sign', client: 'native', dsid: DSID });
  });

  it('a browser token carries neither client nor dsid (shape unchanged)', async () => {
    const req = makeRequest({ Authorization: `Bearer ${await makeToken({ consumer_type: 'sign' })}` });
    expect(await guard.canActivate(makeContext(req))).toBe(true);
    const ctx = req.authContext as Record<string, unknown>;
    expect('client' in ctx).toBe(false);
    expect('dsid' in ctx).toBe(false);
  });

  it('refuses an unknown client kind, a native token without dsid, and a native token for another consumer (401 native_context_invalid)', async () => {
    for (const claims of [
      { consumer_type: 'sign', client: 'desktop', dsid: DSID },
      { consumer_type: 'sign', client: 'native' },
      { consumer_type: 'sign', dsid: DSID },
      { consumer_type: 'recruiter', client: 'native', dsid: DSID },
    ]) {
      const req = makeRequest({ Authorization: `Bearer ${await makeToken(claims)}` });
      await expect(guard.canActivate(makeContext(req))).rejects.toMatchObject({
        code: 'INVALID_TOKEN',
        statusCode: 401,
        context: { details: { reason: 'native_context_invalid' } },
      });
    }
  });

  it('a native token still gets the consumer check: declared X-Aramo-Consumer must match', async () => {
    const token = await makeToken({ consumer_type: 'sign', client: 'native', dsid: DSID });
    const req = makeRequest({ Authorization: `Bearer ${token}`, 'X-Aramo-Consumer': 'recruiter' });
    await expect(guard.canActivate(makeContext(req))).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      context: { details: { reason: 'consumer_header_mismatch' } },
    });
  });
});
