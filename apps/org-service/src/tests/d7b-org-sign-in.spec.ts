import type { ExecutionContext } from '@nestjs/common';
import { OrgSignInService } from '@aramo/identity';
import { SYSTEM_SERVICE_ACCOUNT_ID, TENANT_ACTIVATING_OWNER_ROLE_KEYS } from '@aramo/identity-contracts';
import {
  ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH,
  ORG_SIGN_IN_HOST_PATH,
  ORG_SIGN_IN_IDP_POLICY_PATH,
  ORG_SIGN_IN_MINT_PATH,
  ORG_SIGN_IN_TENANTS_PATH,
  ORG_SIGN_IN_USER_BY_EMAIL_PATH,
  ORG_SIGN_IN_USER_BY_ID_PATH,
  ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1,
  ORG_TENANT_STATUS_TRANSITION_PATH,
  buildOrgSignInGet,
  buildOrgSignInPost,
  orgS2sBodyDigest,
  orgS2sRouteCallers,
  signOrgServiceRequest,
} from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';
import {
  OrgActivateAcceptedController,
  OrgSignInHostController,
  OrgSignInIdpPolicyController,
  OrgSignInMintController,
  OrgSignInUserByEmailController,
  OrgSignInUserByIdController,
  OrgTenantStatusTransitionController,
} from '../app/sign-in/org-sign-in.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 — org-service's sign-in contracts: every
// route signed aramo-org-s2s-v2 for caller `auth` only, parameters and command bodies checked (bodies bound
// by body_sha256), the answers EXACTLY the minter's former in-process reads (entitlement before scopes,
// site rule, custom Sign scopes for `sign`, current authz_version), the tenant checks (mint membership,
// provider decision tenant membership, owner check on the status transition) enforced HERE.

const SAVED = { ...process.env };
const SECRET = 'org-s2s-sign-in-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000d1';
const USER = '01900000-0000-7000-8000-0000000000d2';
const MEMBERSHIP = '01900000-0000-7000-8000-0000000000d3';
const SITE = '01900000-0000-7000-8000-0000000000d4';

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

function service(over: {
  membership?: unknown;
  roleKeys?: string[];
  capabilities?: string[] | 'throws';
  site?: string | null;
  tenantStatus?: string;
  activeMember?: boolean;
} = {}) {
  const identityRepo = {
    findUserById: vi.fn(async (id: string) => (id === USER ? { id: USER, email: 'owner@example.com', is_active: true } : null)),
    findMembership: vi.fn(async () => (over.membership === undefined ? { id: MEMBERSHIP, is_active: true } : over.membership)),
    findRoleKeysForMembership: vi.fn(async () => over.roleKeys ?? ['tenant_owner']),
  };
  const identity = {
    findUserByEmail: vi.fn(async (e: string) => (e === 'owner@example.com' ? { id: USER, email: e, is_active: true } : null)),
    activateAcceptedMembershipsOnSession: vi.fn(async () => ({ activated: 2 })),
  };
  const tenantRepo = { findById: vi.fn(async () => ({ id: TENANT, status: over.tenantStatus ?? 'PROVISIONED' })) };
  const tenants = {
    getTenantsByUser: vi.fn(async () => [{ id: TENANT, kind: 'BUSINESS', status: 'ACTIVE', name: 'T' }]),
    findActiveBySlug: vi.fn(async (slug: string) => (slug === 'acme' ? { id: TENANT, identity_provider: 'microsoft' } : null)),
    transitionTenantStatus: vi.fn(async () => ({ from: 'PROVISIONED', to: 'ACTIVE', changed: true })),
  };
  const roles = {
    findActiveMembershipSite: vi.fn(async () => over.site ?? null),
    getScopesByUserAndTenant: vi.fn(async () => ['sign:envelope:read']),
    getScopesByUserTenantAndSite: vi.fn(async () => ['talent:read']),
    getSignCustomRoleScopes: vi.fn(async () => ['sign:template:use']),
  };
  const versions = { getCurrentVersion: vi.fn(async () => 7) };
  const entitlements = {
    getCapabilities: vi.fn(async () => {
      if (over.capabilities === 'throws') throw new Error('entitlement store down');
      return new Set(over.capabilities ?? ['sign', 'ats']);
    }),
  };
  const idpPolicy = {
    isActiveMember: vi.fn(async () => over.activeMember ?? true),
    decide: vi.fn(async () => ({ ok: true, pinned_now: false })),
  };
  const svc = new OrgSignInService(
    identityRepo as never,
    identity as never,
    tenantRepo as never,
    tenants as never,
    roles as never,
    versions as never,
    entitlements as never,
    idpPolicy as never,
  );
  return { svc, identityRepo, identity, tenants, roles, versions, entitlements, idpPolicy };
}

const PATHS = [
  ORG_SIGN_IN_USER_BY_ID_PATH,
  ORG_SIGN_IN_USER_BY_EMAIL_PATH,
  ORG_SIGN_IN_TENANTS_PATH,
  ORG_SIGN_IN_MINT_PATH,
  ORG_SIGN_IN_HOST_PATH,
  ORG_SIGN_IN_IDP_POLICY_PATH,
  ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH,
  ORG_TENANT_STATUS_TRANSITION_PATH,
];

describe('the sign-in routes are signed aramo-org-s2s-v2 for caller auth only', () => {
  const guard = new OrgS2sRequestGuard();
  const now = (): number => Math.floor(Date.now() / 1000);
  const base = 'http://org-service:3005';

  it('every route lists exactly auth', () => {
    for (const p of PATHS) expect(orgS2sRouteCallers(p)).toEqual(['auth']);
  });

  it('a signed read and a signed command from auth pass; a re-targeted query or body is 401', () => {
    const read = asRequest(buildOrgSignInGet({ baseUrl: base, path: ORG_SIGN_IN_MINT_PATH, query: { tenant_id: TENANT, user_id: USER, consumer: 'sign' }, secret: SECRET, nowSec: now() }));
    expect(guard.canActivate(ctx(read))).toBe(true);
    const swapped = { ...read, originalUrl: String(read['originalUrl']).replace('consumer=sign', 'consumer=platform'), url: String(read['url']).replace('consumer=sign', 'consumer=platform') };
    expect(() => guard.canActivate(ctx(swapped))).toThrow(expect.objectContaining({ statusCode: 401 }));
    const body = { user_id: USER, request_id: 'r1' };
    const post = asRequest(buildOrgSignInPost({ baseUrl: base, path: ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH, body, secret: SECRET, nowSec: now() }));
    expect(String(post['originalUrl'])).toBe(`${ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH}?body_sha256=${orgS2sBodyDigest(body)}`);
    expect(guard.canActivate(ctx(post))).toBe(true);
  });

  it('any other caller is refused 403 before the signature', () => {
    for (const caller of ['ats', 'sign', 'documents', 'platform'] as const) {
      for (const path of PATHS) {
        const url = `${base}${path}?user_id=${USER}`;
        const headers = signOrgServiceRequest({ method: 'GET', url, caller, secret: SECRET, nowSec: now() });
        expect(() => guard.canActivate(ctx(asRequest({ url, method: 'GET', headers })))).toThrow(expect.objectContaining({ statusCode: 403 }));
      }
    }
  });
});

describe('reads', () => {
  it('users by id / by email answer { user_id, email, is_active } only; nothing on record is 404', async () => {
    const s = service();
    await expect(new OrgSignInUserByIdController(s.svc).read(USER, 'r')).resolves.toEqual({ user_id: USER, email: 'owner@example.com', is_active: true });
    await expect(new OrgSignInUserByIdController(s.svc).read(MEMBERSHIP, 'r')).rejects.toMatchObject({ statusCode: 404 });
    await expect(new OrgSignInUserByIdController(s.svc).read('nope', 'r')).rejects.toMatchObject({ statusCode: 400 });
    // The email is normalized by the owner too (trim + lowercase).
    await expect(new OrgSignInUserByEmailController(s.svc).read('  Owner@Example.com ', 'r')).resolves.toEqual({ user_id: USER, email: 'owner@example.com', is_active: true });
    await expect(new OrgSignInUserByEmailController(s.svc).read('no-at-sign', 'r')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('host: an active tenant by slug → { tenant_id, identity_provider }; unknown 404; a malformed slug 400', async () => {
    const s = service();
    await expect(new OrgSignInHostController(s.svc).read('acme', 'r')).resolves.toEqual({ tenant_id: TENANT, identity_provider: 'microsoft' });
    await expect(new OrgSignInHostController(s.svc).read('other', 'r')).rejects.toMatchObject({ statusCode: 404 });
    await expect(new OrgSignInHostController(s.svc).read('Bad_Slug', 'r')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('tenants of a user: the session-mint read, kind and status', async () => {
    const s = service();
    await expect(s.svc.tenantsOfUser(USER)).resolves.toEqual({ user_id: USER, tenants: [{ tenant_id: TENANT, kind: 'BUSINESS', status: 'ACTIVE' }] });
  });
});

describe('mint — entitlement first, then scopes and the current authorization version', () => {
  it('entitled sign consumer: tenant-wide scopes ∪ custom Sign role scopes, the current version', async () => {
    const s = service();
    await expect(new OrgSignInMintController(s.svc).read(TENANT, USER, 'sign', 'r')).resolves.toEqual({
      status: 'ok', tenant_id: TENANT, user_id: USER, site_id: null, scopes: ['sign:envelope:read', 'sign:template:use'], authz_version: 7,
    });
  });

  it('a site-stamped membership resolves site scopes; a non-sign consumer never reads custom Sign roles', async () => {
    const s = service({ site: SITE });
    await expect(s.svc.mint({ tenant_id: TENANT, user_id: USER, consumer: 'recruiter' })).resolves.toMatchObject({ status: 'ok', site_id: SITE, scopes: ['talent:read'] });
    expect(s.roles.getSignCustomRoleScopes).not.toHaveBeenCalled();
  });

  it('not entitled, an unreadable entitlement store (fail closed) and an unsupported consumer resolve NO scopes', async () => {
    for (const [over, consumer, status] of [
      [{ capabilities: ['ats'] }, 'sign', 'not_entitled'],
      [{ capabilities: 'throws' as const }, 'sign', 'not_entitled'],
      [{}, 'portal', 'not_supported'],
    ] as const) {
      const s = service(over);
      await expect(s.svc.mint({ tenant_id: TENANT, user_id: USER, consumer })).resolves.toEqual({ status, tenant_id: TENANT, user_id: USER });
      expect(s.roles.getScopesByUserAndTenant).not.toHaveBeenCalled();
      expect(s.versions.getCurrentVersion).not.toHaveBeenCalled();
    }
  });

  it('the platform consumer is exempt from the entitlement read', async () => {
    const s = service({ capabilities: [] });
    await expect(s.svc.mint({ tenant_id: TENANT, user_id: USER, consumer: 'platform' })).resolves.toMatchObject({ status: 'ok' });
    expect(s.entitlements.getCapabilities).not.toHaveBeenCalled();
  });

  it('tenant isolation: no membership of the user in the tenant → 404, nothing resolved', async () => {
    const s = service({ membership: null });
    await expect(new OrgSignInMintController(s.svc).read(TENANT, USER, 'sign', 'r')).rejects.toMatchObject({ statusCode: 404, context: { details: { reason: 'membership_not_found' } } });
    expect(s.entitlements.getCapabilities).not.toHaveBeenCalled();
  });
});

describe('commands', () => {
  const idpBody = { user_id: USER, tenant_id: TENANT, idp: 'google', linking: false, recorded_idps: ['google'], has_unrecorded_link: false, request_id: 'r1' };

  it('idp-policy: the facts reach the one rule; a tenant the user is not a member of is refused 403', async () => {
    const s = service();
    await expect(new OrgSignInIdpPolicyController(s.svc).decide(idpBody, orgS2sBodyDigest(idpBody), 'r')).resolves.toEqual({ ok: true, pinned_now: false });
    expect(s.idpPolicy.decide).toHaveBeenCalledWith({ user_id: USER, tenant_id: TENANT, idp: 'google', linking: false, recorded_idps: ['google'], has_unrecorded_link: false });
    const outsider = service({ activeMember: false });
    await expect(new OrgSignInIdpPolicyController(outsider.svc).decide(idpBody, orgS2sBodyDigest(idpBody), 'r')).rejects.toMatchObject({ statusCode: 403, context: { details: { reason: 'tenant_not_member' } } });
    expect(outsider.idpPolicy.decide).not.toHaveBeenCalled();
  });

  it('idp-policy: a null tenant skips the membership check (org reads the single membership tenant); a bad body is 400, a tampered one 401', async () => {
    const s = service({ activeMember: false });
    const b = { ...idpBody, tenant_id: null, linking: true };
    await expect(new OrgSignInIdpPolicyController(s.svc).decide(b, orgS2sBodyDigest(b), 'r')).resolves.toEqual({ ok: true, pinned_now: false });
    const bad = { ...idpBody, extra: 1 };
    await expect(new OrgSignInIdpPolicyController(s.svc).decide(bad, orgS2sBodyDigest(bad), 'r')).rejects.toMatchObject({ statusCode: 400 });
    await expect(new OrgSignInIdpPolicyController(s.svc).decide(idpBody, orgS2sBodyDigest(b), 'r')).rejects.toMatchObject({ statusCode: 401 });
  });

  it('activate-accepted: the user\'s accepted memberships flip active', async () => {
    const s = service();
    const body = { user_id: USER, request_id: 'r1' };
    await expect(new OrgActivateAcceptedController(s.svc).activate(body, orgS2sBodyDigest(body), 'r')).resolves.toEqual({ user_id: USER, activated: 2 });
    expect(s.identity.activateAcceptedMembershipsOnSession).toHaveBeenCalledWith({ user_id: USER });
  });

  describe('tenants/status/transition — the caller policy and the owner check are org-service\'s', () => {
    const AUTH = { orgS2sVerifiedCaller: 'auth' } as never;
    const body = { tenant_id: TENANT, user_id: USER, to: 'ACTIVE', source: 'owner_first_session', request_id: 'r1' };
    const call = (s: ReturnType<typeof service>, b: object = body, req: never = AUTH) => new OrgTenantStatusTransitionController(s.svc).transition(b, orgS2sBodyDigest(b), req, 'r');

    it('the policy role keys are the activating owner role keys', () => {
      expect(ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1.auth?.requires_any_held).toEqual([...TENANT_ACTIVATING_OWNER_ROLE_KEYS]);
    });

    it('owner on first session: PROVISIONED → ACTIVE by the system actor with the membership related', async () => {
      const s = service();
      await expect(call(s)).resolves.toEqual({ tenant_id: TENANT, status: 'ACTIVE', changed: true });
      expect(s.tenants.transitionTenantStatus).toHaveBeenCalledWith(expect.objectContaining({
        tenant_id: TENANT, to: 'ACTIVE', actor_id: SYSTEM_SERVICE_ACCOUNT_ID, actor_type: 'system', source: 'owner_first_session', related: { membershipId: MEMBERSHIP, userId: USER },
      }));
    });

    it('already ACTIVE: nothing written (changed false)', async () => {
      const s = service({ tenantStatus: 'ACTIVE' });
      await expect(call(s)).resolves.toEqual({ tenant_id: TENANT, status: 'ACTIVE', changed: false });
      expect(s.tenants.transitionTenantStatus).not.toHaveBeenCalled();
    });

    it('refused 403: a non-owner member, an inactive membership, another target / source, a caller with no policy', async () => {
      await expect(call(service({ roleKeys: ['tenant_admin'] }))).rejects.toMatchObject({ statusCode: 403, context: { details: { reason: 'owner_role_required' } } });
      await expect(call(service({ membership: null }))).rejects.toMatchObject({ statusCode: 403, context: { details: { reason: 'membership_not_active' } } });
      await expect(call(service(), { ...body, to: 'SUSPENDED' })).rejects.toMatchObject({ statusCode: 403, context: { details: { reason: 'transition_not_allowed' } } });
      await expect(call(service(), { ...body, source: 'operator' })).rejects.toMatchObject({ statusCode: 403 });
      await expect(call(service(), body, { orgS2sVerifiedCaller: 'sign' } as never)).rejects.toMatchObject({ statusCode: 403, context: { details: { reason: 'caller_has_no_status_policy' } } });
    });
  });
});
