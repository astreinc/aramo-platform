import type { ExecutionContext } from '@nestjs/common';
import { PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
import { OrgIdentityCommandsService } from '@aramo/identity';
import {
  ORG_ROLES_REPLACE_PATH,
  ORG_SIGN_CUSTOM_ROLE_ASSIGN_PATH,
  ORG_SIGN_CUSTOM_ROLE_CREATE_PATH,
  ORG_SIGN_CUSTOM_ROLE_DELETE_PATH,
  ORG_SIGN_CUSTOM_ROLE_MEMBERS_PATH,
  ORG_SIGN_CUSTOM_ROLE_UNASSIGN_PATH,
  ORG_SIGN_CUSTOM_ROLE_UPDATE_PATH,
  ORG_SIGN_CUSTOM_ROLES_PATH,
  ORG_TENANT_BILLING_REGION_LOCK_PATH,
  buildOrgCommandGet,
  buildOrgCommandRequest,
  orgS2sBodyDigest,
  orgS2sRouteCallers,
} from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgBillingRegionLockController, OrgRolesReplaceController, OrgSignCustomRolesController } from '../app/commands/org-identity-commands.controller.js';
import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 — org-service's command contracts: each
// route signed aramo-org-s2s-v2 for exactly its callers, every body bound by body_sha256 and shape-checked,
// the VERIFIED caller's change policy applied (roles/replace), the actor's Sign scopes resolved by
// org-service (custom roles), the authorization-version bump and the audit row written by the owner.

const SAVED = { ...process.env };
const SECRET = 'org-s2s-commands-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000c1';
const USER = '01900000-0000-7000-8000-0000000000c2';
const ACTOR = '01900000-0000-7000-8000-0000000000c3';
const OTHER_TENANT = '01900000-0000-7000-8000-0000000000c4';
const MEMBERSHIP = '01900000-0000-7000-8000-0000000000c5';
const ROLE = '01900000-0000-7000-8000-0000000000c6';

beforeEach(() => {
  for (const k of ['ORG_S2S_KEY_ATS', 'ORG_S2S_KEY_AUTH', 'ORG_S2S_KEY_DOCUMENTS', 'ORG_S2S_KEY_PLATFORM', 'ORG_S2S_KEY_SIGN', 'ORG_S2S_KEY_COMMERCE']) process.env[k] = SECRET;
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

const SIGN_REQ = { orgS2sVerifiedCaller: 'sign' } as never;
// COMMERCE-OWNER-1 S4a — roles/replace (subscribing-owner activation) and the region hold moved with the Sign billing flows.
const COMMERCE_REQ = { orgS2sVerifiedCaller: 'commerce' } as never;
const ATS_REQ = { orgS2sVerifiedCaller: 'ats' } as never;

function service(over: { roleKeys?: string[]; membership?: unknown; user?: unknown; scopes?: string[] | null; tenant?: unknown; heldRegion?: string | null } = {}) {
  const identity = {
    findMembership: vi.fn(async () => (over.membership === undefined ? { id: MEMBERSHIP, is_active: true } : over.membership)),
    findRoleKeysForMembership: vi.fn(async () => over.roleKeys ?? ['tenant_admin', 'sign_sender']),
  };
  const prisma = {
    user: { findUnique: vi.fn(async () => (over.user === undefined ? { tenant_id: TENANT, is_active: true } : over.user)) },
    tenant: { findUnique: vi.fn(async () => (over.tenant === undefined ? { id: TENANT } : over.tenant)) },
  };
  // The billing-region hold on record (null = none); lock() records the requested region when none is held.
  let held: string | null = over.heldRegion ?? null;
  const regions = {
    regionOf: vi.fn(async () => held),
    lock: vi.fn(async (_t: string, region: string) => {
      held ??= region;
    }),
  };
  const identityService = {
    resolveRoleIdsByKeys: vi.fn(async (keys: string[]) => keys.map(() => ROLE)),
    replaceMembershipRoles: vi.fn(async () => ({ added_role_ids: [ROLE], removed_role_ids: [] })),
  };
  const audit = { writeEvent: vi.fn(async () => ({ id: 'audit-1' })) };
  const view = { id: ROLE, name: 'Reviewers', description: null, scope_keys: ['sign:envelope:read'], member_count: 0, created_at: new Date('2026-12-15T00:00:00Z'), updated_at: new Date('2026-12-15T00:00:00Z') };
  const customRoles = {
    list: vi.fn(async () => [view]),
    listMembers: vi.fn(async () => [{ user_id: USER, email: 'a@example.test', display_name: 'A', role_keys: ['sign_sender'], custom_role_ids: [ROLE] }]),
    create: vi.fn(async () => view),
    update: vi.fn(async () => view),
    remove: vi.fn(async () => undefined),
    assign: vi.fn(async () => ({ assigned: true })),
    unassign: vi.fn(async () => ({ unassigned: false })),
  };
  const versions = { getCurrentVersion: vi.fn(async () => 7) };
  const resolver = {
    resolve: vi.fn(async () => (over.scopes === null ? { status: 'unresolvable' as const } : { status: 'ok' as const, scopes: over.scopes ?? ['sign:member:manage', 'sign:envelope:read'] })),
  };
  const svc = new OrgIdentityCommandsService(prisma as never, identity as never, identityService as never, audit as never, customRoles as never, versions as never, regions as never, resolver as never);
  return { svc, identity, identityService, audit, customRoles, versions, resolver, regions, prisma };
}

const replaceBody = (role_keys: string[], extra: Record<string, unknown> = {}) => ({
  tenant_id: TENANT,
  user_id: USER,
  role_keys,
  actor: { actor_type: 'system', actor_id: null },
  request_id: 'req-1',
  ...extra,
});

describe('the command routes are signed with aramo-org-s2s-v2 for exactly their callers', () => {
  const guard = new OrgS2sRequestGuard();
  const now = (): number => Math.floor(Date.now() / 1000);
  const POSTS = [ORG_SIGN_CUSTOM_ROLE_CREATE_PATH, ORG_SIGN_CUSTOM_ROLE_UPDATE_PATH, ORG_SIGN_CUSTOM_ROLE_DELETE_PATH, ORG_SIGN_CUSTOM_ROLE_ASSIGN_PATH, ORG_SIGN_CUSTOM_ROLE_UNASSIGN_PATH];
  const GETS = [ORG_SIGN_CUSTOM_ROLES_PATH, ORG_SIGN_CUSTOM_ROLE_MEMBERS_PATH];

  it.each([...POSTS, ...GETS])('%s lists [sign]; sign passes (and is recorded as the verified caller), every other product is 403', (path) => {
    expect(orgS2sRouteCallers(path)).toEqual(['sign']);
    for (const caller of ['ats', 'auth', 'documents', 'platform', 'sign'] as const) {
      const r = GETS.includes(path)
        ? asRequest(buildOrgCommandGet({ baseUrl: 'http://org-service:3005', path, tenant_id: TENANT, caller, secret: SECRET, nowSec: now() }))
        : asRequest(buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path, body: replaceBody([]), caller, secret: SECRET, nowSec: now() }));
      if (caller === 'sign') {
        expect(guard.canActivate(ctx(r))).toBe(true);
        expect(r['orgS2sVerifiedCaller']).toBe('sign');
      } else {
        expect(() => guard.canActivate(ctx(r))).toThrow(expect.objectContaining({ statusCode: 403 }));
      }
    }
  });

  // COMMERCE-OWNER-1 S4a — the region hold moved with the Sign checkout (billing profile) to commerce-service.
  it('/internal/org/tenants/billing-region/lock lists [commerce]; commerce passes (recorded as the verified caller), every other product is 403', () => {
    expect(orgS2sRouteCallers(ORG_TENANT_BILLING_REGION_LOCK_PATH)).toEqual(['commerce']);
    for (const caller of ['ats', 'auth', 'documents', 'platform', 'sign', 'commerce'] as const) {
      const r = asRequest(buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path: ORG_TENANT_BILLING_REGION_LOCK_PATH, body: replaceBody([]), caller, secret: SECRET, nowSec: now() }));
      if (caller === 'commerce') {
        expect(guard.canActivate(ctx(r))).toBe(true);
        expect(r['orgS2sVerifiedCaller']).toBe('commerce');
      } else {
        expect(() => guard.canActivate(ctx(r))).toThrow(expect.objectContaining({ statusCode: 403 }));
      }
    }
  });

  it('/internal/org/roles/replace lists [commerce, platform] (COMMERCE-OWNER-1 S4a moved the subscribing-owner activation from sign) (D-7(b) S3b adds the operator invite reconcile); every other product is 403', () => {
    expect(orgS2sRouteCallers(ORG_ROLES_REPLACE_PATH)).toEqual(['commerce', 'platform']);
    for (const caller of ['ats', 'auth', 'documents', 'platform', 'sign', 'commerce'] as const) {
      const r = asRequest(buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path: ORG_ROLES_REPLACE_PATH, body: replaceBody([]), caller, secret: SECRET, nowSec: now() }));
      if (caller === 'commerce' || caller === 'platform') {
        expect(guard.canActivate(ctx(r))).toBe(true);
        expect(r['orgS2sVerifiedCaller']).toBe(caller);
      } else {
        expect(() => guard.canActivate(ctx(r))).toThrow(expect.objectContaining({ statusCode: 403 }));
      }
    }
  });

  it('the body is bound: a body that does not match its signed digest ⇒ 401; no digest ⇒ 400 (nothing written)', async () => {
    const s = service();
    const ctl = new OrgRolesReplaceController(s.svc);
    const body = replaceBody(['tenant_admin', 'sign_sender', 'tenant_owner']);
    await expect(ctl.replace({ ...body, tenant_id: OTHER_TENANT }, orgS2sBodyDigest(body), COMMERCE_REQ, 'r')).rejects.toMatchObject({ code: 'AUTH_REQUIRED', statusCode: 401 });
    await expect(ctl.replace(body, undefined, COMMERCE_REQ, 'r')).rejects.toMatchObject({ statusCode: 400 });
    expect(s.identityService.replaceMembershipRoles).not.toHaveBeenCalled();
  });
});

describe('roles/replace — the verified caller\'s change policy (version 1)', () => {
  it('commerce adds tenant_owner (system authority) to a tenant_admin; the owner writes, bumps (replaceMembershipRoles) and audits', async () => {
    const s = service();
    const body = replaceBody(['tenant_admin', 'sign_sender', 'tenant_owner']);
    const r = await new OrgRolesReplaceController(s.svc).replace(body, orgS2sBodyDigest(body), COMMERCE_REQ, 'r');
    expect(r).toEqual({
      tenant_id: TENANT,
      user_id: USER,
      membership_id: MEMBERSHIP,
      before_role_keys: ['sign_sender', 'tenant_admin'],
      role_keys: ['sign_sender', 'tenant_admin', 'tenant_owner'],
      changed: true,
    });
    expect(s.identityService.replaceMembershipRoles).toHaveBeenCalledWith(
      expect.objectContaining({ membership_id: MEMBERSHIP, tenant_id: TENANT, role_keys: ['sign_sender', 'tenant_admin', 'tenant_owner'], owner_role_authority: 'system', request_id: 'req-1' }),
    );
    expect(s.audit.writeEvent).toHaveBeenCalledTimes(1);
    expect(s.audit.writeEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'identity.tenant_user.role_assigned', tenant_id: TENANT, subject_id: USER, actor_type: 'system', actor_id: null, event_payload: expect.objectContaining({ added_role_keys: ['tenant_owner'], source: 'commerce' }) }),
    );
  });

  it('nothing to change ⇒ changed:false, nothing written or audited', async () => {
    const s = service({ roleKeys: ['tenant_owner'] });
    const r = await s.svc.replaceRoles('commerce', replaceBody(['tenant_owner']) as never);
    expect(r.changed).toBe(false);
    expect(s.identityService.replaceMembershipRoles).not.toHaveBeenCalled();
    expect(s.audit.writeEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['another role added', ['tenant_admin', 'sign_sender', 'sign_admin'], undefined],
    ['a role removed', ['tenant_admin'], undefined],
    ['tenant_owner to a member without organization authority', ['sign_sender', 'tenant_owner'], ['sign_sender']],
  ])('commerce may not make this change: %s ⇒ 403 (nothing written)', async (_label, keys, held) => {
    const s = service(held === undefined ? {} : { roleKeys: held });
    await expect(s.svc.replaceRoles('commerce', replaceBody(keys) as never)).rejects.toMatchObject({ statusCode: 403, code: 'INSUFFICIENT_PERMISSIONS' });
    expect(s.identityService.replaceMembershipRoles).not.toHaveBeenCalled();
  });

  it('platform (D-7(b) S3b, the operator invite reconcile): any role added or removed, platform owner authority, no audit-precondition; an inactive member on record is reconciled', async () => {
    const s = service({ roleKeys: ['sign_sender'], membership: { id: MEMBERSHIP, is_active: false }, user: { tenant_id: TENANT, is_active: false } });
    const body = replaceBody(['tenant_admin'], { actor: { actor_type: 'user', actor_id: ACTOR } });
    const r = await new OrgRolesReplaceController(s.svc).replace(body, orgS2sBodyDigest(body), { orgS2sVerifiedCaller: 'platform' } as never, 'r');
    expect(r).toMatchObject({ before_role_keys: ['sign_sender'], role_keys: ['tenant_admin'], changed: true });
    expect(s.identityService.replaceMembershipRoles).toHaveBeenCalledWith(expect.objectContaining({ owner_role_authority: 'platform', role_keys: ['tenant_admin'] }));
    expect(s.identityService.replaceMembershipRoles.mock.calls[0]?.[0]).not.toHaveProperty('seat_guard');
    expect(s.audit.writeEvent).toHaveBeenCalledTimes(2);
  });

  it('platform: a change that newly gives Sign send access takes the seat guard of the bound seat limit (sign never does)', async () => {
    const seatLimit = { check: vi.fn(async () => ({ limited: false as const })) };
    const p = service({ roleKeys: ['tenant_member'] });
    await p.svc.replaceRoles('platform', replaceBody(['tenant_member', 'sign_sender'], { actor: { actor_type: 'user', actor_id: ACTOR } }) as never, seatLimit);
    expect(typeof (p.identityService.replaceMembershipRoles.mock.calls[0]?.[0] as { seat_guard?: unknown }).seat_guard).toBe('function');
    const q = service();
    await q.svc.replaceRoles('commerce', replaceBody(['tenant_admin', 'sign_sender', 'tenant_owner']) as never, seatLimit);
    expect(q.identityService.replaceMembershipRoles.mock.calls[0]?.[0]).not.toHaveProperty('seat_guard');
  });

  it('a caller with no policy is refused 403 (the guard already refuses it; defence in depth)', async () => {
    const s = service();
    await expect(s.svc.replaceRoles('ats', replaceBody(['tenant_admin', 'sign_sender', 'tenant_owner']) as never)).rejects.toMatchObject({ statusCode: 403 });
    expect(s.identity.findMembership).not.toHaveBeenCalled();
  });

  it('only a member of the REQUESTED tenant: a user of another tenant, an inactive membership or user ⇒ 404', async () => {
    for (const over of [{ user: { tenant_id: OTHER_TENANT, is_active: true } }, { membership: null }, { membership: { id: MEMBERSHIP, is_active: false } }, { user: { tenant_id: TENANT, is_active: false } }]) {
      const s = service(over);
      await expect(s.svc.replaceRoles('commerce', replaceBody(['tenant_admin', 'sign_sender', 'tenant_owner']) as never)).rejects.toMatchObject({ statusCode: 404, context: { details: { reason: 'membership_not_found' } } });
      expect(s.identityService.replaceMembershipRoles).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['role_keys', { role_keys: ['Not A Key'] }],
    ['actor', { actor: { actor_type: 'user', actor_id: null } }],
    ['request_id', { request_id: '' }],
    ['extra', { extra: 1 }],
  ])('a malformed body (%s) ⇒ 400', async (field, patch) => {
    const s = service();
    const body = replaceBody(['tenant_owner'], patch);
    await expect(new OrgRolesReplaceController(s.svc).replace(body, orgS2sBodyDigest(body), COMMERCE_REQ, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field } } });
  });

  it('the audit row is best-effort after the committed change (the Settings S3b seam)', async () => {
    const s = service();
    s.audit.writeEvent.mockRejectedValueOnce(new Error('ledger down'));
    await expect(s.svc.replaceRoles('commerce', replaceBody(['tenant_admin', 'sign_sender', 'tenant_owner']) as never)).resolves.toMatchObject({ changed: true });
  });
});

describe('Sign custom roles — the actor\'s scopes are resolved by org-service, never taken from the caller', () => {
  const base = { tenant_id: TENANT, actor_user_id: ACTOR, request_id: 'req-2' };

  it('reads: the roles and the members of the requested tenant (dates as ISO strings)', async () => {
    const s = service();
    const ctl = new OrgSignCustomRolesController(s.svc);
    await expect(ctl.list(TENANT, 'r')).resolves.toEqual({ tenant_id: TENANT, roles: [expect.objectContaining({ id: ROLE, created_at: '2026-12-15T00:00:00.000Z' })] });
    await expect(ctl.members(TENANT, 'r')).resolves.toMatchObject({ tenant_id: TENANT, members: [{ user_id: USER, custom_role_ids: [ROLE] }] });
    await expect(ctl.list('nope', 'r')).rejects.toMatchObject({ statusCode: 400 });
    expect(s.customRoles.list).toHaveBeenCalledWith(TENANT);
  });

  it('create: the actor\'s current Sign scopes (consumer sign, current version) go to the unchanged rules', async () => {
    const s = service();
    const body = { ...base, name: 'Reviewers', scope_keys: ['sign:envelope:read'] };
    const r = await new OrgSignCustomRolesController(s.svc).create(body, orgS2sBodyDigest(body), 'r');
    expect(r.role.id).toBe(ROLE);
    expect(s.resolver.resolve).toHaveBeenCalledWith({ tenant_id: TENANT, principal_id: ACTOR, consumer_type: 'sign', actor_kind: 'user', token_authz_version: 7 });
    expect(s.customRoles.create).toHaveBeenCalledWith(
      { tenant_id: TENANT, user_id: ACTOR, scopes: ['sign:member:manage', 'sign:envelope:read'], request_id: 'req-2' },
      { name: 'Reviewers', description: undefined, scope_keys: ['sign:envelope:read'] },
    );
  });

  it('a body that claims scopes is refused 400 (scopes are never accepted from the caller)', async () => {
    const s = service();
    const body = { ...base, name: 'x', scope_keys: [], scopes: ['sign:member:manage'] };
    await expect(new OrgSignCustomRolesController(s.svc).create(body, orgS2sBodyDigest(body), 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'scopes' } } });
    expect(s.customRoles.create).not.toHaveBeenCalled();
  });

  it('an actor without sign:member:manage ⇒ 403; an unresolvable actor ⇒ 503 (nothing written)', async () => {
    const lacking = service({ scopes: ['sign:envelope:read'] });
    await expect(lacking.svc.deleteSignCustomRole({ ...base, custom_role_id: ROLE })).rejects.toMatchObject({ statusCode: 403, context: { details: { reason: 'actor_lacks_member_manage' } } });
    const down = service({ scopes: null });
    await expect(down.svc.assignSignCustomRole({ ...base, custom_role_id: ROLE, user_id: USER })).rejects.toMatchObject({ statusCode: 503 });
    expect(lacking.customRoles.remove).not.toHaveBeenCalled();
    expect(down.customRoles.assign).not.toHaveBeenCalled();
  });

  it('update / delete / assign / unassign answer their versioned results for the requested tenant', async () => {
    const s = service();
    await expect(s.svc.updateSignCustomRole({ ...base, custom_role_id: ROLE, name: 'R2' })).resolves.toMatchObject({ tenant_id: TENANT, role: { id: ROLE } });
    expect(s.customRoles.update).toHaveBeenCalledWith(expect.anything(), ROLE, { name: 'R2' });
    await expect(s.svc.deleteSignCustomRole({ ...base, custom_role_id: ROLE })).resolves.toEqual({ tenant_id: TENANT, deleted: true });
    await expect(s.svc.assignSignCustomRole({ ...base, custom_role_id: ROLE, user_id: USER })).resolves.toEqual({ tenant_id: TENANT, assigned: true });
    await expect(s.svc.unassignSignCustomRole({ ...base, custom_role_id: ROLE, user_id: USER })).resolves.toEqual({ tenant_id: TENANT, unassigned: false });
  });

  it('roles/replace from ats is refused by the policy even with a verified request (no entry for ats)', async () => {
    const s = service();
    const body = replaceBody(['tenant_admin', 'sign_sender', 'tenant_owner']);
    await expect(new OrgRolesReplaceController(s.svc).replace(body, orgS2sBodyDigest(body), ATS_REQ, 'r')).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('tenants/billing-region/lock — the verified caller\'s region policy (version 1)', () => {
  const lockBody = (region: string, extra: Record<string, unknown> = {}) => ({ tenant_id: TENANT, region, request_id: 'req-lock', ...extra });

  it('commerce holds an unheld tenant to US: the hold is written, audited once, and the answer is changed', async () => {
    const s = service();
    const body = lockBody('US');
    await expect(new OrgBillingRegionLockController(s.svc).lock(body, orgS2sBodyDigest(body), COMMERCE_REQ, 'r')).resolves.toEqual({ tenant_id: TENANT, region: 'US', changed: true });
    expect(s.regions.lock).toHaveBeenCalledWith(TENANT, 'US');
    expect(s.audit.writeEvent).toHaveBeenCalledTimes(1);
    expect(s.audit.writeEvent).toHaveBeenCalledWith(
      expect.objectContaining({ tenant_id: TENANT, actor_type: 'system', actor_id: null, event_type: 'identity.tenant.billing_region_locked', subject_id: TENANT, event_payload: { region: 'US', source: 'commerce', request_id: 'req-lock' } }),
    );
  });

  it('an existing hold is kept, never moved (ruling Q10): no write, no audit, changed false', async () => {
    const s = service({ heldRegion: 'US' });
    await expect(s.svc.lockBillingRegion('commerce', lockBody('IN'))).resolves.toEqual({ tenant_id: TENANT, region: 'US', changed: false });
    expect(s.regions.lock).not.toHaveBeenCalled();
    expect(s.audit.writeEvent).not.toHaveBeenCalled();
  });

  it('a region outside the caller\'s policy, or a caller with no policy, is 403 (nothing written)', async () => {
    const s = service();
    await expect(s.svc.lockBillingRegion('commerce', lockBody('GB'))).rejects.toMatchObject({ statusCode: 403, context: { details: { reason: 'billing_region_lock_not_allowed', region: 'GB' } } });
    await expect(s.svc.lockBillingRegion('ats', lockBody('US'))).rejects.toMatchObject({ statusCode: 403 });
    expect(s.regions.lock).not.toHaveBeenCalled();
  });

  it('no tenant on record is 404 tenant_not_found', async () => {
    const s = service({ tenant: null });
    await expect(s.svc.lockBillingRegion('commerce', lockBody('US'))).rejects.toMatchObject({ statusCode: 404, context: { details: { reason: 'tenant_not_found' } } });
    expect(s.regions.lock).not.toHaveBeenCalled();
  });

  it('the body is bound by body_sha256 and is exactly the V1 request', async () => {
    const s = service();
    const c = new OrgBillingRegionLockController(s.svc);
    const body = lockBody('US');
    await expect(c.lock(body, undefined, SIGN_REQ, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { reason: 'missing_body_digest' } } });
    await expect(c.lock(body, orgS2sBodyDigest(lockBody('IN')), SIGN_REQ, 'r')).rejects.toMatchObject({ statusCode: 401 });
    const lower = lockBody('us');
    await expect(c.lock(lower, orgS2sBodyDigest(lower), SIGN_REQ, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'region' } } });
    const extra = lockBody('US', { profile: {} });
    await expect(c.lock(extra, orgS2sBodyDigest(extra), SIGN_REQ, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'profile' } } });
    expect(s.regions.lock).not.toHaveBeenCalled();
  });
});

describe('roles/replace governed platform mode — the identity side of a governed CCP role change (COMMERCE-OWNER-1 S4d, D-3 / RQ-1)', () => {
  const PLATFORM = PLATFORM_TENANT_SENTINEL_ID;
  const CRID = '01900000-0000-7000-8000-0000000000c9';
  const PLATFORM_MEMBERSHIP = '01900000-0000-7000-8000-0000000000ca';

  /** A fake identity transaction answering the platform-role SQL (libs/identity commercial-platform-roles.ts). */
  function governed(over: { member?: boolean; roles?: string[]; deleteFails?: Error } = {}) {
    let roles = [...(over.roles ?? ['commercial_ops'])];
    const writes: string[] = [];
    const tx = {
      $queryRawUnsafe: vi.fn(async (sql: string, ...args: unknown[]) => {
        if (sql.includes('FROM identity."UserTenantMembership" m JOIN identity."User"')) return over.member === false ? [] : [{ membership_id: PLATFORM_MEMBERSHIP }];
        if (sql.includes('FROM identity."UserTenantMembershipRole" mr JOIN identity."Role" r')) return roles.map((key) => ({ key }));
        if (sql.includes('FROM identity."Role" WHERE key = $1')) return [{ id: `role:${String(args[0])}` }];
        if (sql.startsWith('DELETE FROM identity."UserTenantMembershipRole"')) {
          if (over.deleteFails !== undefined) throw over.deleteFails;
          const key = String(args[1]).slice('role:'.length);
          roles = roles.filter((k) => k !== key);
          writes.push(`revoke:${key}`);
          return [{ id: 'mr-1' }];
        }
        throw new Error(`unexpected query ${sql}`);
      }),
      $executeRawUnsafe: vi.fn(async (sql: string, ...args: unknown[]) => {
        if (sql.startsWith('INSERT INTO identity."UserTenantMembershipRole"')) {
          const key = String(args[2]).slice('role:'.length);
          roles.push(key);
          writes.push(`grant:${key}`);
        } else if (sql.startsWith('INSERT INTO identity."AuthorizationVersion"')) writes.push('bump');
        return 1;
      }),
    };
    const s = service();
    const committed: { roles: string[] } = { roles };
    (s.prisma as unknown as { $transaction: unknown }).$transaction = vi.fn(async (fn: (t: unknown) => Promise<unknown>) => {
      const snapshot = [...roles];
      try {
        const out = await fn(tx);
        committed.roles = roles;
        return out;
      } catch (e) {
        roles = snapshot; // rolled back
        throw e;
      }
    });
    return { ...s, tx, writes, rolesNow: () => roles };
  }
  const body = (extra: Record<string, unknown> = {}) => ({
    tenant_id: PLATFORM,
    user_id: USER,
    role_keys: ['finance_admin'],
    expected_role_keys: [],
    change_request_id: CRID,
    actor: { actor_type: 'user', actor_id: ACTOR },
    request_id: 'req-g',
    ...extra,
  });

  it('only commerce, only the platform sentinel tenant, only the CCP-governed operator roles', async () => {
    const g = governed();
    await expect(g.svc.replaceRoles('platform', body() as never)).rejects.toMatchObject({ statusCode: 403 });
    await expect(g.svc.replaceRoles('sign', body() as never)).rejects.toMatchObject({ statusCode: 403 });
    await expect(g.svc.replaceRoles('commerce', body({ tenant_id: TENANT }) as never)).rejects.toMatchObject({ statusCode: 403 });
    await expect(g.svc.replaceRoles('commerce', body({ role_keys: ['super_admin'] }) as never)).rejects.toMatchObject({ statusCode: 403, context: { details: { reason: 'role_change_not_allowed', role_keys: ['super_admin'] } } });
    expect(g.writes).toEqual([]);
  });

  it('a grant applies the difference against the LIVE roles in ONE transaction: the role row, the version bump, the audit row naming the change request', async () => {
    const g = governed({ roles: ['commercial_ops'] });
    await expect(g.svc.replaceRoles('commerce', body() as never)).resolves.toEqual({
      tenant_id: PLATFORM,
      user_id: USER,
      membership_id: PLATFORM_MEMBERSHIP,
      before_role_keys: ['commercial_ops'],
      role_keys: ['commercial_ops', 'finance_admin'],
      changed: true,
    });
    expect(g.writes).toEqual(['grant:finance_admin', 'bump']);
    expect(g.audit.writeEvent).toHaveBeenCalledWith(
      expect.objectContaining({ tenant_id: PLATFORM, event_type: 'identity.tenant_user.role_assigned', actor_type: 'user', actor_id: ACTOR, event_payload: expect.objectContaining({ change_request_id: CRID, added_role_keys: ['finance_admin'], source: 'commerce' }) }),
    );
    // A revoke is the same difference the other way.
    const r = governed({ roles: ['commercial_ops', 'finance_admin'] });
    await expect(r.svc.replaceRoles('commerce', body({ role_keys: [], expected_role_keys: ['finance_admin'] }) as never)).resolves.toMatchObject({ role_keys: ['commercial_ops'], changed: true });
    expect(r.writes).toEqual(['revoke:finance_admin', 'bump']);
  });

  it('idempotent on change_request_id: a replay of an applied change finds nothing to do (changed false, nothing written, no audit)', async () => {
    const g = governed({ roles: ['commercial_ops', 'finance_admin'] });
    await expect(g.svc.replaceRoles('commerce', body() as never)).resolves.toMatchObject({ changed: false, role_keys: ['commercial_ops', 'finance_admin'] });
    expect(g.writes).toEqual([]);
    expect(g.audit.writeEvent).not.toHaveBeenCalled();
  });

  it('dry_run is the precheck: the same writes run, then the transaction is rolled back; the answer says what would change', async () => {
    const g = governed({ roles: ['commercial_ops'] });
    await expect(g.svc.replaceRoles('commerce', body({ dry_run: true }) as never)).resolves.toMatchObject({ changed: true, role_keys: ['commercial_ops', 'finance_admin'], dry_run: true });
    expect(g.writes).toEqual(['grant:finance_admin', 'bump']);
    expect(g.rolesNow()).toEqual(['commercial_ops']);
    expect(g.audit.writeEvent).not.toHaveBeenCalled();
  });

  it('refusals: no active platform membership → 404; the last-effective-platform_owner trigger → 409 TENANT_LAST_OWNER platform_last_owner', async () => {
    const none = governed({ member: false });
    await expect(none.svc.replaceRoles('commerce', body() as never)).rejects.toMatchObject({ statusCode: 404, context: { details: { reason: 'membership_not_found' } } });
    const last = governed({ roles: ['platform_owner'], deleteFails: new Error('platform_last_owner: the platform must keep at least one active platform_owner') });
    const err = await last.svc.replaceRoles('commerce', body({ role_keys: [], expected_role_keys: ['platform_owner'] }) as never).catch((e: unknown) => e);
    expect(err).toMatchObject({ statusCode: 409, code: 'TENANT_LAST_OWNER', context: { details: { reason: 'platform_last_owner' } } });
    expect(last.rolesNow()).toEqual(['platform_owner']);
  });

  it('the tenant mode is unchanged: a body without change_request_id never takes the governed path', async () => {
    const s = service({ roleKeys: ['tenant_admin'] });
    await s.svc.replaceRoles('commerce', replaceBody(['tenant_admin', 'tenant_owner']) as never);
    expect(s.identityService.replaceMembershipRoles).toHaveBeenCalled();
  });
});
