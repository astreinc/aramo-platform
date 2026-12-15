import { Injectable } from '@nestjs/common';
import type { OrgTenantUserPairV1, OrgUserLifecycleV1 } from '@aramo/org-connections';

import { PrismaService } from '../prisma/prisma.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — the owner's answers to the two
// set-based reads Sign's batch jobs make (org-service's GET /internal/org/tenants/legal-holds and POST
// /internal/org/users/lifecycle, caller sign). Each reproduces EXACTLY the identity predicate libs/sign ran
// inline in its own SQL before R-6 (libs/sign retention/sign-retention.repository.ts TRIGGERED_OWNERS_SQL and
// NOT_HELD; retention/sign-purge.repository.ts NOT_HELD):
//
//   tenantsUnderLegalHold   identity."Tenant".legal_hold = true                       (the NOT_HELD set)
//   usersLifecycle          per (tenant, user), at `as_of`:
//     tenant_closed         Tenant.status = 'CLOSED' AND COALESCE(closed_at, status_changed_at) <= as_of
//     membership_inactive   UserTenantMembership(user, tenant).is_active = false AND COALESCE(deactivated_at, updated_at) <= as_of
//     user_inactive         User(id = user, tenant_id = tenant).is_active = false AND COALESCE(deactivated_at, updated_at) <= as_of
//
// The comparison runs HERE, in SQL, at the caller's instant, so no timestamp leaves org-service and the
// microsecond precision of the stored columns is kept (the same comparison the inline SQL made).
// Until the S7 shared contract fake, a sign-service spec booting its AppModule against a seeded identity
// database binds this class in place of the HTTP client (withInProcessOrgSignRetention).

@Injectable()
export class OrgSignRetentionReadsService {
  constructor(private readonly prisma: PrismaService) {}

  async tenantsUnderLegalHold(): Promise<string[]> {
    const rows = await this.prisma.tenant.findMany({ where: { legal_hold: true }, select: { id: true }, orderBy: { id: 'asc' } });
    return rows.map((r) => r.id);
  }

  async usersLifecycle(q: { as_of: Date; pairs: readonly OrgTenantUserPairV1[] }): Promise<OrgUserLifecycleV1[]> {
    const seen = new Set<string>();
    const pairs: OrgTenantUserPairV1[] = [];
    for (const p of q.pairs) {
      const k = `${p.tenant_id}:${p.user_id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      pairs.push(p);
    }
    if (pairs.length === 0) return [];
    const rows = await this.prisma.$queryRawUnsafe<Array<{ ord: number; tenant_closed: boolean; membership_inactive: boolean; user_inactive: boolean }>>(
      `SELECT p.ord::int AS ord,
              EXISTS (SELECT 1 FROM identity."Tenant" t
                       WHERE t.id = p.tenant_id AND t.status = 'CLOSED' AND COALESCE(t.closed_at, t.status_changed_at) <= $1) AS tenant_closed,
              EXISTS (SELECT 1 FROM identity."UserTenantMembership" m
                       WHERE m.user_id = p.user_id AND m.tenant_id = p.tenant_id
                         AND m.is_active = false AND COALESCE(m.deactivated_at, m.updated_at) <= $1) AS membership_inactive,
              EXISTS (SELECT 1 FROM identity."User" u
                       WHERE u.id = p.user_id AND u.tenant_id = p.tenant_id
                         AND u.is_active = false AND COALESCE(u.deactivated_at, u.updated_at) <= $1) AS user_inactive
         FROM unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY AS p(tenant_id, user_id, ord)
        ORDER BY p.ord`,
      q.as_of,
      pairs.map((p) => p.tenant_id),
      pairs.map((p) => p.user_id),
    );
    return rows.map((r) => {
      const p = pairs[r.ord - 1] as OrgTenantUserPairV1;
      return { tenant_id: p.tenant_id, user_id: p.user_id, tenant_closed: r.tenant_closed, membership_inactive: r.membership_inactive, user_inactive: r.user_inactive };
    });
  }
}
