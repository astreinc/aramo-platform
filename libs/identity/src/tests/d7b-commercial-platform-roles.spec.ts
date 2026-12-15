import { describe, expect, it, vi } from 'vitest';

import { inProcessCommercialPlatformRoles, type PlatformRolesSqlClient } from '../lib/org-platform-console/commercial-platform-roles.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 + PO ruling H2 — org-service's in-process
// platform-role port runs every statement on the client it is GIVEN (the caller's subscription transaction), so the
// role write, its AuthorizationVersion bump and the subscription records commit or roll back together.

const T = '01900000-0000-7000-8000-000000000100';
const U = '01900000-0000-7000-8000-0000000fa001';
const M = '01900000-0000-7000-8000-0000000fa002';
const R = '01900000-0000-7000-8000-0000000fa003';
const ID = '01900000-0000-7000-8000-0000000fa004';

function txClient(answers: { role?: string | null; deleted?: string | null; membership?: string | null; roleKeys?: string[] } = {}) {
  const sql: string[] = [];
  const c: PlatformRolesSqlClient & { sql: string[] } = {
    sql,
    $queryRawUnsafe: vi.fn(async (q: string) => {
      sql.push(q);
      if (q.includes('FROM identity."Role" WHERE key')) return answers.role === null ? [] : [{ id: answers.role ?? R }];
      if (q.startsWith('DELETE')) return answers.deleted === null ? [] : [{ id: answers.deleted ?? ID }];
      if (q.includes('AS membership_id')) return answers.membership === null ? [] : [{ membership_id: answers.membership ?? M }];
      if (q.includes('SELECT r.key')) return (answers.roleKeys ?? []).map((key) => ({ key }));
      return [];
    }) as PlatformRolesSqlClient['$queryRawUnsafe'],
    $executeRawUnsafe: vi.fn(async (q: string) => {
      sql.push(q);
      return 1;
    }),
  };
  return c;
}

describe('D-7(b) R-6 — the in-process platform-role port (org-service)', () => {
  it('needs the caller client: none given and no fallback ⇒ refused', async () => {
    await expect(inProcessCommercialPlatformRoles().owners(T)).rejects.toThrow(/caller's database client/);
  });

  it('grant: inserts on the given transaction and bumps AuthorizationVersion there', async () => {
    const tx = txClient();
    const out = await inProcessCommercialPlatformRoles().grant(tx, { platform_tenant_id: T, membership_id: M, user_id: U, role_key: 'platform_owner', id: ID });
    expect(out).toEqual({ ok: true, membership_role_id: ID });
    expect(tx.sql.some((q) => q.startsWith('INSERT INTO identity."UserTenantMembershipRole"'))).toBe(true);
    expect(tx.sql.some((q) => q.startsWith('INSERT INTO identity."AuthorizationVersion"'))).toBe(true);
  });

  it('grant: a role not in the catalog writes nothing', async () => {
    const tx = txClient({ role: null });
    expect(await inProcessCommercialPlatformRoles().grant(tx, { platform_tenant_id: T, membership_id: M, user_id: U, role_key: 'nope', id: ID })).toEqual({ ok: false, reason: 'ROLE_NOT_IN_CATALOG' });
    expect(tx.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('revoke: deletes and bumps; a role not held is ROLE_NOT_HELD with no bump', async () => {
    const ok = txClient();
    expect(await inProcessCommercialPlatformRoles().revoke(ok, { platform_tenant_id: T, membership_id: M, user_id: U, role_key: 'super_admin' })).toEqual({ ok: true, membership_role_id: ID });
    expect(ok.$executeRawUnsafe).toHaveBeenCalledTimes(1);
    const none = txClient({ deleted: null });
    expect(await inProcessCommercialPlatformRoles().revoke(none, { platform_tenant_id: T, membership_id: M, user_id: U, role_key: 'super_admin' })).toEqual({ ok: false, reason: 'ROLE_NOT_HELD' });
    expect(none.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('subject: FOR UPDATE of the membership when locked; the role keys of that membership', async () => {
    const tx = txClient({ roleKeys: ['platform_owner', 'super_admin'] });
    expect(await inProcessCommercialPlatformRoles().subject({ platform_tenant_id: T, user_id: U, lock: true }, tx)).toEqual({ is_platform_member: true, membership_id: M, role_keys: ['platform_owner', 'super_admin'] });
    expect(tx.sql[0]).toContain('FOR UPDATE OF m');
    const none = txClient({ membership: null });
    expect(await inProcessCommercialPlatformRoles().subject({ platform_tenant_id: T, user_id: U, lock: false }, none)).toEqual({ is_platform_member: false, membership_id: null, role_keys: [] });
  });
});
