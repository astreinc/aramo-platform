import { inProcessCommercialPlatformRoles, type InProcessCommercialPlatformRoles, type PlatformRolesSqlClient } from './commercial-platform-roles.js';
import { readOperatorRoster, type OperatorRosterClient } from './org-platform-console-reads.service.js';

// TEST SUPPORT ONLY (org-service's own specs) — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-8.
// The owner reads its own identity tables; consumer specs use the shared contract fake in @aramo/common.

/**
 * TEST SUPPORT ONLY — the commercial organization directory (libs/subscription COMMERCIAL_ORG_DIRECTORY, structurally)
 * read in-process from a seeded identity database: what org-service answers for the same rows. For specs that build
 * the CCP services by hand (no Nest graph); the operator roster runs inside the caller's transaction when one is
 * given, FOR SHARE when `lock` (org-service's in-process binding).
 */
export function sqlCommercialOrgDirectory(client: OperatorRosterClient & PlatformRolesSqlClient): {
  tenants(ids: readonly string[]): Promise<Map<string, { tenant_id: string; name: string; slug: string | null; kind: string; status: string }>>;
  users(ids: readonly string[]): Promise<Map<string, { user_id: string; email: string; display_name: string | null }>>;
  operators(q: { platform_tenant_id: string; user_ids: readonly string[] | null; lock: boolean }, tx?: unknown): Promise<Array<{ user_id: string; role_keys: string[]; scope_keys: string[] }>>;
  platformRoles: InProcessCommercialPlatformRoles;
} {
  return {
    tenants: async (ids) => {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return new Map();
      const rows = await client.$queryRawUnsafe<Array<{ tenant_id: string; name: string; slug: string | null; kind: string; status: string }>>(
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
    operators: (q, tx) => readOperatorRoster((tx as OperatorRosterClient | undefined) ?? client, q.platform_tenant_id, q.user_ids, q.lock),
    // R-6 — the platform-role port as org-service binds it in-process (the same production implementation).
    platformRoles: inProcessCommercialPlatformRoles(client),
  };
}
