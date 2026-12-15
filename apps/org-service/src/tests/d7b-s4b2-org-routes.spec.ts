import type { ExecutionContext } from '@nestjs/common';
import { IdentityProviderPolicyService } from '@aramo/identity';
import {
  ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH,
  ORG_USERS_VERIFIED_BY_EMAIL_PATH,
  buildOrgSignInPost,
  buildOrgVerifiedByEmailRequest,
  orgS2sBodyDigest,
  orgS2sRouteCallers,
  signOrgServiceRequest,
} from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';
import { OrgSignInLinkAttachPolicyController } from '../app/sign-in/org-sign-in.controller.js';
import { OrgVerifiedEmailController } from '../app/sign-in/org-verified-email.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED S4b part 2 — org-service's two new routes:
//   POST /internal/org/sign-in/link-attach-policy   caller auth (the org facts proven account linking is decided on)
//   POST /internal/org/users/verified-by-email      caller sign (PO ruling 2026-12-15: the verified-email lookup)
// Both aramo-org-s2s-v2 with the body bound by body_sha256 and exact keys.

const SAVED = { ...process.env };
const SECRET = 'org-s2s-s4b2-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000e1';
const USER = '01900000-0000-7000-8000-0000000000e2';
const BASE = 'http://org-service:3005';

beforeEach(() => {
  for (const k of ['ORG_S2S_KEY_ATS', 'ORG_S2S_KEY_AUTH', 'ORG_S2S_KEY_DOCUMENTS', 'ORG_S2S_KEY_PLATFORM', 'ORG_S2S_KEY_SIGN']) process.env[k] = SECRET;
});
afterEach(() => {
  process.env = { ...SAVED };
});

function ctx(req: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}
function asRequest(r: { url: string; method: string; headers: Record<string, string> }): Record<string, unknown> {
  const u = new URL(r.url);
  return { method: r.method, originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers: r.headers, requestId: 'r' };
}
const now = (): number => Math.floor(Date.now() / 1000);

describe('callers: link-attach-policy is auth only, verified-by-email is sign only', () => {
  const guard = new OrgS2sRequestGuard();

  it('the route lists', () => {
    expect(orgS2sRouteCallers(ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH)).toEqual(['auth']);
    expect(orgS2sRouteCallers(ORG_USERS_VERIFIED_BY_EMAIL_PATH)).toEqual(['sign']);
  });

  it('the listed caller passes; every other caller is 403 before the signature', () => {
    const attach = { user_id: USER, idp: 'google', request_id: 'r1' };
    expect(guard.canActivate(ctx(asRequest(buildOrgSignInPost({ baseUrl: BASE, path: ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH, body: attach, secret: SECRET, nowSec: now() }))))).toBe(true);
    const lookup = { email: 'pat@example.test', request_id: 'r1' };
    expect(guard.canActivate(ctx(asRequest(buildOrgVerifiedByEmailRequest({ baseUrl: BASE, body: lookup, secret: SECRET, nowSec: now() }))))).toBe(true);
    for (const [path, allowed] of [[ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH, 'auth'], [ORG_USERS_VERIFIED_BY_EMAIL_PATH, 'sign']] as const) {
      for (const caller of ['ats', 'auth', 'documents', 'platform', 'sign'] as const) {
        if (caller === allowed) continue;
        const url = `${BASE}${path}?body_sha256=${orgS2sBodyDigest({})}`;
        const headers = signOrgServiceRequest({ method: 'POST', url, caller, secret: SECRET, nowSec: now() });
        expect(() => guard.canActivate(ctx(asRequest({ url, method: 'POST', headers })))).toThrow(expect.objectContaining({ statusCode: 403 }));
      }
    }
  });
});

describe('link-attach-policy', () => {
  const body = { user_id: USER, idp: 'google', request_id: 'r1' };

  it('answers the org facts for the user; an unknown key, a bad id or a tampered body never reaches the service', async () => {
    const signIn = { linkAttachPolicy: vi.fn(async () => ({ user_id: USER, active: true, account_email: 'pat@example.test', idp_permitted: true })) };
    const c = new OrgSignInLinkAttachPolicyController(signIn as never);
    await expect(c.facts(body, orgS2sBodyDigest(body), 'r')).resolves.toEqual({ user_id: USER, active: true, account_email: 'pat@example.test', idp_permitted: true });
    expect(signIn.linkAttachPolicy).toHaveBeenCalledWith(body);
    signIn.linkAttachPolicy.mockClear();
    for (const bad of [{ ...body, extra: 1 }, { ...body, user_id: 'nope' }, { ...body, idp: '' }]) {
      await expect(c.facts(bad, orgS2sBodyDigest(bad), 'r')).rejects.toMatchObject({ statusCode: 400 });
    }
    await expect(c.facts(body, orgS2sBodyDigest({ ...body, idp: 'apple' }), 'r')).rejects.toMatchObject({ statusCode: 401 });
    await expect(c.facts(body, undefined, 'r')).rejects.toMatchObject({ statusCode: 400 });
    expect(signIn.linkAttachPolicy).not.toHaveBeenCalled();
  });
});

describe('IdentityProviderPolicyService.linkAttachFacts — the organization half of proven account linking (read-only)', () => {
  function policy(over: { user?: unknown; kind?: string; pin?: string | null; enforced?: boolean } = {}) {
    const prisma = {
      user: { findUnique: vi.fn(async () => (over.user === undefined ? { email: 'pat@example.test', is_active: true, deactivated_at: null, tenant_id: TENANT } : over.user)) },
      tenant: { findUnique: vi.fn(async () => ({ kind: over.kind ?? 'BUSINESS', identity_provider: over.pin ?? null })) },
      tenantIdentityProviderPolicy: { findUnique: vi.fn(async () => (over.enforced === true ? { tenant_id: TENANT } : null)) },
    };
    return new IdentityProviderPolicyService(prisma as never);
  }

  it('an active user of a business tenant may attach any federated provider; the account email comes back', async () => {
    expect(await policy().linkAttachFacts(USER, 'google')).toEqual({ active: true, account_email: 'pat@example.test', idp_permitted: true });
  });

  it('an enforced pin refuses another provider (a pin without the policy row does not); unknown / ambiguous providers are not permitted', async () => {
    expect((await policy({ pin: 'microsoft', enforced: true }).linkAttachFacts(USER, 'google')).idp_permitted).toBe(false);
    expect((await policy({ pin: 'microsoft', enforced: true }).linkAttachFacts(USER, 'microsoft')).idp_permitted).toBe(true);
    expect((await policy({ pin: 'microsoft', enforced: false }).linkAttachFacts(USER, 'google')).idp_permitted).toBe(true);
    expect((await policy().linkAttachFacts(USER, 'ambiguous')).idp_permitted).toBe(false);
    expect((await policy().linkAttachFacts(USER, 'facebook')).idp_permitted).toBe(false);
  });

  it('an inactive or deactivated user is not active; an unknown user has no email and nothing permitted', async () => {
    expect((await policy({ user: { email: 'a@b.test', is_active: false, deactivated_at: null, tenant_id: TENANT } }).linkAttachFacts(USER, 'google')).active).toBe(false);
    expect((await policy({ user: { email: 'a@b.test', is_active: true, deactivated_at: new Date(), tenant_id: TENANT } }).linkAttachFacts(USER, 'google')).active).toBe(false);
    expect(await policy({ user: null }).linkAttachFacts(USER, 'google')).toEqual({ active: false, account_email: null, idp_permitted: false });
  });
});

describe('users/verified-by-email', () => {
  const body = { email: 'pat@example.test', request_id: 'r1' };

  it('answers { match } only; a bad body is 400, a tampered one 401, a missing digest 400 — the service never reached', async () => {
    const verified = { verifiedUserByEmail: vi.fn(async () => ({ match: { user_id: USER, tenant_id: TENANT } })) };
    const c = new OrgVerifiedEmailController(verified as never);
    await expect(c.lookup(body, orgS2sBodyDigest(body), 'r')).resolves.toEqual({ match: { user_id: USER, tenant_id: TENANT } });
    expect(verified.verifiedUserByEmail).toHaveBeenCalledWith('pat@example.test', 'r1');
    verified.verifiedUserByEmail.mockClear();
    for (const bad of [{ ...body, tenant_id: TENANT }, { email: '  ', request_id: 'r1' }, { email: 'pat@example.test' }]) {
      await expect(c.lookup(bad, orgS2sBodyDigest(bad), 'r')).rejects.toMatchObject({ statusCode: 400 });
    }
    await expect(c.lookup(body, orgS2sBodyDigest({ ...body, email: 'eve@example.test' }), 'r')).rejects.toMatchObject({ statusCode: 401 });
    await expect(c.lookup(body, undefined, 'r')).rejects.toMatchObject({ statusCode: 400 });
    expect(verified.verifiedUserByEmail).not.toHaveBeenCalled();
  });
});
