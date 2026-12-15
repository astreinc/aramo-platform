import { describe, expect, it, vi } from 'vitest';

import {
  ORG_COMMERCIAL_ROLE_CHANGE_APPLY_PATH,
  ORG_INVITATION_REJECT_CROSS_TENANT_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_TENANT_PROVISION_PATH,
  OrgCommandRefusedError,
  OrgCommandUnavailableError,
  OrgPlatformCommandsHttpClient,
  orgCommercialRoleChangeApplyRequestProblem,
  orgS2sBodyDigest,
  orgTenantDeactivateRequestProblem,
  orgTenantLifecycleRequestProblem,
  orgTenantProvisionRequestProblem,
  orgUserCreateRequestProblem,
  verifyOrgServiceRequest,
  type OrgCommandFetch,
} from '../index.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) + PO ruling H2 — the operator
// console's command client: signed aramo-org-s2s-v2 as `platform` (ORG_S2S_KEY_PLATFORM), never retried, the
// answer validated against its V1 shape, an operator-visible refusal re-raised, everything else fails closed.

const SECRET = 'platform-commands-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000e1';
const ACTOR = '01900000-0000-7000-8000-0000000000e2';
const OWNER = '01900000-0000-7000-8000-0000000000e3';
const CR = '01900000-0000-7000-8000-0000000000e4';
const ENV = { ORG_SERVICE_URL: 'http://org.test', ORG_S2S_KEY_PLATFORM: SECRET } as NodeJS.ProcessEnv;

const PROVISION = {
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
};
const PROVISIONED = { tenant_id: TENANT, kind: 'BUSINESS', owner_user_id: OWNER, membership_id: 'mem-1' };
const APPLY = { change_request_id: CR, actor: { user_id: ACTOR, actor_kind: 'user' }, correlation_id: 'corr-1', request_id: 'req-2' };

function respond(status: number, body: unknown): OrgCommandFetch {
  return vi.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }));
}

const client = (f: OrgCommandFetch, env: NodeJS.ProcessEnv = ENV) => new OrgPlatformCommandsHttpClient({ fetchFn: f, env });

describe('OrgPlatformCommandsHttpClient', () => {
  it('signs every command as `platform`, the body bound by body_sha256', async () => {
    const f = respond(200, PROVISIONED);
    await expect(client(f).provisionTenant(PROVISION)).resolves.toEqual(PROVISIONED);
    const [url, init] = (f as ReturnType<typeof vi.fn>).mock.calls[0] as [string, { method: string; headers: Record<string, string>; body: string }];
    const u = new URL(url);
    expect(u.pathname).toBe(ORG_TENANT_PROVISION_PATH);
    expect(u.searchParams.get(ORG_S2S_BODY_DIGEST_PARAM)).toBe(orgS2sBodyDigest(JSON.parse(init.body)));
    expect(init.headers[ORG_S2S_CALLER_HEADER]).toBe('platform');
    expect(
      verifyOrgServiceRequest({
        method: 'POST',
        path: u.pathname,
        rawQuery: u.search,
        callerHeader: init.headers[ORG_S2S_CALLER_HEADER],
        timestampHeader: init.headers['x-aramo-org-s2s-timestamp'],
        signatureHeader: init.headers['x-aramo-org-s2s-signature'],
        allowedCallers: ['platform'],
        keyFor: () => SECRET,
        nowSec: Math.floor(Date.now() / 1000),
      }),
    ).toEqual({ ok: true, caller: 'platform' });
  });

  it('H2: the role-change answer is the apply outcome; an answer for another request fails closed', async () => {
    const answer = { change_request_id: CR, applied: false, state: 'APPROVED', reason: 'PLATFORM_LAST_OWNER', detail: {} };
    const f = respond(200, answer);
    await expect(client(f).applyCommercialRoleChange(APPLY)).resolves.toEqual(answer);
    expect(new URL((f as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string).pathname).toBe(ORG_COMMERCIAL_ROLE_CHANGE_APPLY_PATH);
    await expect(client(respond(200, { ...answer, change_request_id: TENANT })).applyCommercialRoleChange(APPLY)).rejects.toBeInstanceOf(OrgCommandUnavailableError);
  });

  it('an operator-visible refusal is re-raised with its code, status and details', async () => {
    const f = respond(409, { error: { code: 'TENANT_SUBDOMAIN_UNAVAILABLE', message: 'This address is taken', request_id: 'r', details: { reason: 'subdomain_taken' } } });
    const err = await client(f).provisionTenant(PROVISION).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OrgCommandRefusedError);
    expect((err as OrgCommandRefusedError).refusal).toEqual({ status: 409, code: 'TENANT_SUBDOMAIN_UNAVAILABLE', message: 'This address is taken', details: { reason: 'subdomain_taken' } });
  });

  it('the cross-tenant refusal command always answers its 409; a 2xx is not a valid answer', async () => {
    const body = { tenant_id: TENANT, email: 'x@other.test', actor_user_id: ACTOR, request_id: 'r' };
    const refused = respond(409, { error: { code: 'EMAIL_UNAVAILABLE', message: 'This email address is not available for invitation', request_id: 'r', details: {} } });
    await expect(client(refused).rejectCrossTenantInvitation(body)).rejects.toBeInstanceOf(OrgCommandRefusedError);
    expect(new URL((refused as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string).pathname).toBe(ORG_INVITATION_REJECT_CROSS_TENANT_PATH);
    await expect(client(respond(200, {})).rejectCrossTenantInvitation(body)).rejects.toBeInstanceOf(OrgCommandUnavailableError);
  });

  it.each([
    ['a refused signature (401)', respond(401, { error: { code: 'AUTH_REQUIRED', message: 'x', details: {} } })],
    ['a caller not on the list (403 caller_not_allowed)', respond(403, { error: { code: 'INSUFFICIENT_PERMISSIONS', message: 'x', details: { reason: 'caller_not_allowed' } } })],
    ['a 5xx', respond(503, { error: { code: 'ORG_SERVICE_UNAVAILABLE', message: 'x', details: {} } })],
    ['a malformed answer', respond(200, { tenant_id: TENANT })],
    ['an unreachable org-service', vi.fn(async () => { throw new Error('ECONNREFUSED'); }) as OrgCommandFetch],
  ])('fails closed on %s', async (_label, f) => {
    await expect(client(f).provisionTenant(PROVISION)).rejects.toBeInstanceOf(OrgCommandUnavailableError);
  });

  it('an answer for another tenant fails closed (tenant-scoped commands)', async () => {
    const f = respond(200, { tenant_id: '01900000-0000-7000-8000-0000000000ff', deactivated: true });
    await expect(client(f).deactivateTenant({ tenant_id: TENANT, reason: 'entitlement_grant_failed', actor_user_id: ACTOR, request_id: 'r' })).rejects.toBeInstanceOf(OrgCommandUnavailableError);
  });

  it('an unset ORG_S2S_KEY_PLATFORM fails closed before any call', async () => {
    const f = respond(200, PROVISIONED);
    await expect(client(f, { ORG_SERVICE_URL: 'http://org.test' } as NodeJS.ProcessEnv).provisionTenant(PROVISION)).rejects.toBeInstanceOf(OrgCommandUnavailableError);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('the V1 body checks (exact keys)', () => {
  it('accept the client shapes and refuse an unknown or bad key', () => {
    expect(orgTenantProvisionRequestProblem(PROVISION)).toBeNull();
    expect(orgTenantProvisionRequestProblem({ ...PROVISION, extra: true })).toBe('extra');
    expect(orgCommercialRoleChangeApplyRequestProblem(APPLY)).toBeNull();
    expect(orgCommercialRoleChangeApplyRequestProblem({ ...APPLY, actor: { user_id: ACTOR, actor_kind: 'user', scopes: ['x'] } })).toBe('actor');
    expect(orgTenantDeactivateRequestProblem({ tenant_id: TENANT, reason: 'operator_whim', actor_user_id: ACTOR, request_id: 'r' })).toBe('reason');
    expect(
      orgTenantLifecycleRequestProblem({ tenant_id: TENANT, to: 'DELETED', reason_code: null, reason_text: null, retention_policy_code: null, close_at: null, actor_user_id: ACTOR, request_id: 'r' }),
    ).toBe('to');
    expect(
      orgUserCreateRequestProblem({ tenant_id: TENANT, email: 'n@acme.test', display_name: null, provider_subject: 's', role_keys: ['Bad Key'], pool: 'tenant', actor_user_id: ACTOR, request_id: 'r' }),
    ).toBe('role_keys');
  });
});
