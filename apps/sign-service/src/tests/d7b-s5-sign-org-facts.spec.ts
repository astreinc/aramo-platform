import { describe, expect, it, vi } from 'vitest';

import { ContractSignVerifiedEmailAdapter } from '../app/org-directory/sign-verified-email.adapter.js';
import { SignOrgFactsAdapter } from '../app/org-directory/sign-org-facts.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — sign-service's bindings of libs/sign's
// ports: SignOrgFactsAdapter over org-service's contracts (R-3 users/by-id, users/batch, tenants/by-id; R-6
// tenants/legal-holds, users/lifecycle) and, S4b part 2 (PO ruling 2026-12-15: the verified-email lookup), the
// verified-email adapter over org-service's users/verified-by-email + users/by-id and auth-service's email-proof.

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

function verifiedAdapter(over: { match?: unknown; matchError?: Error; user?: unknown; proven_at?: string | null } = {}) {
  const verified = {
    verifiedUserByEmail: vi.fn(async () => {
      if (over.matchError !== undefined) throw over.matchError;
      return { match: over.match === undefined ? { user_id: U, tenant_id: T } : over.match };
    }),
  };
  const org = { user: vi.fn(async () => (over.user === undefined ? { user_id: U, tenant_id: T, email: ' Pat@Example.TEST ', is_active: true, deactivated_at: null } : over.user)) };
  const links = { emailProof: vi.fn(async (q: { user_id: string }) => ({ user_id: q.user_id, proven_at: over.proven_at === undefined ? '2026-02-01T00:00:00.000Z' : over.proven_at })) };
  return { a: new ContractSignVerifiedEmailAdapter(verified as never, org as never, links as never), verified, org, links };
}

describe('ContractSignVerifiedEmailAdapter (S4b part 2 — org users/verified-by-email + auth email-proof)', () => {
  it('verifiedUserByEmail: the normalized email goes to org-service; its match is the answer', async () => {
    const x = verifiedAdapter();
    expect(await x.a.verifiedUserByEmail(' Pat@Example.TEST ')).toEqual({ user_id: U, tenant_id: T });
    expect(x.verified.verifiedUserByEmail).toHaveBeenCalledWith({ email: 'pat@example.test', request_id: expect.stringMatching(/^sign-verified-email-/) });
    expect(await verifiedAdapter({ match: null }).a.verifiedUserByEmail('a@b.test')).toBeNull();
  });

  it('verifiedUserByEmail: an empty email is never sent; an org-service failure is no match (fail closed: no offer — S4B2-DV-3)', async () => {
    const empty = verifiedAdapter();
    expect(await empty.a.verifiedUserByEmail('  ')).toBeNull();
    expect(empty.verified.verifiedUserByEmail).not.toHaveBeenCalled();
    expect(await verifiedAdapter({ matchError: Object.assign(new Error('down'), { code: 'ORG_SERVICE_UNAVAILABLE' }) }).a.verifiedUserByEmail('a@b.test')).toBeNull();
  });

  it('verifiedEmailProof: the active account email (users/by-id under its tenant), proven by auth-service', async () => {
    const x = verifiedAdapter();
    expect(await x.a.verifiedEmailProof(U, T)).toEqual({ email: 'pat@example.test', proven_at: new Date('2026-02-01T00:00:00.000Z') });
    expect(x.org.user).toHaveBeenCalledWith({ tenant_id: T, user_id: U }, expect.any(String));
    expect(x.links.emailProof).toHaveBeenCalledWith({ user_id: U, email: 'pat@example.test', request_id: expect.any(String) });
  });

  it('verifiedEmailProof: unknown, inactive or deactivated user, or no proving link ⇒ null (auth never asked for a non-active user)', async () => {
    for (const user of [null, { user_id: U, tenant_id: T, email: 'a@b.test', is_active: false, deactivated_at: null }, { user_id: U, tenant_id: T, email: 'a@b.test', is_active: true, deactivated_at: '2026-01-01T00:00:00.000Z' }]) {
      const x = verifiedAdapter({ user });
      expect(await x.a.verifiedEmailProof(U, T)).toBeNull();
      expect(x.links.emailProof).not.toHaveBeenCalled();
    }
    expect(await verifiedAdapter({ proven_at: null }).a.verifiedEmailProof(U, T)).toBeNull();
  });
});
