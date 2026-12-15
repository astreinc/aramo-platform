import { describe, expect, it } from 'vitest';

import {
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH,
  ORG_USERS_VERIFIED_BY_EMAIL_PATH,
  OrgSignInDirectoryHttpClient,
  OrgVerifiedEmailHttpClient,
  OrgVerifiedEmailUnavailableError,
  isOrgSignInLinkAttachPolicyV1,
  isOrgVerifiedByEmailV1,
  orgS2sBodyDigest,
  orgSignInLinkAttachPolicyRequestProblem,
  orgVerifiedByEmailRequestProblem,
} from '../index.js';

// D-7(b) S4b part 2 — the two new org contracts: users/verified-by-email (caller sign; PO ruling 2026-12-15, the
// verified-email lookup) and sign-in/link-attach-policy (caller auth).

const U = '01900000-0000-7000-8000-0000000000f1';
const T = '01900000-0000-7000-8000-0000000000f2';
type Res = { ok: boolean; status: number; json(): Promise<unknown> };
const answer = (b: unknown, status = 200) => async (): Promise<Res> => ({ ok: status < 300, status, json: async () => b });

describe('users/verified-by-email', () => {
  it('request: exactly { email, request_id }; a blank email or another key is refused', () => {
    expect(orgVerifiedByEmailRequestProblem({ email: 'a@b.c', request_id: 'r' })).toBeNull();
    expect(orgVerifiedByEmailRequestProblem({ email: 'a@b.c', request_id: 'r', tenant_id: T })).toBe('tenant_id');
    expect(orgVerifiedByEmailRequestProblem({ email: '  ', request_id: 'r' })).toBe('email');
    expect(orgVerifiedByEmailRequestProblem({ email: 'a@b.c' })).toBe('request_id');
  });

  it('answer: { match: { user_id, tenant_id } | null } and nothing else', () => {
    expect(isOrgVerifiedByEmailV1({ match: null })).toBe(true);
    expect(isOrgVerifiedByEmailV1({ match: { user_id: U, tenant_id: T } })).toBe(true);
    expect(isOrgVerifiedByEmailV1({ match: { user_id: U, tenant_id: T, email: 'a@b.c' } })).toBe(false);
    expect(isOrgVerifiedByEmailV1({ match: null, is_active: true })).toBe(false);
    expect(isOrgVerifiedByEmailV1({ match: { user_id: U, tenant_id: null } })).toBe(false);
  });

  it('client: a signed POST as sign with the body digest; fails closed on no key, non-2xx or a malformed answer', async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined;
    const ok = new OrgVerifiedEmailHttpClient({
      env: { ORG_S2S_KEY_SIGN: 'k', ORG_SERVICE_URL: 'http://org:1' } as NodeJS.ProcessEnv,
      fetchFn: async (url, init) => {
        seen = { url, headers: init.headers as Record<string, string> };
        return { ok: true, status: 200, json: async () => ({ match: { user_id: U, tenant_id: T } }) };
      },
    });
    const req = { email: 'a@b.c', request_id: 'r' };
    expect(await ok.verifiedUserByEmail(req)).toEqual({ match: { user_id: U, tenant_id: T } });
    expect(seen?.url).toBe(`http://org:1${ORG_USERS_VERIFIED_BY_EMAIL_PATH}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(req)}`);
    expect(seen?.headers[ORG_S2S_CALLER_HEADER]).toBe('sign');
    await expect(new OrgVerifiedEmailHttpClient({ env: {} as NodeJS.ProcessEnv, fetchFn: answer({ match: null }) }).verifiedUserByEmail(req)).rejects.toBeInstanceOf(OrgVerifiedEmailUnavailableError);
    const env = { ORG_S2S_KEY_SIGN: 'k' } as NodeJS.ProcessEnv;
    await expect(new OrgVerifiedEmailHttpClient({ env, fetchFn: answer({}, 503) }).verifiedUserByEmail(req)).rejects.toBeInstanceOf(OrgVerifiedEmailUnavailableError);
    await expect(new OrgVerifiedEmailHttpClient({ env, fetchFn: answer({ match: 'x' }) }).verifiedUserByEmail(req)).rejects.toBeInstanceOf(OrgVerifiedEmailUnavailableError);
  });
});

describe('sign-in/link-attach-policy', () => {
  it('request and answer shapes', () => {
    expect(orgSignInLinkAttachPolicyRequestProblem({ user_id: U, idp: 'google', request_id: 'r' })).toBeNull();
    expect(orgSignInLinkAttachPolicyRequestProblem({ user_id: U, idp: 'google', request_id: 'r', tenant_id: T })).toBe('tenant_id');
    expect(orgSignInLinkAttachPolicyRequestProblem({ user_id: 'x', idp: 'google', request_id: 'r' })).toBe('user_id');
    expect(isOrgSignInLinkAttachPolicyV1({ user_id: U, active: true, account_email: null, idp_permitted: false })).toBe(true);
    expect(isOrgSignInLinkAttachPolicyV1({ user_id: U, active: true, account_email: null })).toBe(false);
  });

  it('client: a signed POST as auth; another user in the answer fails closed', async () => {
    const env = { ORG_S2S_KEY_AUTH: 'k', ORG_SERVICE_URL: 'http://org:1' } as NodeJS.ProcessEnv;
    let url = '';
    const c = new OrgSignInDirectoryHttpClient({
      env,
      fetchFn: async (u) => {
        url = u;
        return { ok: true, status: 200, json: async () => ({ user_id: U, active: true, account_email: 'a@b.c', idp_permitted: true }) };
      },
    });
    expect(await c.linkAttachPolicy({ user_id: U, idp: 'google', request_id: 'r' })).toEqual({ user_id: U, active: true, account_email: 'a@b.c', idp_permitted: true });
    expect(url.startsWith(`http://org:1${ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH}?`)).toBe(true);
    const other = new OrgSignInDirectoryHttpClient({ env, fetchFn: answer({ user_id: T, active: true, account_email: null, idp_permitted: true }) });
    await expect(other.linkAttachPolicy({ user_id: U, idp: 'google', request_id: 'r' })).rejects.toBeTruthy();
  });
});
