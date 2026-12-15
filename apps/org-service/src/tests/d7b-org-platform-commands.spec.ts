import type { ExecutionContext } from '@nestjs/common';
import { PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
import { OrgPlatformIdentityCommandsService, type SeatLimitPort, type SeatLimitTx } from '@aramo/identity';
import {
  ORG_COMMERCIAL_PLATFORM_OWNER_BOOTSTRAP_PATH,
  ORG_COMMERCIAL_ROLE_CHANGE_APPLY_PATH,
  ORG_DOMAIN_CLAIM_PROMOTE_PATH,
  ORG_DOMAIN_CLAIM_RELEASE_PATH,
  ORG_DOMAIN_EXCEPTION_GRANT_PATH,
  ORG_DOMAIN_EXCEPTION_REVOKE_PATH,
  ORG_INVITATION_REJECT_CROSS_TENANT_PATH,
  ORG_TENANT_DEACTIVATE_PATH,
  ORG_TENANT_LIFECYCLE_PATH,
  ORG_TENANT_OWNER_INVITE_RECORDED_PATH,
  ORG_TENANT_PROVISION_PATH,
  ORG_TENANT_SUBDOMAIN_PATH,
  ORG_USER_CREATE_PATH,
  buildOrgCommandRequest,
  orgS2sBodyDigest,
  orgS2sRouteCallers,
} from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';
import { OrgPlatformCommandsController } from '../app/platform-commands/org-platform-commands.controller.js';
import { OrgPlatformCommandsService } from '../app/platform-commands/org-platform-commands.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) + PO ruling H2 — org-service's
// operator-console commands (caller `platform` only): each route signed aramo-org-s2s-v2, every body bound by
// body_sha256 and shape-checked, the owner services' rules unchanged (the provisioning domain-claim lapse, the
// pool / sentinel rule and the Sign seat guard of users/create, the cross-tenant re-classification), the CCP
// role change answered from the ONE-transaction apply.

const SAVED = { ...process.env };
const SECRET = 'org-s2s-platform-commands-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000d1';
const ACTOR = '01900000-0000-7000-8000-0000000000d2';
const OWNER = '01900000-0000-7000-8000-0000000000d3';
const CR = '01900000-0000-7000-8000-0000000000d4';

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

const PATHS = [
  ORG_COMMERCIAL_ROLE_CHANGE_APPLY_PATH,
  ORG_COMMERCIAL_PLATFORM_OWNER_BOOTSTRAP_PATH,
  ORG_TENANT_PROVISION_PATH,
  ORG_TENANT_DEACTIVATE_PATH,
  ORG_TENANT_LIFECYCLE_PATH,
  ORG_TENANT_SUBDOMAIN_PATH,
  ORG_TENANT_OWNER_INVITE_RECORDED_PATH,
  ORG_USER_CREATE_PATH,
  ORG_INVITATION_REJECT_CROSS_TENANT_PATH,
  ORG_DOMAIN_CLAIM_RELEASE_PATH,
  ORG_DOMAIN_CLAIM_PROMOTE_PATH,
  ORG_DOMAIN_EXCEPTION_GRANT_PATH,
  ORG_DOMAIN_EXCEPTION_REVOKE_PATH,
];

const provisionBody = (over: Record<string, unknown> = {}) => ({
  name: 'Acme',
  owner_email: 'owner@acme.test',
  owner_display_name: null,
  provider_subject: 'cog-sub-1',
  kind: 'BUSINESS',
  slug: null,
  invitation_sent: true,
  capabilities: ['core', 'sign'],
  actor_user_id: ACTOR,
  request_id: 'req-1',
  ...over,
});

function identityOwner(over: { tenant?: unknown; createFails?: Error; ownership?: unknown } = {}) {
  const tenants = {
    provisionTenant: vi.fn(async () => ({ id: TENANT })),
    deactivateTenant: vi.fn(async () => undefined),
    transitionTenantStatus: vi.fn(async () => ({ from: 'ACTIVE', to: 'SUSPENDED', changed: true })),
    recordOwnerInviteSent: vi.fn(async () => undefined),
    getTenantById: vi.fn(async () => (over.tenant === undefined ? { id: TENANT } : over.tenant)),
  };
  const identity = {
    resolveRoleIdsByKeys: vi.fn(async (keys: readonly string[]) => keys.map((k) => `rid-${k}`)),
    createUserFromInvitation: vi.fn(async () => {
      if (over.createFails !== undefined) throw over.createFails;
      return { user: { id: OWNER }, membership_id: 'mem-1' };
    }),
    classifyInviteEmailOwnership: vi.fn(async () => over.ownership ?? { kind: 'other_tenant', user: { id: OWNER }, membership_tenant_ids: ['t-x'] }),
    rejectCrossTenantInvitation: vi.fn(async () => {
      throw Object.assign(new Error('EMAIL_UNAVAILABLE'), { statusCode: 409 });
    }),
  };
  const domainClaims = {
    lapse: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
    operatorView: vi.fn(async () => ({ claim: null, exceptions: [] })),
  };
  const subdomains = { setOnce: vi.fn(async () => ({ subdomain: 'acme', host: 'acme.aramo.ai', suggestion: null, can_set: false })) };
  const svc = new OrgPlatformIdentityCommandsService(tenants as never, identity as never, domainClaims as never, subdomains as never);
  return { svc, tenants, identity, domainClaims, subdomains };
}

// D-7(b) S4b part 2 (S4B2-DV-2) — the new account's Cognito link is auth-service's (POST
// /internal/auth/sign-in-links/link, caller org), written BEFORE the identity transaction under the user id
// org-service chose; a failed account write removes it again (compensation).
function signInLinks(outcome: 'linked' | 'already_linked' | 'subject_linked_to_other_user' = 'linked') {
  return {
    createLink: vi.fn(async (q: { user_id: string }) => ({ user_id: outcome === 'subject_linked_to_other_user' ? 'someone-else' : q.user_id, outcome })),
    removeForUser: vi.fn(async () => undefined),
  };
}

describe('the platform command routes are signed with aramo-org-s2s-v2 for `platform` only', () => {
  const guard = new OrgS2sRequestGuard();
  const now = (): number => Math.floor(Date.now() / 1000);

  it.each(PATHS)('%s lists [platform]; platform passes, every other product is 403', (path) => {
    expect(orgS2sRouteCallers(path)).toEqual(['platform']);
    for (const caller of ['ats', 'auth', 'documents', 'platform', 'sign'] as const) {
      const r = asRequest(buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path, body: provisionBody(), caller, secret: SECRET, nowSec: now() }));
      if (caller === 'platform') {
        expect(guard.canActivate(ctx(r))).toBe(true);
        expect(r['orgS2sVerifiedCaller']).toBe('platform');
      } else {
        expect(() => guard.canActivate(ctx(r))).toThrow(expect.objectContaining({ statusCode: 403 }));
      }
    }
  });
});

describe('the bodies are bound by the signed digest and shape-checked', () => {
  const commands = { provisionTenant: vi.fn(async () => ({ tenant_id: TENANT, kind: 'BUSINESS', owner_user_id: OWNER, membership_id: 'mem-1' })) };
  const c = new OrgPlatformCommandsController(commands as never);

  it('a missing digest is 400, a body that does not match it 401, an unknown or bad key 400 — the handler is never reached', async () => {
    const body = provisionBody();
    expect(() => c.provision(body, undefined, 'r')).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() => c.provision(body, orgS2sBodyDigest({ ...body, name: 'Other' }), 'r')).toThrow(expect.objectContaining({ statusCode: 401 }));
    for (const bad of [provisionBody({ extra: 1 }), provisionBody({ owner_email: 'not-an-email' }), provisionBody({ capabilities: 'core' })]) {
      expect(() => c.provision(bad, orgS2sBodyDigest(bad), 'r')).toThrow(expect.objectContaining({ statusCode: 400 }));
    }
    expect(commands.provisionTenant).not.toHaveBeenCalled();
    await expect(c.provision(body, orgS2sBodyDigest(body), 'r')).resolves.toMatchObject({ tenant_id: TENANT });
    expect(commands.provisionTenant).toHaveBeenCalledWith(body);
  });
});

describe('tenant provisioning (the owner rules unchanged)', () => {
  it('creates the tenant, then the owner with tenant_owner + tenant_admin under platform owner authority and the provisioning capabilities as the product gate', async () => {
    const o = identityOwner();
    const links = signInLinks();
    const out = await o.svc.provisionTenant(provisionBody({ slug: 'acme' }) as never, links);
    expect(out).toEqual({ tenant_id: TENANT, kind: 'BUSINESS', owner_user_id: OWNER, membership_id: 'mem-1' });
    expect(o.tenants.provisionTenant).toHaveBeenCalledWith({ name: 'Acme', owner_email: 'owner@acme.test', actor_user_id: ACTOR, invitation_sent: true, slug: 'acme', kind: 'BUSINESS' });
    expect(o.identity.createUserFromInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        owner_role_authority: 'platform',
        provider: 'cognito',
        provider_subject: 'cog-sub-1',
        tenant_id: TENANT,
        role_keys: ['tenant_owner', 'tenant_admin'],
        role_ids: ['rid-tenant_owner', 'rid-tenant_admin'],
        provisioning_capabilities: ['core', 'sign'],
      }),
    );
    expect(o.domainClaims.lapse).not.toHaveBeenCalled();
    // The link first, under the user id the account is then created with (normalized email snapshot).
    const linkReq = links.createLink.mock.calls[0]?.[0] as { user_id: string; provider: string; provider_subject: string; email_snapshot: string };
    expect(linkReq).toMatchObject({ provider: 'cognito', provider_subject: 'cog-sub-1', email_snapshot: 'owner@acme.test' });
    expect(o.identity.createUserFromInvitation).toHaveBeenCalledWith(expect.objectContaining({ user_id: linkReq.user_id }));
    expect(links.createLink.mock.invocationCallOrder[0]).toBeLessThan(o.identity.createUserFromInvitation.mock.invocationCallOrder[0] ?? 0);
    expect(links.removeForUser).not.toHaveBeenCalled();
  });

  it('S4B2-DV-2: a subject linked to another account is refused (500) before any account write; no link ⇒ 500', async () => {
    const o = identityOwner();
    await expect(o.svc.provisionTenant(provisionBody() as never, signInLinks('subject_linked_to_other_user'))).rejects.toMatchObject({ statusCode: 500, context: { details: { reason: 'identity_already_linked' } } });
    expect(o.identity.createUserFromInvitation).not.toHaveBeenCalled();
    expect(o.domainClaims.lapse).toHaveBeenCalledWith(TENANT, 'provisioning_failed');
    const n = identityOwner();
    await expect(n.svc.provisionTenant(provisionBody() as never)).rejects.toMatchObject({ statusCode: 500 });
    expect(n.identity.createUserFromInvitation).not.toHaveBeenCalled();
  });

  it('a null slug is not passed (slug NULL); an owner write that fails lapses the new tenant domain claim (P3 §3) and the refusal is re-thrown', async () => {
    const o = identityOwner({ createFails: new Error('owner write failed') });
    const links = signInLinks();
    await expect(o.svc.provisionTenant(provisionBody() as never, links)).rejects.toThrow('owner write failed');
    // S4B2-DV-2 — the link written for the failed account is removed again.
    expect(links.removeForUser).toHaveBeenCalledWith({ user_id: (links.createLink.mock.calls[0]?.[0] as { user_id: string }).user_id, request_id: expect.any(String) });
    expect((o.tenants.provisionTenant.mock.calls[0] as unknown[] | undefined)?.[0]).not.toHaveProperty('slug');
    expect(o.domainClaims.lapse).toHaveBeenCalledWith(TENANT, 'provisioning_failed');
  });
});

describe('users/create — the pool rule and the Sign seat guard', () => {
  const create = (over: Record<string, unknown> = {}) => ({
    tenant_id: TENANT,
    email: 'n@acme.test',
    display_name: null,
    provider_subject: 'cog-sub-2',
    role_keys: ['sign_sender'],
    pool: 'tenant',
    actor_user_id: ACTOR,
    request_id: 'req-2',
    ...over,
  });
  const PORT: SeatLimitPort = { check: async () => ({ limited: true, used: 1, purchased: 1 }) };
  const guardOf = (fn: ReturnType<typeof vi.fn>): unknown => (fn.mock.calls[0]?.[0] as { seat_guard?: unknown }).seat_guard;

  it('the platform pool is the sentinel tenant only, and the sentinel only the platform pool (400 pool_tenant_mismatch, nothing written)', async () => {
    for (const bad of [create({ pool: 'platform' }), create({ tenant_id: PLATFORM_TENANT_SENTINEL_ID })]) {
      const o = identityOwner();
      await expect(o.svc.createUser(bad as never)).rejects.toMatchObject({ statusCode: 400, context: { details: { reason: 'pool_tenant_mismatch' } } });
      expect(o.identity.createUserFromInvitation).not.toHaveBeenCalled();
    }
  });

  it('a tenant-pool invite with Sign send access carries the seat guard, which refuses at the limit; the platform pool never allows the tier-mismatched keys', async () => {
    const o = identityOwner();
    await o.svc.createUser(create() as never, PORT, signInLinks());
    const guard = guardOf(o.identity.createUserFromInvitation) as (tx: SeatLimitTx) => Promise<void>;
    expect(typeof guard).toBe('function');
    await expect(guard({ $queryRaw: vi.fn().mockResolvedValue([]) } as unknown as SeatLimitTx)).rejects.toMatchObject({ name: 'SeatLimitReachedError' });
    expect(o.identity.createUserFromInvitation).toHaveBeenCalledWith(expect.objectContaining({ owner_role_authority: 'platform', allow_platform_roles: false }));

    for (const [role_keys, pool, tenant_id, port] of [
      [['sign_viewer'], 'tenant', TENANT, PORT],
      [['super_admin'], 'platform', PLATFORM_TENANT_SENTINEL_ID, PORT],
      [['sign_sender'], 'tenant', TENANT, undefined],
    ] as const) {
      const n = identityOwner();
      await n.svc.createUser(create({ role_keys: [...role_keys], pool, tenant_id }) as never, port, signInLinks());
      expect(guardOf(n.identity.createUserFromInvitation)).toBeUndefined();
      expect(n.identity.createUserFromInvitation).toHaveBeenCalledWith(expect.objectContaining({ allow_platform_roles: pool === 'platform' }));
    }
  });
});

describe('invitations/reject-cross-tenant — classified by the owner, never taken from the caller', () => {
  const body = { tenant_id: TENANT, email: 'x@other.test', actor_user_id: ACTOR, request_id: 'req-3' };

  it('an email another tenant owns: the audited platform-tier refusal (reason from the owner classification)', async () => {
    const o = identityOwner();
    await expect(o.svc.rejectCrossTenantInvitation(body)).rejects.toMatchObject({ statusCode: 409 });
    expect(o.identity.rejectCrossTenantInvitation).toHaveBeenCalledWith(expect.objectContaining({ tier: 'platform', reason: 'existing_user_owned_by_other_tenant' }));
  });

  it('any other state is the same public 409 EMAIL_UNAVAILABLE with details {}, unaudited', async () => {
    const o = identityOwner({ ownership: { kind: 'unregistered' } });
    await expect(o.svc.rejectCrossTenantInvitation(body)).rejects.toMatchObject({ code: 'EMAIL_UNAVAILABLE', statusCode: 409, context: { details: {} } });
    expect(o.identity.rejectCrossTenantInvitation).not.toHaveBeenCalled();
  });
});

describe('the tenant-scoped commands refuse an unknown tenant (404) before any write', () => {
  it.each([
    ['recordOwnerInviteSent', { tenant_id: TENANT, owner_user_id: OWNER, reason: 'first_send', actor_user_id: ACTOR, request_id: 'r' }],
    ['setTenantSubdomain', { tenant_id: TENANT, subdomain: 'acme', actor_user_id: ACTOR, request_id: 'r' }],
    ['releaseDomainClaim', { tenant_id: TENANT, reason: 'operator', actor_user_id: ACTOR, request_id: 'r' }],
  ] as const)('%s', async (method, req) => {
    const o = identityOwner({ tenant: null });
    await expect((o.svc[method] as (r: unknown) => Promise<unknown>)(req)).rejects.toMatchObject({ statusCode: 404 });
    expect(o.tenants.recordOwnerInviteSent).not.toHaveBeenCalled();
    expect(o.subdomains.setOnce).not.toHaveBeenCalled();
    expect(o.domainClaims.release).not.toHaveBeenCalled();
  });

  it('the console lifecycle action records source platform_console with the operator as actor; null optionals are omitted', async () => {
    const o = identityOwner();
    await expect(
      o.svc.transitionTenantLifecycle({ tenant_id: TENANT, to: 'SUSPENDED', actor_user_id: ACTOR, reason_code: 'billing', reason_text: null, retention_policy_code: null, close_at: null, request_id: 'r' }),
    ).resolves.toEqual({ tenant_id: TENANT, from: 'ACTIVE', to: 'SUSPENDED', changed: true });
    expect(o.tenants.transitionTenantStatus).toHaveBeenCalledWith({ tenant_id: TENANT, to: 'SUSPENDED', actor_id: ACTOR, actor_type: 'user', source: 'platform_console', reason_code: 'billing', request_id: 'r' });
  });
});

describe('PO ruling H2 — the CCP commands answer from the one-transaction owner code', () => {
  function handler(over: { applied?: boolean; bootstrap?: () => Promise<unknown> } = {}) {
    const changeRequests = {
      applyRoleChange: vi.fn(async () => ({
        applied: over.applied ?? true,
        request: { state: over.applied === false ? 'APPROVED' : 'APPLIED' },
        reason: over.applied === false ? 'PLATFORM_LAST_OWNER' : null,
        detail: {},
      })),
    };
    const svc = new OrgPlatformCommandsService({} as never, changeRequests as never, {} as never);
    return { svc, changeRequests };
  }

  it('role-change apply: the actor carries no scopes (NC-5 re-checks the live roster), the platform sentinel context, the state after the command', async () => {
    const h = handler();
    const out = await h.svc.applyCommercialRoleChange({ change_request_id: CR, actor: { user_id: ACTOR, actor_kind: 'user' }, correlation_id: 'corr-1', request_id: 'r' });
    expect(out).toEqual({ change_request_id: CR, applied: true, state: 'APPLIED', reason: null, detail: {} });
    expect(h.changeRequests.applyRoleChange).toHaveBeenCalledWith({ user_id: ACTOR, actor_kind: 'user', scopes: [] }, CR, { platform_tenant_id: PLATFORM_TENANT_SENTINEL_ID, correlation_id: 'corr-1' });
  });

  it('a refused apply (the last-owner protection) is answered applied:false with its typed reason, the request unchanged', async () => {
    const h = handler({ applied: false });
    await expect(h.svc.applyCommercialRoleChange({ change_request_id: CR, actor: { user_id: ACTOR, actor_kind: 'user' }, correlation_id: 'c', request_id: 'r' })).resolves.toEqual({
      change_request_id: CR,
      applied: false,
      state: 'APPROVED',
      reason: 'PLATFORM_LAST_OWNER',
      detail: {},
    });
  });

  it('a bootstrap refusal is answered REFUSED with its typed refusal (the CLI exits 2), never a 5xx; the database is not reached', async () => {
    const prisma = { $transaction: vi.fn() };
    const svc = new OrgPlatformCommandsService({} as never, {} as never, prisma as never);
    await expect(
      svc.bootstrapPlatformOwner({ po_authorization_ref: 'PO-AUTH-1', human_ref_hash: 'not-a-hash', executed_by: 'ops@host', correlation_id: 'c', request_id: 'r' }),
    ).resolves.toEqual({ outcome: 'REFUSED', refusal: 'INVALID_ARGUMENT', detail: { argument: 'human_ref_hash' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
