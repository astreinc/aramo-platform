import type { CommercialOrgDirectory, CommercialTenantFacts } from '../../lib/commercial/commercial-org-directory.port.js';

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
