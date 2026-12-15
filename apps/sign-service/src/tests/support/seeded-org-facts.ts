import type { SignConvenienceLifecycle, SignOrgFactsPort, SignTenantUser } from '@aramo/sign';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5.
//
// sign-service binds SIGN_ORG_FACTS_PORT to org-service's contracts (SignOrgFactsAdapter). The DB-backed
// retention / purge specs build libs/sign's repositories directly over a test database whose identity tables
// they seed, with no org-service to call; they pass THIS: the predicates org-service answers with
// (OrgSignRetentionReadsService, OrgIdentityReadsService) over the seeded rows, so each spec keeps asserting
// the behaviour it asserted before R-6.
//
// Interim: the S7 shared contract fake (libs/common/src/lib/testing/, directive R-8) replaces this.

type RawClient = { $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T> };

export class SeededOrgFacts implements SignOrgFactsPort {
  constructor(private readonly db: RawClient) {}

  async tenantUnderLegalHold(tenant_id: string): Promise<boolean> {
    const rows = await this.db.$queryRawUnsafe<Array<{ held: boolean }>>(`SELECT legal_hold AS held FROM identity."Tenant" WHERE id = $1::uuid`, tenant_id);
    return rows[0]?.held === true;
  }

  async tenantsUnderLegalHold(): Promise<string[]> {
    const rows = await this.db.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id::text AS id FROM identity."Tenant" WHERE legal_hold = true ORDER BY id`);
    return rows.map((r) => r.id);
  }

  async activeUserEmail(q: SignTenantUser): Promise<string | null> {
    const rows = await this.db.$queryRawUnsafe<Array<{ email: string }>>(
      `SELECT email FROM identity."User" WHERE id = $1::uuid AND tenant_id = $2::uuid AND is_active = true AND deactivated_at IS NULL`,
      q.user_id,
      q.tenant_id,
    );
    return rows[0]?.email ?? null;
  }

  async userEmails(q: { tenant_id: string; user_ids: readonly string[] }): Promise<Array<{ user_id: string; email: string }>> {
    if (q.user_ids.length === 0) return [];
    return this.db.$queryRawUnsafe<Array<{ user_id: string; email: string }>>(
      `SELECT id::text AS user_id, email FROM identity."User" WHERE id = ANY($1::uuid[]) AND tenant_id = $2::uuid ORDER BY id`,
      [...q.user_ids],
      q.tenant_id,
    );
  }

  async convenienceLifecycle(as_of: Date, pairs: readonly SignTenantUser[]): Promise<SignConvenienceLifecycle[]> {
    const out: SignConvenienceLifecycle[] = [];
    for (const p of pairs) {
      const rows = await this.db.$queryRawUnsafe<Array<{ c: boolean; m: boolean; u: boolean }>>(
        `SELECT EXISTS (SELECT 1 FROM identity."Tenant" t WHERE t.id = $2::uuid AND t.status = 'CLOSED' AND COALESCE(t.closed_at, t.status_changed_at) <= $1) AS c,
                EXISTS (SELECT 1 FROM identity."UserTenantMembership" m WHERE m.user_id = $3::uuid AND m.tenant_id = $2::uuid AND m.is_active = false AND COALESCE(m.deactivated_at, m.updated_at) <= $1) AS m,
                EXISTS (SELECT 1 FROM identity."User" u WHERE u.id = $3::uuid AND u.tenant_id = $2::uuid AND u.is_active = false AND COALESCE(u.deactivated_at, u.updated_at) <= $1) AS u`,
        as_of,
        p.tenant_id,
        p.user_id,
      );
      const r = rows[0];
      out.push({ tenant_id: p.tenant_id, user_id: p.user_id, organization_closed: r?.c === true, user_removed: r?.m === true, user_deactivated: r?.u === true });
    }
    return out;
  }
}
