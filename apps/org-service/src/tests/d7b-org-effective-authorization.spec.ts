import type { ExecutionContext } from '@nestjs/common';
import { ACTOR_KINDS, CONSUMER_TYPES } from '@aramo/auth';
import {
  ORG_AUTHORIZATION_ACTOR_KINDS,
  ORG_AUTHORIZATION_CONSUMER_TYPES,
  ORG_EFFECTIVE_AUTHORIZATION_PATH,
  ORG_S2S_CALLER_HEADER,
  buildOrgEffectiveAuthorizationRequest,
  orgS2sBodyDigest,
  orgS2sRouteCallers,
  type OrgEffectiveAuthorizationRequestV1,
  type OrgS2sProductCaller,
} from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgEffectiveAuthorizationController } from '../app/authorization/org-effective-authorization.controller.js';
import { OrgEffectiveAuthorizationService } from '../app/authorization/org-effective-authorization.service.js';
import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — org-service's authorization
// endpoint: the in-process resolver's answer (ok / stale / unresolvable) returned unchanged, the body
// bound by the signed body_sha256, a request that is not the V1 shape refused 400, "resolve at the
// current revision" (token_authz_version null, D7B-S1-DV-1) for caller `sign` only, and the route signed
// aramo-org-s2s-v2 for exactly ats / auth / documents / platform / sign.

const SAVED = { ...process.env };
const SECRET = 'org-s2s-authorization-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000d1';
const PRINCIPAL = '01900000-0000-7000-8000-0000000000d2';
const SITE = '01900000-0000-7000-8000-0000000000d3';
// COMMERCE-OWNER-1 S4a — commerce-service resolves the Sign billing routes' sessions here too.
const CALLERS = ['ats', 'auth', 'documents', 'platform', 'sign', 'commerce'] as const;

beforeEach(() => {
  for (const k of ['ORG_S2S_KEY_ATS', 'ORG_S2S_KEY_AUTH', 'ORG_S2S_KEY_DOCUMENTS', 'ORG_S2S_KEY_PLATFORM', 'ORG_S2S_KEY_SIGN', 'ORG_S2S_KEY_COMMERCE']) process.env[k] = SECRET;
});
afterEach(() => {
  process.env = { ...SAVED };
});

const REQ: OrgEffectiveAuthorizationRequestV1 = {
  tenant_id: TENANT,
  principal_id: PRINCIPAL,
  consumer_type: 'recruiter',
  actor_kind: 'user',
  token_authz_version: 3,
};

function service(opts: { answer?: unknown; versionFails?: boolean; current?: number } = {}) {
  const resolver = { resolve: vi.fn(async () => opts.answer ?? { status: 'ok', scopes: ['requisition:read'] }) };
  const versions = {
    getCurrentVersion: vi.fn(async () => {
      if (opts.versionFails === true) throw new Error('identity down');
      return opts.current ?? 7;
    }),
  };
  return { svc: new OrgEffectiveAuthorizationService(resolver as never, versions as never), resolver, versions };
}

function req(caller: string): { headers: Record<string, string> } {
  return { headers: { [ORG_S2S_CALLER_HEADER]: caller } };
}

describe('the consumer / actor vocabularies match libs/auth (portal stays with the caller)', () => {
  it('ORG_AUTHORIZATION_CONSUMER_TYPES = CONSUMER_TYPES without portal; actor kinds equal', () => {
    expect([...ORG_AUTHORIZATION_CONSUMER_TYPES].sort()).toEqual(CONSUMER_TYPES.filter((c) => c !== 'portal').sort());
    expect([...ORG_AUTHORIZATION_ACTOR_KINDS].sort()).toEqual([...ACTOR_KINDS].sort());
  });
});

describe('OrgEffectiveAuthorizationService — the in-process resolver, unchanged', () => {
  it('passes the request through and returns ok with the scopes', async () => {
    const s = service();
    await expect(s.svc.resolve({ ...REQ, site_id: SITE })).resolves.toEqual({ status: 'ok', scopes: ['requisition:read'] });
    expect(s.resolver.resolve).toHaveBeenCalledWith({ tenant_id: TENANT, principal_id: PRINCIPAL, consumer_type: 'recruiter', actor_kind: 'user', site_id: SITE, token_authz_version: 3 });
    expect(s.versions.getCurrentVersion).not.toHaveBeenCalled();
  });

  it('stale and unresolvable come back as they are (no scopes key)', async () => {
    await expect(service({ answer: { status: 'stale' } }).svc.resolve(REQ)).resolves.toEqual({ status: 'stale' });
    await expect(service({ answer: { status: 'unresolvable' } }).svc.resolve(REQ)).resolves.toEqual({ status: 'unresolvable' });
  });

  it('token_authz_version null resolves at the CURRENT revision; an unreadable version store fails closed', async () => {
    const s = service({ current: 7 });
    await s.svc.resolve({ ...REQ, consumer_type: 'sign', token_authz_version: null });
    expect(s.versions.getCurrentVersion).toHaveBeenCalledWith({ tenant_id: TENANT, principal_id: PRINCIPAL });
    expect(s.resolver.resolve).toHaveBeenCalledWith(expect.objectContaining({ consumer_type: 'sign', token_authz_version: 7 }));
    const down = service({ versionFails: true });
    await expect(down.svc.resolve({ ...REQ, token_authz_version: null })).resolves.toEqual({ status: 'unresolvable' });
    expect(down.resolver.resolve).not.toHaveBeenCalled();
  });
});

describe('the authorization controller', () => {
  it('200 with the resolver answer when the body matches its signed digest', async () => {
    const ctl = new OrgEffectiveAuthorizationController(service().svc);
    await expect(ctl.resolve(REQ, orgS2sBodyDigest(REQ), req('auth') as never, 'r')).resolves.toEqual({ status: 'ok', scopes: ['requisition:read'] });
  });

  it('a missing digest ⇒ 400; a body that does not match the digest ⇒ 401 (nothing resolved)', async () => {
    const s = service();
    const ctl = new OrgEffectiveAuthorizationController(s.svc);
    await expect(ctl.resolve(REQ, undefined, req('auth') as never, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    await expect(ctl.resolve({ ...REQ, principal_id: SITE }, orgS2sBodyDigest(REQ), req('auth') as never, 'r')).rejects.toMatchObject({ code: 'AUTH_REQUIRED', statusCode: 401 });
    expect(s.resolver.resolve).not.toHaveBeenCalled();
  });

  it.each([
    ['tenant_id', { tenant_id: 'not-a-uuid' }],
    ['principal_id', { principal_id: 42 }],
    ['consumer_type', { consumer_type: 'portal' }],
    ['actor_kind', { actor_kind: 'robot' }],
    ['site_id', { site_id: 'x' }],
    ['token_authz_version', { token_authz_version: -1 }],
    ['token_authz_version', { token_authz_version: 1.5 }],
    ['scopes', { scopes: ['tenant:admin:write'] }],
  ])('refuses an invalid %s with 400 (nothing resolved)', async (field, patch) => {
    const s = service();
    const ctl = new OrgEffectiveAuthorizationController(s.svc);
    const body = { ...REQ, ...patch };
    await expect(ctl.resolve(body, orgS2sBodyDigest(body), req('auth') as never, 'r')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      context: { details: { reason: 'invalid_authorization_request', field } },
    });
    expect(s.resolver.resolve).not.toHaveBeenCalled();
  });

  it('D7B-S1-DV-1 — token_authz_version null is accepted from caller sign only', async () => {
    const body = { ...REQ, consumer_type: 'sign' as const, token_authz_version: null };
    const ok = service();
    await expect(new OrgEffectiveAuthorizationController(ok.svc).resolve(body, orgS2sBodyDigest(body), req('sign') as never, 'r')).resolves.toMatchObject({ status: 'ok' });
    for (const caller of ['ats', 'auth', 'documents', 'platform']) {
      const s = service();
      await expect(new OrgEffectiveAuthorizationController(s.svc).resolve(body, orgS2sBodyDigest(body), req(caller) as never, 'r')).rejects.toMatchObject({
        statusCode: 400,
        context: { details: { field: 'token_authz_version' } },
      });
      expect(s.resolver.resolve).not.toHaveBeenCalled();
    }
  });
});

function ctx(r: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => r }) } as unknown as ExecutionContext;
}

function asRequest(r: { url: string; method: string; headers: Record<string, string> }): Record<string, unknown> {
  const u = new URL(r.url);
  return { method: r.method, originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers: r.headers, requestId: 'r' };
}

describe('the authorization route is signed with aramo-org-s2s-v2', () => {
  const guard = new OrgS2sRequestGuard();
  const now = (): number => Math.floor(Date.now() / 1000);
  const build = (caller: OrgS2sProductCaller, secret = SECRET) =>
    asRequest(buildOrgEffectiveAuthorizationRequest({ baseUrl: 'http://org-service:3005', request: REQ, caller, secret, nowSec: now() }));

  it('the route lists exactly ats, auth, documents, platform, sign and commerce; each is accepted', () => {
    expect(orgS2sRouteCallers(ORG_EFFECTIVE_AUTHORIZATION_PATH)).toEqual([...CALLERS]);
    for (const caller of CALLERS) {
      const r = build(caller);
      expect(r['originalUrl']).toBe(`${ORG_EFFECTIVE_AUTHORIZATION_PATH}?body_sha256=${orgS2sBodyDigest(REQ)}`);
      expect(guard.canActivate(ctx(r))).toBe(true);
    }
  });

  it('the org → ATS direction may not call it (403 before the signature)', () => {
    const r = build('sign');
    const asOrg = { ...r, headers: { ...(r['headers'] as Record<string, string>), [ORG_S2S_CALLER_HEADER]: 'org' } };
    expect(() => guard.canActivate(ctx(asOrg))).toThrow(expect.objectContaining({ statusCode: 403 }));
  });

  it('a re-targeted body digest or another key ⇒ 401; no key configured ⇒ 503 (fail closed)', () => {
    const r = build('auth');
    const other = orgS2sBodyDigest({ ...REQ, principal_id: SITE });
    const swapped = { ...r, originalUrl: `${ORG_EFFECTIVE_AUTHORIZATION_PATH}?body_sha256=${other}`, url: `${ORG_EFFECTIVE_AUTHORIZATION_PATH}?body_sha256=${other}` };
    expect(() => guard.canActivate(ctx(swapped))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
    expect(() => guard.canActivate(ctx(build('platform', 'other-secret')))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
    delete process.env['ORG_S2S_KEY_PLATFORM'];
    expect(() => guard.canActivate(ctx(build('platform')))).toThrow(expect.objectContaining({ code: 'ORG_SERVICE_UNAVAILABLE', statusCode: 503 }));
  });
});
