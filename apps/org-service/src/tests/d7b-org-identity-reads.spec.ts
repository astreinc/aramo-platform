import type { ExecutionContext } from '@nestjs/common';
import {
  ORG_ACCOUNT_HOLDERS_PATH,
  ORG_ME_PATH,
  ORG_MEMBERSHIP_PATH,
  ORG_S2S_CALLER_HEADER,
  ORG_TEAMS_PATH,
  ORG_TENANT_BY_ID_PATH,
  ORG_TENANT_BY_SLUG_PATH,
  ORG_TENANT_SEATS_PATH,
  ORG_TENANT_STATUS_PATH,
  ORG_TENANT_USERS_PATH,
  ORG_USER_BY_EMAIL_PATH,
  ORG_USER_BY_ID_PATH,
  ORG_USERS_BATCH_PATH,
  ORG_VISIBILITY_PATH,
  buildOrgDirectoryGet,
  buildOrgUsersBatchRequest,
  orgS2sBodyDigest,
  orgS2sRouteCallers,
} from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  OrgAccountHoldersController,
  OrgMeController,
  OrgMembershipController,
  OrgTeamsController,
  OrgTenantByIdController,
  OrgTenantBySlugController,
  OrgTenantSeatsController,
  OrgTenantUsersController,
  OrgUserByEmailController,
  OrgUserByIdController,
  OrgUsersBatchController,
  OrgVisibilityController,
} from '../app/directory/org-identity-reads.controller.js';
import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — org-service's read contracts: every
// parameter validated (400), nothing on record 404, the tenant taken from the signed query (or the batch
// body bound by body_sha256), and each route signed aramo-org-s2s-v2 for exactly its callers.

const SAVED = { ...process.env };
const SECRET = 'org-s2s-reads-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000e1';
const USER = '01900000-0000-7000-8000-0000000000e2';
const OTHER = '01900000-0000-7000-8000-0000000000e3';

beforeEach(() => {
  for (const k of ['ORG_S2S_KEY_ATS', 'ORG_S2S_KEY_AUTH', 'ORG_S2S_KEY_DOCUMENTS', 'ORG_S2S_KEY_PLATFORM', 'ORG_S2S_KEY_SIGN', 'ORG_S2S_KEY_COMMERCE']) process.env[k] = SECRET;
});
afterEach(() => {
  process.env = { ...SAVED };
});

const USER_ROW = { user_id: USER, tenant_id: TENANT, email: 'a@example.test', display_name: 'A', is_active: true, deactivated_at: null };

function reads(over: Record<string, unknown> = {}) {
  return {
    user: vi.fn(async () => USER_ROW),
    users: vi.fn(async () => [USER_ROW]),
    userByEmail: vi.fn(async () => ({ user_id: USER, is_active: true })),
    tenant: vi.fn(async () => ({ tenant_id: TENANT })),
    tenantBySlug: vi.fn(async () => ({ tenant_id: TENANT, slug: 'acme' })),
    membership: vi.fn(async () => ({ membership_id: OTHER })),
    tenantUsers: vi.fn(async () => ({ tenant_id: TENANT, items: [], next_cursor: null })),
    seats: vi.fn(async () => ({ tenant_id: TENANT, product: 'sign', used: 2 })),
    visibility: vi.fn(async () => ({ tenant_id: TENANT, principal_id: USER, report_user_ids: [], team_ids: [] })),
    teams: vi.fn(async () => ({ tenant_id: TENANT, teams: [] })),
    me: vi.fn(async () => ({ tenant_id: TENANT, principal_id: USER, me: null, products: { tenant_id: TENANT, products: [] } })),
    accountHolders: vi.fn(async () => ({ items: [], next_after_user_id: null })),
    ...over,
  };
}

describe('the read controllers', () => {
  it('users/by-id: 400 on a bad id, 404 when not of the tenant, the row otherwise', async () => {
    const r = reads();
    const ctl = new OrgUserByIdController(r as never);
    await expect(ctl.read('x', USER, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'tenant_id' } } });
    await expect(ctl.read(TENANT, undefined, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'user_id' } } });
    await expect(ctl.read(TENANT, USER, 'r')).resolves.toEqual(USER_ROW);
    expect(r.user).toHaveBeenCalledWith({ tenant_id: TENANT, user_id: USER });
    const none = new OrgUserByIdController(reads({ user: vi.fn(async () => null) }) as never);
    await expect(none.read(TENANT, USER, 'r')).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404, context: { details: { reason: 'user_not_found' } } });
  });

  it('users/batch: the body is bound by body_sha256; ≤ 200 uuids; the tenant comes from the signed body', async () => {
    const r = reads();
    const ctl = new OrgUsersBatchController(r as never);
    const body = { tenant_id: TENANT, user_ids: [USER, OTHER] };
    await expect(ctl.read(body, orgS2sBodyDigest(body), 'r')).resolves.toEqual({ tenant_id: TENANT, users: [USER_ROW] });
    expect(r.users).toHaveBeenCalledWith(body);
    await expect(ctl.read(body, undefined, 'r')).rejects.toMatchObject({ statusCode: 400 });
    await expect(ctl.read({ ...body, tenant_id: OTHER }, orgS2sBodyDigest(body), 'r')).rejects.toMatchObject({ code: 'AUTH_REQUIRED', statusCode: 401 });
    const tooMany = { tenant_id: TENANT, user_ids: Array.from({ length: 201 }, () => USER) };
    await expect(ctl.read(tooMany, orgS2sBodyDigest(tooMany), 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'user_ids' } } });
    const extra = { ...body, scopes: [] };
    await expect(ctl.read(extra, orgS2sBodyDigest(extra), 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'scopes' } } });
  });

  it('users/by-email: a plausible email and a tenant; 404 when none; DV-4 narrowed — { user_id, is_active } only', async () => {
    const ctl = new OrgUserByEmailController(reads() as never);
    await expect(ctl.read(TENANT, 'no-at-sign', 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'email' } } });
    await expect(ctl.read(TENANT, 'a@example.test', 'r')).resolves.toEqual({ user_id: USER, is_active: true });
    await expect(new OrgUserByEmailController(reads({ userByEmail: vi.fn(async () => null) }) as never).read(TENANT, 'a@example.test', 'r')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('tenants by id and by slug; memberships; 404 reasons', async () => {
    await expect(new OrgTenantByIdController(reads({ tenant: vi.fn(async () => null) }) as never).read(TENANT, 'r')).rejects.toMatchObject({ statusCode: 404, context: { details: { reason: 'tenant_not_found' } } });
    await expect(new OrgTenantBySlugController(reads() as never).read('Not A Slug', 'r')).rejects.toMatchObject({ statusCode: 400 });
    await expect(new OrgTenantBySlugController(reads() as never).read('acme', 'r')).resolves.toMatchObject({ slug: 'acme' });
    await expect(new OrgMembershipController(reads({ membership: vi.fn(async () => null) }) as never).read(TENANT, USER, 'r')).rejects.toMatchObject({ statusCode: 404, context: { details: { reason: 'membership_not_found' } } });
  });

  it('tenants/users: limit 1..500 (default 500); a cursor that is not ours is 400', async () => {
    const r = reads();
    const ctl = new OrgTenantUsersController(r as never);
    await ctl.read(TENANT, undefined, undefined, 'r');
    expect(r.tenantUsers).toHaveBeenLastCalledWith({ tenant_id: TENANT, cursor: null, limit: 500 });
    await ctl.read(TENANT, Buffer.from('o:500').toString('base64url'), '50', 'r');
    expect(r.tenantUsers).toHaveBeenLastCalledWith({ tenant_id: TENANT, cursor: Buffer.from('o:500').toString('base64url'), limit: 50 });
    await expect(ctl.read(TENANT, undefined, '0', 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'limit' } } });
    await expect(ctl.read(TENANT, undefined, '501', 'r')).rejects.toMatchObject({ statusCode: 400 });
    await expect(ctl.read(TENANT, 'garbage', undefined, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'cursor' } } });
  });

  it('seats (product sign only), visibility (depth 1..10, default 3), teams, me, account holders', async () => {
    const r = reads();
    await expect(new OrgTenantSeatsController(r as never).read(TENANT, 'ats', 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'product' } } });
    await expect(new OrgTenantSeatsController(r as never).read(TENANT, 'sign', 'r')).resolves.toMatchObject({ used: 2 });
    await new OrgVisibilityController(r as never).read(TENANT, USER, undefined, 'r');
    expect(r.visibility).toHaveBeenLastCalledWith({ tenant_id: TENANT, principal_id: USER, max_depth: 3 });
    await expect(new OrgVisibilityController(r as never).read(TENANT, USER, '11', 'r')).rejects.toMatchObject({ statusCode: 400 });
    await expect(new OrgTeamsController(r as never).read('x', 'r')).rejects.toMatchObject({ statusCode: 400 });
    await expect(new OrgMeController(r as never).read(TENANT, 'x', 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'principal_id' } } });
    await expect(new OrgAccountHoldersController(r as never).read('SOME', undefined, undefined, 'r')).rejects.toMatchObject({ statusCode: 400 });
    await new OrgAccountHoldersController(r as never).read('PERSONAL', USER, '10', 'r');
    expect(r.accountHolders).toHaveBeenLastCalledWith({ audience: 'PERSONAL', after_user_id: USER, limit: 10 });
  });
});

function ctx(r: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => r }) } as unknown as ExecutionContext;
}

function asRequest(r: { url: string; method: string; headers: Record<string, string> }): Record<string, unknown> {
  const u = new URL(r.url);
  return { method: r.method, originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers: r.headers, requestId: 'r' };
}

describe('the read routes are signed with aramo-org-s2s-v2 for exactly their callers', () => {
  const guard = new OrgS2sRequestGuard();
  const now = (): number => Math.floor(Date.now() / 1000);
  const ROUTES: Array<[string, readonly string[]]> = [
    [ORG_USER_BY_ID_PATH, ['ats', 'sign', 'commerce']],
    [ORG_USERS_BATCH_PATH, ['ats', 'sign']],
    [ORG_USER_BY_EMAIL_PATH, ['sign']],
    [ORG_TENANT_BY_ID_PATH, ['ats', 'sign', 'commerce']],
    [ORG_TENANT_BY_SLUG_PATH, ['ats']],
    [ORG_MEMBERSHIP_PATH, ['ats', 'sign', 'documents', 'commerce']],
    [ORG_TENANT_USERS_PATH, ['ats', 'sign', 'commerce']],
    // COMMERCE-OWNER-1 S4a — the Sign seats in use are read by the billing flows, now in commerce-service.
    [ORG_TENANT_SEATS_PATH, ['commerce']],
    [ORG_VISIBILITY_PATH, ['ats']],
    [ORG_TEAMS_PATH, ['ats']],
    [ORG_ME_PATH, ['ats']],
    [ORG_ACCOUNT_HOLDERS_PATH, ['platform']],
    [ORG_TENANT_STATUS_PATH, ['documents', 'ats']],
  ];

  it.each(ROUTES)('%s lists %j; a listed caller passes, every other product is 403', (path, callers) => {
    expect(orgS2sRouteCallers(path)).toEqual(callers);
    for (const caller of ['ats', 'auth', 'documents', 'platform', 'sign', 'commerce'] as const) {
      const r =
        path === ORG_USERS_BATCH_PATH
          ? asRequest(buildOrgUsersBatchRequest({ baseUrl: 'http://org-service:3005', request: { tenant_id: TENANT, user_ids: [USER] }, caller, secret: SECRET, nowSec: now() }))
          : asRequest(buildOrgDirectoryGet({ baseUrl: 'http://org-service:3005', path, query: { tenant_id: TENANT }, caller, secret: SECRET, nowSec: now() }));
      if (callers.includes(caller)) expect(guard.canActivate(ctx(r))).toBe(true);
      else expect(() => guard.canActivate(ctx(r))).toThrow(expect.objectContaining({ statusCode: 403 }));
    }
  });

  it('the requested tenant is signed: re-pointing the query at another tenant ⇒ 401', () => {
    const r = asRequest(buildOrgDirectoryGet({ baseUrl: 'http://org-service:3005', path: ORG_TENANT_BY_ID_PATH, query: { tenant_id: TENANT }, caller: 'sign', secret: SECRET, nowSec: now() }));
    const moved = { ...r, originalUrl: `${ORG_TENANT_BY_ID_PATH}?tenant_id=${OTHER}`, url: `${ORG_TENANT_BY_ID_PATH}?tenant_id=${OTHER}` };
    expect(() => guard.canActivate(ctx(moved))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
    const asOrg = { ...r, headers: { ...(r['headers'] as Record<string, string>), [ORG_S2S_CALLER_HEADER]: 'org' } };
    expect(() => guard.canActivate(ctx(asOrg))).toThrow(expect.objectContaining({ statusCode: 403 }));
  });
});
