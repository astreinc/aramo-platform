import { describe, expect, it, vi } from 'vitest';

import { OrgVerifiedEmailService } from '../lib/org-sign-in/org-verified-email.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED S4b part 2 — PO ruling 2026-12-15 (the
// verified-email lookup). The semantics equal the former single statement exactly: the active, not-deactivated
// accounts whose email equals the normalized one (the account read); proven = a Personal signup request with a
// verified email (org-service's own evidence) OR a federated link proving the email (auth-service's
// email-matches); exactly ONE proven account, else no match; an account without a tenant is no match.

const T = '01900000-0000-7000-8000-0000000000d1';
const A = '01900000-0000-7000-8000-0000000000a1';
const B = '01900000-0000-7000-8000-0000000000b1';

type Account = { user_id: string; tenant_id: string | null; signup_verified: boolean };

function build(accounts: Account[], linked: string[] = []) {
  const repo = { verifiedEmailAccounts: vi.fn(async () => accounts) };
  const links = { emailMatches: vi.fn(async (q: { user_ids: string[] }) => ({ user_ids: q.user_ids.filter((u) => linked.includes(u)) })) };
  return { svc: new OrgVerifiedEmailService(repo as never, links), repo, links };
}

describe('OrgVerifiedEmailService — the ONE account that owns and has proven an email', () => {
  it('a federated link proves it: the one match with its tenant; the email is normalized', async () => {
    const x = build([{ user_id: A, tenant_id: T, signup_verified: false }], [A]);
    expect(await x.svc.verifiedUserByEmail(' Pat@Example.TEST ', 'r')).toEqual({ match: { user_id: A, tenant_id: T } });
    expect(x.repo.verifiedEmailAccounts).toHaveBeenCalledWith('pat@example.test');
    expect(x.links.emailMatches).toHaveBeenCalledWith({ user_ids: [A], email: 'pat@example.test', request_id: 'r' });
  });

  it('a verified Personal signup proves it without asking auth-service', async () => {
    const x = build([{ user_id: A, tenant_id: T, signup_verified: true }]);
    expect(await x.svc.verifiedUserByEmail('pat@example.test', 'r')).toEqual({ match: { user_id: A, tenant_id: T } });
    expect(x.links.emailMatches).not.toHaveBeenCalled();
  });

  it('unverified ⇒ null (an account owns the email but nothing proves it)', async () => {
    expect(await build([{ user_id: A, tenant_id: T, signup_verified: false }], []).svc.verifiedUserByEmail('pat@example.test', 'r')).toEqual({ match: null });
  });

  it('two accounts share the email ⇒ null when both are proven (by either evidence)', async () => {
    expect(await build([{ user_id: A, tenant_id: T, signup_verified: false }, { user_id: B, tenant_id: T, signup_verified: false }], [A, B]).svc.verifiedUserByEmail('pat@example.test', 'r')).toEqual({ match: null });
    expect(await build([{ user_id: A, tenant_id: T, signup_verified: true }, { user_id: B, tenant_id: T, signup_verified: false }], [B]).svc.verifiedUserByEmail('pat@example.test', 'r')).toEqual({ match: null });
    const both = build([{ user_id: A, tenant_id: T, signup_verified: true }, { user_id: B, tenant_id: T, signup_verified: true }]);
    expect(await both.svc.verifiedUserByEmail('pat@example.test', 'r')).toEqual({ match: null });
    expect(both.links.emailMatches).not.toHaveBeenCalled();
  });

  it('two accounts share the email but only one is proven ⇒ that one (as the former statement counted proven rows)', async () => {
    expect(await build([{ user_id: A, tenant_id: T, signup_verified: false }, { user_id: B, tenant_id: T, signup_verified: false }], [B]).svc.verifiedUserByEmail('pat@example.test', 'r')).toEqual({ match: { user_id: B, tenant_id: T } });
  });

  it('a proven account without a tenant ⇒ null; no account or an empty email ⇒ null without asking anyone', async () => {
    expect(await build([{ user_id: A, tenant_id: null, signup_verified: true }]).svc.verifiedUserByEmail('pat@example.test', 'r')).toEqual({ match: null });
    const none = build([]);
    expect(await none.svc.verifiedUserByEmail('pat@example.test', 'r')).toEqual({ match: null });
    expect(none.links.emailMatches).not.toHaveBeenCalled();
    const empty = build([{ user_id: A, tenant_id: T, signup_verified: true }]);
    expect(await empty.svc.verifiedUserByEmail('   ', 'r')).toEqual({ match: null });
    expect(empty.repo.verifiedEmailAccounts).not.toHaveBeenCalled();
  });

  it('auth-service is asked in chunks of at most 20 ids; an auth-service failure propagates (the route answers 503)', async () => {
    const many: Account[] = Array.from({ length: 45 }, (_, i) => ({ user_id: `01900000-0000-7000-8000-${String(i).padStart(12, '0')}`, tenant_id: T, signup_verified: false }));
    const x = build(many, []);
    expect(await x.svc.verifiedUserByEmail('pat@example.test', 'r')).toEqual({ match: null });
    expect(x.links.emailMatches.mock.calls.map((c) => (c[0] as { user_ids: string[] }).user_ids.length)).toEqual([20, 20, 5]);
    const down = new OrgVerifiedEmailService({ verifiedEmailAccounts: vi.fn(async () => [{ user_id: A, tenant_id: T, signup_verified: false }]) } as never, { emailMatches: vi.fn(async () => Promise.reject(new Error('auth down'))) });
    await expect(down.verifiedUserByEmail('pat@example.test', 'r')).rejects.toThrow('auth down');
    const unbound = new OrgVerifiedEmailService({ verifiedEmailAccounts: vi.fn(async () => [{ user_id: A, tenant_id: T, signup_verified: false }]) } as never);
    await expect(unbound.verifiedUserByEmail('pat@example.test', 'r')).rejects.toThrow(/VERIFIED_EMAIL_SIGN_IN_LINKS/);
  });
});
