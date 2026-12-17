import { describe, expect, it, vi } from 'vitest';

import {
  ORG_BILLING_REGION_LOCK_CALLER_POLICY_V1,
  ORG_ROLES_REPLACE_CALLER_POLICY_V1,
  ORG_ROLES_REPLACE_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_SIGN_CUSTOM_ROLES_PATH,
  ORG_TENANT_BILLING_REGION_LOCK_PATH,
  OrgCommandRefusedError,
  OrgCommandUnavailableError,
  OrgIdentityCommandsHttpClient,
  orgBillingRegionLockRequestProblem,
  orgRolesReplaceRequestProblem,
  ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1,
  orgS2sBodyDigest,
  orgSignCustomRoleRequestProblem,
  verifyOrgServiceRequest,
  type OrgCommandFetch,
} from '../index.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 — the command contracts' client: every
// command is signed aramo-org-s2s-v2 by the caller with its body bound by body_sha256; the answer is
// validated against its V1 shape; a refusal the person must see is re-raised with org-service's code,
// status and details; everything else fails closed.

const SECRET = 'commands-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000b1';
const USER = '01900000-0000-7000-8000-0000000000b2';
const ENV = { ORG_SERVICE_URL: 'http://org.test', ORG_S2S_KEY_SIGN: SECRET } as NodeJS.ProcessEnv;
const REPLACE = { tenant_id: TENANT, user_id: USER, role_keys: ['tenant_admin', 'tenant_owner'], actor: { actor_type: 'system' as const, actor_id: null }, request_id: 'req-1' };
const RESULT = { tenant_id: TENANT, user_id: USER, membership_id: 'm', before_role_keys: ['tenant_admin'], role_keys: ['tenant_admin', 'tenant_owner'], changed: true };

function respond(status: number, body: unknown): OrgCommandFetch {
  return vi.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }));
}

const client = (f: OrgCommandFetch, env: NodeJS.ProcessEnv = ENV) => new OrgIdentityCommandsHttpClient({ caller: 'sign', fetchFn: f, env });

describe('OrgIdentityCommandsHttpClient', () => {
  it('signs the command as the caller, the body bound by body_sha256', async () => {
    const f = respond(200, RESULT);
    await expect(client(f).replaceRoles(REPLACE)).resolves.toEqual(RESULT);
    const [url, init] = (f as ReturnType<typeof vi.fn>).mock.calls[0] as [string, { method: string; headers: Record<string, string>; body: string }];
    const u = new URL(url);
    expect(u.pathname).toBe(ORG_ROLES_REPLACE_PATH);
    expect(u.searchParams.get(ORG_S2S_BODY_DIGEST_PARAM)).toBe(orgS2sBodyDigest(JSON.parse(init.body)));
    expect(init.headers[ORG_S2S_CALLER_HEADER]).toBe('sign');
    expect(
      verifyOrgServiceRequest({
        method: 'POST',
        path: u.pathname,
        rawQuery: u.search,
        callerHeader: init.headers[ORG_S2S_CALLER_HEADER],
        timestampHeader: init.headers['x-aramo-org-s2s-timestamp'],
        signatureHeader: init.headers['x-aramo-org-s2s-signature'],
        allowedCallers: ['sign'],
        keyFor: () => SECRET,
        nowSec: Math.floor(Date.now() / 1000),
      }),
    ).toEqual({ ok: true, caller: 'sign' });
  });

  it('a refusal the person must see is re-raised with its code, status and details', async () => {
    const f = respond(409, { error: { code: 'SIGN_CUSTOM_ROLE_CONFLICT', message: 'A custom role with this name already exists', request_id: 'r', details: { reason: 'name_taken' } } });
    const err = await client(f).createSignCustomRole({ tenant_id: TENANT, actor_user_id: USER, request_id: 'r', name: 'x', scope_keys: [] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OrgCommandRefusedError);
    expect((err as OrgCommandRefusedError).refusal).toEqual({ status: 409, code: 'SIGN_CUSTOM_ROLE_CONFLICT', message: 'A custom role with this name already exists', details: { reason: 'name_taken' } });
  });

  it.each([
    ['a refused signature (401)', respond(401, { error: { code: 'AUTH_REQUIRED', message: 'x', details: {} } })],
    ['a caller not on the list (403 caller_not_allowed)', respond(403, { error: { code: 'INSUFFICIENT_PERMISSIONS', message: 'x', details: { reason: 'caller_not_allowed' } } })],
    ['a 5xx', respond(503, { error: { code: 'ORG_SERVICE_UNAVAILABLE', message: 'x', details: {} } })],
    ['a malformed answer', respond(200, { tenant_id: TENANT })],
    ['an answer for another tenant', respond(200, { ...RESULT, tenant_id: '01900000-0000-7000-8000-0000000000ff' })],
    ['an unreachable org-service', vi.fn(async () => { throw new Error('ECONNREFUSED'); }) as OrgCommandFetch],
  ])('fails closed on %s', async (_label, f) => {
    await expect(client(f).replaceRoles(REPLACE)).rejects.toBeInstanceOf(OrgCommandUnavailableError);
  });

  it('an unset caller key fails closed before any call', async () => {
    const f = respond(200, RESULT);
    await expect(client(f, { ORG_SERVICE_URL: 'http://org.test' } as NodeJS.ProcessEnv).replaceRoles(REPLACE)).rejects.toMatchObject({ reason: 'not_configured' });
    expect(f).not.toHaveBeenCalled();
  });

  it('the custom-role reads carry the tenant in the signed query and must answer that tenant', async () => {
    const f = respond(200, { tenant_id: TENANT, roles: [] });
    await expect(client(f).signCustomRoles({ tenant_id: TENANT })).resolves.toEqual({ tenant_id: TENANT, roles: [] });
    const [url] = (f as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
    expect(new URL(url).pathname).toBe(ORG_SIGN_CUSTOM_ROLES_PATH);
    expect(new URL(url).searchParams.get('tenant_id')).toBe(TENANT);
  });

  it('billing-region lock: signed with the body bound by body_sha256; the answer must be the V1 result of that tenant', async () => {
    const req = { tenant_id: TENANT, region: 'US', request_id: 'req-lock' };
    const f = respond(200, { tenant_id: TENANT, region: 'US', changed: true });
    await expect(client(f).lockBillingRegion(req)).resolves.toEqual({ tenant_id: TENANT, region: 'US', changed: true });
    const [url, init] = (f as ReturnType<typeof vi.fn>).mock.calls[0] as [string, { method: string; body: string }];
    expect(new URL(url).pathname).toBe(ORG_TENANT_BILLING_REGION_LOCK_PATH);
    expect(init.method).toBe('POST');
    expect(new URL(url).searchParams.get(ORG_S2S_BODY_DIGEST_PARAM)).toBe(orgS2sBodyDigest(JSON.parse(init.body)));
    await expect(client(respond(200, { tenant_id: '01900000-0000-7000-8000-0000000000ff', region: 'US', changed: true })).lockBillingRegion(req)).rejects.toBeInstanceOf(OrgCommandUnavailableError);
    await expect(client(respond(200, { tenant_id: TENANT, region: 'US' })).lockBillingRegion(req)).rejects.toBeInstanceOf(OrgCommandUnavailableError);
  });
});

describe('the command body checks and the caller policy', () => {
  it('roles/replace: exactly its keys; a user actor needs an id, a system actor none', () => {
    expect(orgRolesReplaceRequestProblem(REPLACE)).toBeNull();
    expect(orgRolesReplaceRequestProblem({ ...REPLACE, actor: { actor_type: 'user', actor_id: USER } })).toBeNull();
    expect(orgRolesReplaceRequestProblem({ ...REPLACE, actor: { actor_type: 'system', actor_id: USER } })).toBe('actor');
    expect(orgRolesReplaceRequestProblem({ ...REPLACE, role_keys: ['a', 'a'] })).toBe('role_keys');
    expect(orgRolesReplaceRequestProblem({ ...REPLACE, owner_role_authority: 'platform' })).toBe('owner_role_authority');
    expect(orgRolesReplaceRequestProblem({ ...REPLACE, tenant_id: 'x' })).toBe('tenant_id');
  });

  it('roles/replace governed platform mode (COMMERCE-OWNER-1 S4d): change_request_id and expected_role_keys travel together; dry_run only with them; the commerce platform policy is the 6 CCP-governed operator roles', () => {
    const CRID = '01900000-0000-7000-8000-0000000000b9';
    const governed = { ...REPLACE, role_keys: ['finance_admin'], expected_role_keys: [], change_request_id: CRID };
    expect(orgRolesReplaceRequestProblem(governed)).toBeNull();
    expect(orgRolesReplaceRequestProblem({ ...governed, dry_run: true })).toBeNull();
    expect(orgRolesReplaceRequestProblem({ ...governed, role_keys: [], expected_role_keys: ['finance_admin'] })).toBeNull();
    expect(orgRolesReplaceRequestProblem({ ...governed, change_request_id: 'x' })).toBe('change_request_id');
    expect(orgRolesReplaceRequestProblem({ ...REPLACE, change_request_id: CRID })).toBe('expected_role_keys');
    expect(orgRolesReplaceRequestProblem({ ...REPLACE, expected_role_keys: [] })).toBe('change_request_id');
    expect(orgRolesReplaceRequestProblem({ ...REPLACE, dry_run: true })).toBe('dry_run');
    expect(orgRolesReplaceRequestProblem({ ...governed, dry_run: 'yes' })).toBe('dry_run');
    expect(orgRolesReplaceRequestProblem({ ...governed, expected_role_keys: ['a', 'a'] })).toBe('expected_role_keys');
    expect(ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1).toEqual({
      commerce: {
        may_add: ['platform_owner', 'finance_admin', 'commercial_ops', 'catalog_manager', 'support_admin', 'read_only_auditor'],
        may_remove: ['platform_owner', 'finance_admin', 'commercial_ops', 'catalog_manager', 'support_admin', 'read_only_auditor'],
      },
    });
  });

  it('custom roles: never a scopes field (the actor\'s scopes are org-service\'s to resolve)', () => {
    const base = { tenant_id: TENANT, actor_user_id: USER, request_id: 'r' };
    expect(orgSignCustomRoleRequestProblem('create', { ...base, name: 'x', scope_keys: [] })).toBeNull();
    expect(orgSignCustomRoleRequestProblem('create', { ...base, name: 'x', scope_keys: [], scopes: [] })).toBe('scopes');
    expect(orgSignCustomRoleRequestProblem('assign', { ...base, custom_role_id: 'c' })).toBe('user_id');
    expect(orgSignCustomRoleRequestProblem('delete', { ...base, custom_role_id: 'c', user_id: USER })).toBe('user_id');
  });

  it('version 1: commerce (the subscribing-owner activation, moved from sign by COMMERCE-OWNER-1 S4a) may add tenant_owner to an organization authority holder, nothing else; platform (S3b, the operator invite reconcile) any role with the platform authority and the seat check', () => {
    expect(ORG_ROLES_REPLACE_CALLER_POLICY_V1).toEqual({
      commerce: { may_add: ['tenant_owner'], may_remove: [], requires_any_held: ['tenant_owner', 'tenant_admin'], owner_role_authority: 'system' },
      platform: { may_add: ['*'], may_remove: ['*'], requires_any_held: [], owner_role_authority: 'platform', seat_guard: true, allows_inactive_member: true },
    });
    expect(Object.keys(ORG_ROLES_REPLACE_CALLER_POLICY_V1).sort()).toEqual(['commerce', 'platform']);
  });

  it('billing-region lock: exactly { tenant_id, region, request_id }, an upper-case alpha-2 region; version 1 lets commerce (moved from sign by COMMERCE-OWNER-1 S4a) hold a tenant to US or IN only', () => {
    const ok = { tenant_id: TENANT, region: 'IN', request_id: 'r' };
    expect(orgBillingRegionLockRequestProblem(ok)).toBeNull();
    expect(orgBillingRegionLockRequestProblem({ ...ok, region: 'us' })).toBe('region');
    expect(orgBillingRegionLockRequestProblem({ ...ok, region: 'USA' })).toBe('region');
    expect(orgBillingRegionLockRequestProblem({ ...ok, tenant_id: 'x' })).toBe('tenant_id');
    expect(orgBillingRegionLockRequestProblem({ ...ok, extra: 1 })).toBe('extra');
    expect(orgBillingRegionLockRequestProblem({ tenant_id: TENANT, region: 'US' })).toBe('request_id');
    expect(ORG_BILLING_REGION_LOCK_CALLER_POLICY_V1).toEqual({ commerce: { regions: ['US', 'IN'] } });
  });
});
