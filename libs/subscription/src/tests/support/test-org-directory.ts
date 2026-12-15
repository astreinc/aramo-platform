import type { CommercialOrgDirectory, CommercialPlatformRoles, CommercialTenantFacts } from '../../lib/commercial/commercial-org-directory.port.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 + R-7.
//
// In production the CCP services read organization facts through COMMERCIAL_ORG_DIRECTORY, bound by the hosting app
// (platform-admin: org-service's operator-console contract; org-service: its own reads). The gated specs here seed an
// identity database and build the services by hand, so they bind the port to THIS: the same answers org-service gives
// for the same rows, read in-process with raw SQL (a test may read the seeded identity rows; libs/subscription's
// production code never does). libs/subscription cannot import @aramo/identity (an nx edge), so the operator-roster
// query is restated from libs/identity readOperatorRoster (org-platform-console-reads.service.ts) — keep in step.
// Interim: the S7 shared contract fake (directive R-8) replaces it.

interface RawClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

/**
 * R-6 — the platform-role port as org-service binds it in-process (libs/identity commercial-platform-roles.ts,
 * restated here for the same nx reason — keep in step): every call on the client it is given, else `client`.
 */
export function testPlatformRoles(client: RawClient): CommercialPlatformRoles {
  const on = (tx: unknown): RawClient => (tx as RawClient | undefined) ?? client;
  const roleIdOf = async (c: RawClient, key: string) =>
    (await c.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id::text AS id FROM identity."Role" WHERE key = $1 AND is_active`, key))[0]?.id ?? null;
  const bump = (c: RawClient, tenant_id: string, principal_id: string) =>
    c.$executeRawUnsafe(
      `INSERT INTO identity."AuthorizationVersion" (id, tenant_id, principal_id, version, updated_at) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 2, now())
       ON CONFLICT (tenant_id, principal_id) DO UPDATE SET version = identity."AuthorizationVersion".version + 1, updated_at = now()`,
      tenant_id,
      principal_id,
    );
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
      const roles = membership_id === null ? [] : await c.$queryRawUnsafe<Array<{ key: string }>>(`SELECT r.key FROM identity."UserTenantMembershipRole" mr JOIN identity."Role" r ON r.id = mr.role_id WHERE mr.membership_id = $1::uuid ORDER BY r.key`, membership_id);
      return { is_platform_member: membership_id !== null, membership_id, role_keys: roles.map((r) => r.key) };
    },
    owners: async (platform_tenant_id, tx) =>
      (
        await on(tx).$queryRawUnsafe<Array<{ user_id: string }>>(
          `SELECT DISTINCT m.user_id::text AS user_id FROM identity."UserTenantMembershipRole" mr
             JOIN identity."UserTenantMembership" m ON m.id = mr.membership_id AND m.is_active
             JOIN identity."User" u ON u.id = m.user_id AND u.is_active
             JOIN identity."Role" r ON r.id = mr.role_id
            WHERE m.tenant_id = $1::uuid AND r.key = 'platform_owner' ORDER BY 1`,
          platform_tenant_id,
        )
      ).map((r) => r.user_id),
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
      await bump(c, q.platform_tenant_id, q.user_id);
      return { ok: true, membership_role_id: q.id };
    },
    revoke: async (tx, q) => {
      const c = on(tx);
      const role_id = await roleIdOf(c, q.role_key);
      if (role_id === null) return { ok: false, reason: 'ROLE_NOT_IN_CATALOG' };
      const row = (await c.$queryRawUnsafe<Array<{ id: string }>>(`DELETE FROM identity."UserTenantMembershipRole" WHERE membership_id = $1::uuid AND role_id = $2::uuid RETURNING id::text AS id`, q.membership_id, role_id))[0];
      if (row === undefined) return { ok: false, reason: 'ROLE_NOT_HELD' };
      await bump(c, q.platform_tenant_id, q.user_id);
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
    membershipId: async (tx, q) =>
      (await on(tx).$queryRawUnsafe<Array<{ id: string }>>(`SELECT id::text AS id FROM identity."UserTenantMembership" WHERE user_id = $1::uuid AND tenant_id = $2::uuid`, q.user_id, q.platform_tenant_id))[0]?.id ?? null,
  };
}

const ROSTER_SQL = `
SELECT m.user_id::text AS user_id, r.key AS role_key, s.key AS scope_key
  FROM identity."UserTenantMembership" m
  JOIN identity."User" u ON u.id = m.user_id AND u.is_active
  JOIN identity."UserTenantMembershipRole" mr ON mr.membership_id = m.id
  JOIN identity."Role" r ON r.id = mr.role_id AND r.is_active
  LEFT JOIN identity."RoleScope" rs ON rs.role_id = r.id
  LEFT JOIN identity."Scope" s ON s.id = rs.scope_id
 WHERE m.tenant_id = $1::uuid AND m.is_active AND m.site_id IS NULL`;

export function testOrgDirectory(client: RawClient): CommercialOrgDirectory {
  return {
    tenants: async (ids) => {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return new Map();
      const rows = await client.$queryRawUnsafe<CommercialTenantFacts[]>(
        `SELECT id::text AS tenant_id, name, slug, kind::text AS kind, status::text AS status FROM identity."Tenant" WHERE id = ANY($1::uuid[])`,
        unique,
      );
      return new Map(rows.map((r) => [r.tenant_id, r]));
    },
    users: async (ids) => {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return new Map();
      const rows = await client.$queryRawUnsafe<Array<{ user_id: string; email: string; display_name: string | null }>>(
        `SELECT id::text AS user_id, email, display_name FROM identity."User" WHERE id = ANY($1::uuid[])`,
        unique,
      );
      return new Map(rows.map((r) => [r.user_id, r]));
    },
    operators: async (q, tx) => {
      const c = (tx as RawClient | undefined) ?? client;
      const params: unknown[] = [q.platform_tenant_id];
      let sql = ROSTER_SQL;
      if (q.user_ids !== null) {
        if (q.user_ids.length === 0) return [];
        params.push([...q.user_ids]);
        sql += ` AND m.user_id = ANY($2::uuid[])`;
      }
      if (q.lock) sql += ` FOR SHARE OF m, mr`;
      const rows = await c.$queryRawUnsafe<Array<{ user_id: string; role_key: string; scope_key: string | null }>>(sql, ...params);
      const byUser = new Map<string, { roles: Set<string>; scopes: Set<string> }>();
      for (const row of rows) {
        const e = byUser.get(row.user_id) ?? { roles: new Set<string>(), scopes: new Set<string>() };
        e.roles.add(row.role_key);
        if (row.scope_key !== null) e.scopes.add(row.scope_key);
        byUser.set(row.user_id, e);
      }
      return [...byUser.keys()].sort().map((user_id) => {
        const e = byUser.get(user_id) as { roles: Set<string>; scopes: Set<string> };
        return { user_id, role_keys: [...e.roles].sort(), scope_keys: [...e.scopes].sort() };
      });
    },
    platformRoles: testPlatformRoles(client),
  };
}

/** A fixed directory for unit specs (no database): the tenants given, no users, no operators. */
export function fixedOrgDirectory(tenants: CommercialTenantFacts[] = []): CommercialOrgDirectory {
  const byId = new Map(tenants.map((t) => [t.tenant_id, t]));
  return {
    tenants: async (ids) => new Map(ids.filter((id) => byId.has(id)).map((id) => [id, byId.get(id) as CommercialTenantFacts])),
    users: async () => new Map(),
    operators: async () => [],
  };
}
