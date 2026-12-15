import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH,
  ORG_SIGN_IN_MINT_PATH,
  ORG_SIGN_IN_USER_BY_EMAIL_PATH,
  OrgSignInDirectoryHttpClient,
  OrgSignInUnavailableError,
  isOrgSignInIdpDecisionV1,
  isOrgSignInMintV1,
  orgActivateAcceptedRequestProblem,
  orgSignInIdpPolicyRequestProblem,
  orgTenantStatusTransitionRequestProblem,
  ORG_S2S_CALLER_HEADER,
  orgS2sBodyDigest,
  type OrgSignInFetch,
} from '../index.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 — the sign-in contract client: signed as
// `auth`, every answer shape-checked, a read's 404 is null, anything else fails closed.

const USER = '01900000-0000-7000-8000-0000000000e1';
const TENANT = '01900000-0000-7000-8000-0000000000e2';
const ENV = { ORG_S2S_KEY_AUTH: 'k', ORG_SERVICE_URL: 'http://org:3005' } as NodeJS.ProcessEnv;

function client(answer: { status: number; body?: unknown } | 'throws' | 'timeout', calls: { url: string; headers: Record<string, string>; body?: string }[] = []) {
  const fetchFn: OrgSignInFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) });
    if (answer === 'throws') throw new Error('ECONNREFUSED');
    if (answer === 'timeout') throw Object.assign(new Error('t'), { name: 'TimeoutError' });
    return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body };
  };
  const failures: string[] = [];
  return { c: new OrgSignInDirectoryHttpClient({ fetchFn, env: ENV, onFailure: (w, r) => failures.push(`${w}:${r}`) }), calls, failures };
}

afterEach(() => vi.restoreAllMocks());

describe('OrgSignInDirectoryHttpClient', () => {
  it('signs as auth; a read answers the validated shape; 404 is null', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const { c } = client({ status: 200, body: { user_id: USER, email: 'a@b.c', is_active: true } }, calls);
    await expect(c.userByEmail('a@b.c')).resolves.toEqual({ user_id: USER, email: 'a@b.c', is_active: true });
    expect(calls[0]?.url).toBe(`http://org:3005${ORG_SIGN_IN_USER_BY_EMAIL_PATH}?email=a%40b.c`);
    expect(calls[0]?.headers[ORG_S2S_CALLER_HEADER]).toBe('auth');
    await expect(client({ status: 404, body: {} }).c.userById(USER)).resolves.toBeNull();
  });

  it('mint: the answer must name the asked tenant and user', async () => {
    const ok = { status: 'ok', tenant_id: TENANT, user_id: USER, site_id: null, scopes: ['a'], authz_version: 3 };
    await expect(client({ status: 200, body: ok }).c.mint({ tenant_id: TENANT, user_id: USER, consumer: 'sign' })).resolves.toEqual(ok);
    await expect(client({ status: 200, body: { ...ok, tenant_id: USER } }).c.mint({ tenant_id: TENANT, user_id: USER, consumer: 'sign' })).rejects.toBeInstanceOf(OrgSignInUnavailableError);
    const calls: { url: string; headers: Record<string, string> }[] = [];
    await client({ status: 200, body: ok }, calls).c.mint({ tenant_id: TENANT, user_id: USER, consumer: 'sign' });
    expect(calls[0]?.url.startsWith(`http://org:3005${ORG_SIGN_IN_MINT_PATH}?`)).toBe(true);
  });

  it('a command binds its body by body_sha256', async () => {
    const calls: { url: string; headers: Record<string, string>; body?: string }[] = [];
    const body = { user_id: USER, request_id: 'r1' };
    await expect(client({ status: 200, body: { user_id: USER, activated: 1 } }, calls).c.activateAccepted(body)).resolves.toEqual({ user_id: USER, activated: 1 });
    expect(calls[0]?.url).toBe(`http://org:3005${ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH}?body_sha256=${orgS2sBodyDigest(body)}`);
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual(body);
  });

  it('fails closed: no key, unreachable, timeout, a 5xx, a command 404, a malformed answer', async () => {
    await expect(new OrgSignInDirectoryHttpClient({ env: {} as NodeJS.ProcessEnv }).userById(USER)).rejects.toMatchObject({ reason: 'not_configured', statusCode: 503 });
    await expect(client('throws').c.userById(USER)).rejects.toMatchObject({ reason: 'org_unreachable' });
    await expect(client('timeout').c.userById(USER)).rejects.toMatchObject({ reason: 'timeout' });
    await expect(client({ status: 503, body: {} }).c.tenantsOfUser(USER)).rejects.toMatchObject({ reason: 'status_503' });
    await expect(client({ status: 404, body: {} }).c.activateAccepted({ user_id: USER, request_id: 'r' })).rejects.toMatchObject({ reason: 'status_404' });
    await expect(client({ status: 200, body: { ok: 'yes' } }).c.idpPolicy({ user_id: USER, tenant_id: null, idp: null, linking: true, recorded_idps: [], has_unrecorded_link: false, request_id: 'r' })).rejects.toMatchObject({ reason: 'org_malformed' });
  });
});

describe('shape and body checks', () => {
  it('answers', () => {
    expect(isOrgSignInMintV1({ status: 'not_entitled', tenant_id: TENANT, user_id: USER })).toBe(true);
    expect(isOrgSignInMintV1({ status: 'ok', tenant_id: TENANT, user_id: USER, site_id: null, scopes: [], authz_version: 1.5 })).toBe(false);
    expect(isOrgSignInIdpDecisionV1({ ok: false, reason: 'idp_identity_conflict' })).toBe(true);
    expect(isOrgSignInIdpDecisionV1({ ok: false, reason: 'other' })).toBe(false);
  });

  it('command bodies: unknown keys and bad fields are named', () => {
    const idp = { user_id: USER, tenant_id: null, idp: 'google', linking: true, recorded_idps: [], has_unrecorded_link: false, request_id: 'r' };
    expect(orgSignInIdpPolicyRequestProblem(idp)).toBeNull();
    expect(orgSignInIdpPolicyRequestProblem({ ...idp, tenant_id: 'x' })).toBe('tenant_id');
    expect(orgSignInIdpPolicyRequestProblem({ ...idp, recorded_idps: [1] })).toBe('recorded_idps');
    expect(orgSignInIdpPolicyRequestProblem({ ...idp, scopes: [] })).toBe('scopes');
    expect(orgActivateAcceptedRequestProblem({ user_id: USER, request_id: '' })).toBe('request_id');
    expect(orgTenantStatusTransitionRequestProblem({ tenant_id: TENANT, user_id: USER, to: 'ACTIVE', source: 'owner_first_session', request_id: 'r' })).toBeNull();
    expect(orgTenantStatusTransitionRequestProblem({ tenant_id: TENANT, user_id: USER, to: 'ACTIVE', source: 'owner_first_session', request_id: 'r', actor_id: USER })).toBe('actor_id');
  });
});
