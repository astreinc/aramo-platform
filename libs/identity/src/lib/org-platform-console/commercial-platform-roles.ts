import { v7 as uuidv7 } from 'uuid';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 + PO ruling H2 — the identity side of the CCP
// platform role change, the one-time platform-owner bootstrap and the roster's last-owner flag (moved from
// libs/subscription commercial-role-change.ts / commercial-platform-owner-bootstrap.ts, the SQL unchanged). This is
// org-service's in-process binding of libs/subscription's platform-role port (CommercialPlatformRoles, structurally):
// every call runs on the client it is given — the caller's subscription transaction on org-service's login
// (aramo_org_rw reaches `subscription` + `identity`) — so the role write, its AuthorizationVersion bump (HF-AUTH-1)
// and the subscription records stay ONE transaction. The last-effective-platform_owner trigger (identity migration
// 20261025180000) stays the DB authority for removals.

/** The raw-query surface (a Prisma client or interactive-transaction client). */
export interface PlatformRolesSqlClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

export type PlatformRoleWrite = { ok: true; membership_role_id: string } | { ok: false; reason: 'ROLE_NOT_IN_CATALOG' | 'ROLE_NOT_HELD' };

export interface InProcessCommercialPlatformRoles {
  subject(q: { platform_tenant_id: string; user_id: string; lock: boolean }, tx?: unknown): Promise<{ is_platform_member: boolean; membership_id: string | null; role_keys: string[] }>;
  owners(platform_tenant_id: string, tx?: unknown): Promise<string[]>;
  grant(tx: unknown, q: { platform_tenant_id: string; membership_id: string; user_id: string; role_key: string; id: string }): Promise<PlatformRoleWrite>;
  revoke(tx: unknown, q: { platform_tenant_id: string; membership_id: string; user_id: string; role_key: string }): Promise<PlatformRoleWrite>;
  bootstrapTargets(tx: unknown, q: { email: string; platform_tenant_id: string; role_key: string }): Promise<Array<{ user_id: string; user_active: boolean; membership_active: boolean }>>;
  membershipId(tx: unknown, q: { platform_tenant_id: string; user_id: string }): Promise<string | null>;
}

export const PLATFORM_OWNER_ROLE = 'platform_owner';

async function roleIdOf(c: PlatformRolesSqlClient, role_key: string): Promise<string | null> {
  const rows = await c.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id::text AS id FROM identity."Role" WHERE key = $1 AND is_active`, role_key);
  return rows[0]?.id ?? null;
}

/** HF-AUTH-1: baseline (absent) → 2; present → +1. */
async function bumpAuthorizationVersion(c: PlatformRolesSqlClient, tenant_id: string, principal_id: string): Promise<void> {
  await c.$executeRawUnsafe(
    `INSERT INTO identity."AuthorizationVersion" (id, tenant_id, principal_id, version, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 2, now())
     ON CONFLICT (tenant_id, principal_id) DO UPDATE SET version = identity."AuthorizationVersion".version + 1, updated_at = now()`,
    uuidv7(),
    tenant_id,
    principal_id,
  );
}

/**
 * The in-process platform-role port; each call runs on the client it is given (libs/subscription always passes the
 * caller's transaction or its own client — on org-service's login), else on `fallback` (test support only).
 */
export function inProcessCommercialPlatformRoles(fallback?: PlatformRolesSqlClient): InProcessCommercialPlatformRoles {
  const on = (tx: unknown): PlatformRolesSqlClient => {
    const c = (tx as PlatformRolesSqlClient | undefined) ?? fallback;
    if (c === undefined) throw new Error('the platform-role port needs the caller\'s database client (none was given)');
    return c;
  };
  return {
    subject: async (q, tx) => {
      const c = on(tx);
      const m = await c.$queryRawUnsafe<Array<{ membership_id: string }>>(
        `SELECT m.id::text AS membership_id FROM identity."UserTenantMembership" m JOIN identity."User" u ON u.id = m.user_id AND u.is_active
          WHERE m.user_id = $1::uuid AND m.tenant_id = $2::uuid AND m.is_active${q.lock ? ' FOR UPDATE OF m' : ''}`,
        q.user_id,
        q.platform_tenant_id,
      );
      const membership_id = m[0]?.membership_id ?? null;
      const roles =
        membership_id === null
          ? []
          : await c.$queryRawUnsafe<Array<{ key: string }>>(
              `SELECT r.key FROM identity."UserTenantMembershipRole" mr JOIN identity."Role" r ON r.id = mr.role_id WHERE mr.membership_id = $1::uuid ORDER BY r.key`,
              membership_id,
            );
      return { is_platform_member: membership_id !== null, membership_id, role_keys: roles.map((r) => r.key) };
    },
    owners: async (platform_tenant_id, tx) => {
      const rows = await on(tx).$queryRawUnsafe<Array<{ user_id: string }>>(
        `SELECT DISTINCT m.user_id::text AS user_id
           FROM identity."UserTenantMembershipRole" mr
           JOIN identity."UserTenantMembership" m ON m.id = mr.membership_id AND m.is_active
           JOIN identity."User" u ON u.id = m.user_id AND u.is_active
           JOIN identity."Role" r ON r.id = mr.role_id
          WHERE m.tenant_id = $1::uuid AND r.key = $2
          ORDER BY 1`,
        platform_tenant_id,
        PLATFORM_OWNER_ROLE,
      );
      return rows.map((r) => r.user_id);
    },
    grant: async (tx, q) => {
      const c = on(tx);
      const role_id = await roleIdOf(c, q.role_key);
      if (role_id === null) return { ok: false, reason: 'ROLE_NOT_IN_CATALOG' };
      await c.$executeRawUnsafe(
        `INSERT INTO identity."UserTenantMembershipRole" (id, membership_id, role_id, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, now()) ON CONFLICT (membership_id, role_id) DO NOTHING`,
        q.id,
        q.membership_id,
        role_id,
      );
      await bumpAuthorizationVersion(c, q.platform_tenant_id, q.user_id);
      return { ok: true, membership_role_id: q.id };
    },
    revoke: async (tx, q) => {
      const c = on(tx);
      const role_id = await roleIdOf(c, q.role_key);
      if (role_id === null) return { ok: false, reason: 'ROLE_NOT_IN_CATALOG' };
      const removed = await c.$queryRawUnsafe<Array<{ id: string }>>(
        `DELETE FROM identity."UserTenantMembershipRole" WHERE membership_id = $1::uuid AND role_id = $2::uuid RETURNING id::text AS id`,
        q.membership_id,
        role_id,
      );
      const row = removed[0];
      if (row === undefined) return { ok: false, reason: 'ROLE_NOT_HELD' };
      await bumpAuthorizationVersion(c, q.platform_tenant_id, q.user_id);
      return { ok: true, membership_role_id: row.id };
    },
    bootstrapTargets: (tx, q) =>
      on(tx).$queryRawUnsafe<Array<{ user_id: string; user_active: boolean; membership_active: boolean }>>(
        `SELECT DISTINCT u.id::text AS user_id, u.is_active AS user_active, m.is_active AS membership_active
           FROM identity."User" u
           JOIN identity."UserTenantMembership" m ON m.user_id = u.id
           JOIN identity."UserTenantMembershipRole" mr ON mr.membership_id = m.id
           JOIN identity."Role" r ON r.id = mr.role_id
          WHERE u.email = $1 AND m.tenant_id = $2::uuid AND r.key = $3`,
        q.email,
        q.platform_tenant_id,
        q.role_key,
      ),
    membershipId: async (tx, q) => {
      const rows = await on(tx).$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id::text AS id FROM identity."UserTenantMembership" WHERE user_id = $1::uuid AND tenant_id = $2::uuid`,
        q.user_id,
        q.platform_tenant_id,
      );
      return rows[0]?.id ?? null;
    },
  };
}
