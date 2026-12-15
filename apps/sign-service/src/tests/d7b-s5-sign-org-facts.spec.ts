import { describe, expect, it, vi } from 'vitest';

import { InterimInProcessSignVerifiedEmailAdapter } from '../app/org-directory/interim-sign-verified-email.adapter.js';
import { SignOrgFactsAdapter } from '../app/org-directory/sign-org-facts.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — sign-service's bindings of libs/sign's
// ports: SignOrgFactsAdapter over org-service's contracts (R-3 users/by-id, users/batch, tenants/by-id; R-6
// tenants/legal-holds, users/lifecycle) and the INTERIM verified-email adapter (merge dependency).

const T = '01900000-0000-7000-8000-0000000000c1';
const U = '01900000-0000-7000-8000-0000000000c2';
const V = '01900000-0000-7000-8000-0000000000c3';

function adapter(over: { tenant?: unknown; user?: unknown; users?: unknown; holds?: string[]; lifecycle?: unknown } = {}) {
  const directory = {
    tenant: vi.fn(async () => (over.tenant === undefined ? { legal_hold: true } : over.tenant)),
    user: vi.fn(async () => (over.user === undefined ? { user_id: U, tenant_id: T, email: 'a@b.test', is_active: true, deactivated_at: null } : over.user)),
    users: vi.fn(async () => over.users ?? [{ user_id: U, tenant_id: T, email: 'a@b.test', is_active: false, deactivated_at: '2026-01-01T00:00:00.000Z' }]),
  };
  const retention = {
    tenantsUnderLegalHold: vi.fn(async () => over.holds ?? [T]),
    usersLifecycle: vi.fn(async () => over.lifecycle ?? [{ tenant_id: T, user_id: U, tenant_closed: true, membership_inactive: false, user_inactive: true }]),
  };
  return { a: new SignOrgFactsAdapter(directory as never, retention as never), directory, retention };
}

describe('SignOrgFactsAdapter (org-service contracts, caller sign)', () => {
  it('legal hold: tenants/by-id legal_hold; an unknown tenant (404 → null) is not held', async () => {
    expect(await adapter().a.tenantUnderLegalHold(T)).toBe(true);
    expect(await adapter({ tenant: { legal_hold: false } }).a.tenantUnderLegalHold(T)).toBe(false);
    expect(await adapter({ tenant: null }).a.tenantUnderLegalHold(T)).toBe(false);
    expect(await adapter({ holds: [T, V] }).a.tenantsUnderLegalHold()).toEqual([T, V]);
  });

  it('activeUserEmail: users/by-id under the given tenant; inactive, deactivated or unknown ⇒ null', async () => {
    const ok = adapter();
    expect(await ok.a.activeUserEmail({ tenant_id: T, user_id: U })).toBe('a@b.test');
    expect(ok.directory.user).toHaveBeenCalledWith({ tenant_id: T, user_id: U });
    expect(await adapter({ user: null }).a.activeUserEmail({ tenant_id: T, user_id: U })).toBeNull();
    expect(await adapter({ user: { user_id: U, tenant_id: T, email: 'a@b.test', is_active: false, deactivated_at: null } }).a.activeUserEmail({ tenant_id: T, user_id: U })).toBeNull();
    expect(await adapter({ user: { user_id: U, tenant_id: T, email: 'a@b.test', is_active: true, deactivated_at: '2026-01-01T00:00:00.000Z' } }).a.activeUserEmail({ tenant_id: T, user_id: U })).toBeNull();
  });

  it('userEmails: one users/batch read (any account state, as the join it replaces); non-uuid ids never sent', async () => {
    const x = adapter();
    expect(await x.a.userEmails({ tenant_id: T, user_ids: [U, 'service:ats'] })).toEqual([{ user_id: U, email: 'a@b.test' }]);
    expect(x.directory.users).toHaveBeenCalledWith({ tenant_id: T, user_ids: [U] });
    const none = adapter();
    expect(await none.a.userEmails({ tenant_id: T, user_ids: ['x'] })).toEqual([]);
    expect(none.directory.users).not.toHaveBeenCalled();
  });

  it('convenienceLifecycle: users/lifecycle at the instant, mapped to the E-1 triggers; no pairs ⇒ no read', async () => {
    const x = adapter();
    const at = new Date('2026-12-14T10:00:00.000Z');
    expect(await x.a.convenienceLifecycle(at, [{ tenant_id: T, user_id: U }])).toEqual([{ tenant_id: T, user_id: U, organization_closed: true, user_removed: false, user_deactivated: true }]);
    expect(x.retention.usersLifecycle).toHaveBeenCalledWith({ as_of: at, pairs: [{ tenant_id: T, user_id: U }] });
    const none = adapter();
    expect(await none.a.convenienceLifecycle(at, [])).toEqual([]);
    expect(none.retention.usersLifecycle).not.toHaveBeenCalled();
  });

  it('an org-service failure propagates (fail closed, never "not held")', async () => {
    const directory = { tenant: vi.fn(async () => Promise.reject(Object.assign(new Error('x'), { code: 'ORG_SERVICE_UNAVAILABLE' }))) };
    await expect(new SignOrgFactsAdapter(directory as never, {} as never).tenantUnderLegalHold(T)).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE' });
  });
});

describe('InterimInProcessSignVerifiedEmailAdapter (merge dependency: auth link read + D-5 signup read)', () => {
  it('verifiedUserByEmail: normalized email; both proofs in the one statement; exactly one qualifying user', async () => {
    const query = vi.fn(async () => [{ user_id: U, tenant_id: T }]);
    const a = new InterimInProcessSignVerifiedEmailAdapter({ $queryRawUnsafe: query } as never);
    expect(await a.verifiedUserByEmail(' Pat@Example.TEST ')).toEqual({ user_id: U, tenant_id: T });
    const [sql, email] = query.mock.calls[0] as unknown as [string, string];
    expect(email).toBe('pat@example.test');
    expect(sql).toContain('ExternalIdentity');
    expect(sql).toContain('PersonalSignupRequest');
    expect(sql).toContain('email_verified_at IS NOT NULL');
    expect(sql).toContain('LIMIT 2');
  });

  it('verifiedUserByEmail: none, more than one, a user without a tenant, or an empty email ⇒ null', async () => {
    for (const rows of [[], [{ user_id: U, tenant_id: T }, { user_id: V, tenant_id: T }], [{ user_id: U, tenant_id: null }]]) {
      expect(await new InterimInProcessSignVerifiedEmailAdapter({ $queryRawUnsafe: vi.fn(async () => rows) } as never).verifiedUserByEmail('a@b.test')).toBeNull();
    }
    const query = vi.fn(async () => []);
    expect(await new InterimInProcessSignVerifiedEmailAdapter({ $queryRawUnsafe: query } as never).verifiedUserByEmail('  ')).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it('verifiedEmailProof: the earliest qualifying link of the active user; none ⇒ null', async () => {
    const proven_at = new Date('2026-02-01T00:00:00.000Z');
    const a = new InterimInProcessSignVerifiedEmailAdapter({ $queryRawUnsafe: vi.fn(async () => [{ email: 'pat@example.test', proven_at }]) } as never);
    expect(await a.verifiedEmailProof(U)).toEqual({ email: 'pat@example.test', proven_at });
    expect(await new InterimInProcessSignVerifiedEmailAdapter({ $queryRawUnsafe: vi.fn(async () => []) } as never).verifiedEmailProof(U)).toBeNull();
  });
});
