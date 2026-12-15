import type { SignConvenienceLifecycle, SignOrgFactsPort, SignTenantUser } from '../../lib/ports/sign-org-facts.port.js';
import type { SignVerifiedEmailPort, VerifiedEmailProof } from '../../lib/ports/sign-verified-email.port.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5.
//
// libs/sign's repositories read organization facts (SignOrgFactsPort) and verified-email facts
// (SignVerifiedEmailPort) through ports; sign-service binds them to org-service's contracts and to the
// interim verified-email adapter. libs/sign's DB-backed specs seed the identity tables of their test
// database and bind THESE: the same predicates the owners answer (org-service OrgSignRetentionReadsService /
// OrgIdentityReadsService; sign-service InterimInProcessSignVerifiedEmailAdapter) over the seeded rows, so
// each spec keeps asserting the behaviour it asserted before R-6.
//
// Interim: the S7 shared contract fake (libs/common/src/lib/testing/, directive R-8) replaces this.

type RawClient = { $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T> };

export class SeededIdentityFacts implements SignOrgFactsPort, SignVerifiedEmailPort {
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

  async verifiedUserByEmail(email: string): Promise<{ user_id: string; tenant_id: string } | null> {
    const normalized = email.trim().toLowerCase();
    if (normalized.length === 0) return null;
    const rows = await this.db.$queryRawUnsafe<Array<{ user_id: string; tenant_id: string | null }>>(
      `SELECT u.id::text AS user_id, u.tenant_id::text AS tenant_id
         FROM identity."User" u
        WHERE lower(btrim(u.email)) = $1 AND u.is_active = true AND u.deactivated_at IS NULL
          AND (EXISTS (SELECT 1 FROM identity."ExternalIdentity" e JOIN identity."ExternalIdentityIdp" p ON p.external_identity_id = e.id
                        WHERE e.user_id = u.id AND p.idp IN ('google', 'microsoft', 'apple') AND e.email_snapshot IS NOT NULL
                          AND lower(btrim(e.email_snapshot)) = lower(btrim(u.email)))
               OR EXISTS (SELECT 1 FROM identity."PersonalSignupRequest" s
                           WHERE s.owner_user_id = u.id AND s.email_verified_at IS NOT NULL AND lower(btrim(s.email)) = lower(btrim(u.email))))
        LIMIT 2`,
      normalized,
    );
    if (rows.length !== 1) return null;
    const r = rows[0];
    return r === undefined || r.tenant_id === null ? null : { user_id: r.user_id, tenant_id: r.tenant_id };
  }

  async verifiedEmailProof(user_id: string, _user_tenant_id?: string): Promise<VerifiedEmailProof | null> {
    const rows = await this.db.$queryRawUnsafe<Array<{ email: string; proven_at: Date }>>(
      `SELECT lower(btrim(u.email)) AS email, min(e.created_at) AS proven_at
         FROM identity."User" u
         JOIN identity."ExternalIdentity" e ON e.user_id = u.id
         JOIN identity."ExternalIdentityIdp" p ON p.external_identity_id = e.id
        WHERE u.id = $1::uuid AND u.is_active = true AND u.deactivated_at IS NULL
          AND p.idp IN ('google', 'microsoft', 'apple') AND e.email_snapshot IS NOT NULL
          AND lower(btrim(e.email_snapshot)) = lower(btrim(u.email))
        GROUP BY lower(btrim(u.email))`,
      user_id,
    );
    const r = rows[0];
    return r === undefined || r.email.length === 0 ? null : { email: r.email, proven_at: r.proven_at };
  }
}
