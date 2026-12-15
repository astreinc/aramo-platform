import { Injectable } from '@nestjs/common';
import {
  ORG_ACCOUNT_HOLDERS_PAGE_MAX,
  ORG_TENANT_USERS_PAGE_MAX,
  ORG_VISIBILITY_MAX_DEPTH,
  type OrgAccountHolderAudience,
  type OrgAccountHoldersPageV1,
  type OrgIdentityDirectory,
  type OrgMembershipV1,
  type OrgMeV1,
  type OrgTeamsV1,
  type OrgTenantSeatsV1,
  type OrgTenantIdpPolicyV1,
  type OrgTenantUsersPageV1,
  type OrgTenantV1,
  type OrgUserV1,
  type OrgUserByEmailV1,
  type OrgVisibilityV1,
} from '@aramo/org-connections';

import { ProductAvailabilityService } from '../authorization/product-availability.service.js';
import { DomainClaimService } from '../domain-claim/domain-claim.service.js';
import { PersonalSignupRepository } from '../personal/personal-signup.repository.js';
import { IdentityRepository } from '../identity.repository.js';
import { IdentityService } from '../identity.service.js';
import { ManagementEdgeRepository } from '../management-edge.repository.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RoleService } from '../role.service.js';
import { TeamRepository } from '../team.repository.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — the owner's answers to the read
// contracts. org-service's /internal/org/* read controllers serve exactly these (signed
// aramo-org-s2s-v2, caller lists), and nothing else in production calls this class: every other
// service reads through OrgIdentityDirectoryHttpClient. (Until the S7 shared contract fake, a spec that
// boots a non-org AppModule against a seeded identity database binds this class in place of the HTTP
// client — withInProcessOrgIdentityDirectory — so its answers are the endpoint's answers for the same rows.)
//
// The tenant check (R-3): every read is keyed by the requested tenant and answers rows of that tenant
// only. A user belongs to the tenant that owns it (IC-1 `User.tenant_id`, one user one tenant). Two reads
// are deliberately not tenant-keyed (typed divergences D7B-S2-DV-4 / DV-5): userByEmail (Sign signer SMS
// consent, cross-organization by purpose; the requested tenant must exist; DV-4 narrowed per PO ruling
// 2026-12-15 to { user_id, is_active }) and tenantBySlug (a host's
// slug, before the tenant is known). accountHolders is the platform operator's cross-tenant list.
//
// Each answer reproduces the in-process read it replaces:
//   user / users      IdentityRepository.findUserById (UserDto) + the owning tenant
//   tenant            TenantRepository.findById + findSlugById + findOrganizationNameById + findProfileById
//                     + IdentityRepository.findTenantOwner + Tenant.legal_hold
//                     + PersonalSignupRepository.declaredResidenceOf (billing_country, PERSONAL) +
//                     DomainClaimService.isAuthoritative (domain_authoritative) — Sign's billing reads
//   membership        IdentityRepository.findMembership + findRoleKeysForMembership + RoleService.getScopesByUserAndTenant
//   tenantUsers       IdentityRepository.listTenantUsers (every membership), ordered as the assignable roster
//   seats             IdentityRepository.countSignSeats
//   idpPolicy         IdentityProviderPolicyService.policyOf (enforced + pin; D-7(b) S3b)
//   visibility        ManagementEdgeRepository.findTransitiveReportUserIds + TeamRepository.findActiveTeamIdsForUser
//   teams             TeamRepository.findAllTeamsForTenant + its memberships
//   me                IdentityService.getMe + ProductAvailabilityService.forPrincipal
//   accountHolders    IdentityRepository.listActiveAccountHolders
@Injectable()
export class OrgIdentityReadsService implements OrgIdentityDirectory {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: IdentityRepository,
    private readonly identityService: IdentityService,
    private readonly roles: RoleService,
    private readonly edges: ManagementEdgeRepository,
    private readonly teamsRepo: TeamRepository,
    private readonly products: ProductAvailabilityService,
    // R-3 billing_country? (the Personal declared residence) and the domain-claim authority of a tenant.
    private readonly signups: PersonalSignupRepository,
    private readonly domainClaims: DomainClaimService,
  ) {}

  async user(q: { tenant_id: string; user_id: string }): Promise<OrgUserV1 | null> {
    const row = await this.prisma.user.findUnique({ where: { id: q.user_id } });
    if (row === null || row.tenant_id !== q.tenant_id) return null;
    return toUser(row);
  }

  async users(q: { tenant_id: string; user_ids: readonly string[] }): Promise<OrgUserV1[]> {
    const ids = [...new Set(q.user_ids)];
    if (ids.length === 0) return [];
    const rows = await this.prisma.user.findMany({ where: { id: { in: ids }, tenant_id: q.tenant_id }, orderBy: { id: 'asc' } });
    return rows.map(toUser);
  }

  // DV-4 narrowed per PO ruling 2026-12-15 — the account's id and active flag only (the Sign SMS consent
  // rule's inputs); nothing else of a user of another tenant leaves org-service.
  async userByEmail(q: { tenant_id: string; email: string }): Promise<OrgUserByEmailV1 | null> {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: q.tenant_id }, select: { id: true } });
    if (tenant === null) return null;
    const row = await this.prisma.user.findUnique({ where: { email: q.email }, select: { id: true, is_active: true } });
    return row === null ? null : { user_id: row.id, is_active: row.is_active };
  }

  async tenant(q: { tenant_id: string }): Promise<OrgTenantV1 | null> {
    const row = await this.prisma.tenant.findUnique({ where: { id: q.tenant_id } });
    return row === null ? null : this.toTenant(row);
  }

  async tenantBySlug(q: { slug: string }): Promise<OrgTenantV1 | null> {
    // TenantRepository.findActiveBySlug — an active tenant only.
    const row = await this.prisma.tenant.findFirst({ where: { slug: q.slug, is_active: true } });
    return row === null ? null : this.toTenant(row);
  }

  async membership(q: { tenant_id: string; user_id: string }): Promise<OrgMembershipV1 | null> {
    const m = await this.identity.findMembership({ user_id: q.user_id, tenant_id: q.tenant_id });
    if (m === null) return null;
    const [role_keys, scopes] = await Promise.all([
      this.identity.findRoleKeysForMembership(m.id),
      m.is_active ? this.roles.getScopesByUserAndTenant({ user_id: q.user_id, tenant_id: q.tenant_id }) : Promise.resolve([] as string[]),
    ]);
    return {
      membership_id: m.id,
      user_id: m.user_id,
      tenant_id: m.tenant_id,
      is_active: m.is_active,
      invite_status: m.invite_status,
      deactivated_at: m.deactivated_at,
      role_keys,
      scopes: [...scopes].sort(),
    };
  }

  async tenantUsers(q: { tenant_id: string; cursor?: string | null; limit?: number }): Promise<OrgTenantUsersPageV1> {
    const limit = clampLimit(q.limit, ORG_TENANT_USERS_PAGE_MAX);
    const offset = decodeCursor(q.cursor);
    const rows = await this.prisma.userTenantMembership.findMany({
      where: { tenant_id: q.tenant_id },
      include: {
        user: { select: { email: true, display_name: true } },
        role_assignments: { where: { role: { is_active: true } }, include: { role: { select: { key: true } } } },
      },
      orderBy: [{ user: { display_name: 'asc' } }, { user_id: 'asc' }],
      skip: offset,
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      tenant_id: q.tenant_id,
      items: page.map((r) => ({
        membership_id: r.id,
        user_id: r.user_id,
        tenant_id: r.tenant_id,
        is_active: r.is_active,
        invite_status: r.invite_status,
        deactivated_at: r.deactivated_at === null ? null : r.deactivated_at.toISOString(),
        role_keys: r.role_assignments.map((a) => a.role.key).sort(),
        email: r.user.email,
        display_name: r.user.display_name,
      })),
      next_cursor: rows.length > limit ? encodeCursor(offset + limit) : null,
    };
  }

  async seats(q: { tenant_id: string; product: 'sign' }): Promise<OrgTenantSeatsV1> {
    return { tenant_id: q.tenant_id, product: q.product, used: await this.identity.countSignSeats(q.tenant_id) };
  }

  async idpPolicy(q: { tenant_id: string }): Promise<OrgTenantIdpPolicyV1> {
    // IdentityProviderPolicyService.policyOf, verbatim: a pin is enforced when the policy row exists.
    const [policy, tenant] = await Promise.all([
      this.prisma.tenantIdentityProviderPolicy.findUnique({ where: { tenant_id: q.tenant_id } }),
      this.prisma.tenant.findUnique({ where: { id: q.tenant_id }, select: { identity_provider: true } }),
    ]);
    return { tenant_id: q.tenant_id, enforced: policy !== null, pin: tenant?.identity_provider ?? null };
  }

  async visibility(q: { tenant_id: string; principal_id: string; max_depth: number }): Promise<OrgVisibilityV1> {
    const depth = Math.min(Math.max(1, Math.trunc(q.max_depth)), ORG_VISIBILITY_MAX_DEPTH);
    const [reports, teamIds] = await Promise.all([
      this.edges.findTransitiveReportUserIds({ tenant_id: q.tenant_id, manager_user_id: q.principal_id, max_depth: depth }),
      this.teamsRepo.findActiveTeamIdsForUser({ tenant_id: q.tenant_id, user_id: q.principal_id }),
    ]);
    return { tenant_id: q.tenant_id, principal_id: q.principal_id, report_user_ids: [...reports].sort(), team_ids: [...new Set(teamIds)].sort() };
  }

  async teams(q: { tenant_id: string }): Promise<OrgTeamsV1> {
    const [teams, members] = await Promise.all([
      this.teamsRepo.findAllTeamsForTenant(q.tenant_id),
      this.prisma.teamMembership.findMany({ where: { tenant_id: q.tenant_id }, select: { team_id: true, user_id: true }, orderBy: [{ team_id: 'asc' }, { user_id: 'asc' }] }),
    ]);
    const byTeam = new Map<string, string[]>();
    for (const m of members) byTeam.set(m.team_id, [...(byTeam.get(m.team_id) ?? []), m.user_id]);
    return {
      tenant_id: q.tenant_id,
      teams: teams.map((t) => ({ team_id: t.id, name: t.name, is_active: t.is_active, member_user_ids: byTeam.get(t.id) ?? [] })),
    };
  }

  async me(q: { tenant_id: string; principal_id: string }): Promise<OrgMeV1> {
    const [me, products] = await Promise.all([
      this.identityService.getMe({ user_id: q.principal_id, tenant_id: q.tenant_id }),
      this.products.forPrincipal({ user_id: q.principal_id, tenant_id: q.tenant_id }),
    ]);
    return {
      tenant_id: q.tenant_id,
      principal_id: q.principal_id,
      me: me === null ? null : { user: { ...me.user }, roles: [...me.roles], tenant: { ...me.tenant } },
      products: {
        tenant_id: products.tenant_id,
        products: products.products.map((p) => ({
          key: p.key,
          subscribed: p.subscribed,
          authorized: p.authorized,
          available: p.available,
          entry_path: p.entry_path,
          reason: p.reason,
          ...(p.org_access !== undefined ? { org_access: p.org_access } : {}),
        })),
      },
    };
  }

  async accountHolders(q: { audience: OrgAccountHolderAudience; after_user_id: string | null; limit: number }): Promise<OrgAccountHoldersPageV1> {
    const limit = clampLimit(q.limit, ORG_ACCOUNT_HOLDERS_PAGE_MAX);
    const items = await this.identity.listActiveAccountHolders({ after_user_id: q.after_user_id, limit, audience: q.audience });
    return { items, next_after_user_id: items.length === limit ? (items[items.length - 1]?.user_id ?? null) : null };
  }

  private async toTenant(row: TenantRow): Promise<OrgTenantV1> {
    const [owner, residence, domain_authoritative] = await Promise.all([
      this.identity.findTenantOwner(row.id),
      // India Billing §4.4 Q6 — PERSONAL: the latest PROVISIONED signup's declared residence.
      row.kind === 'PERSONAL' ? this.signups.declaredResidenceOf(row.id) : Promise.resolve(null),
      // Fail closed (not authoritative) on a failed claim read, as the Sign billing adapter did before.
      this.domainClaims.isAuthoritative(row.id).catch(() => false),
    ]);
    // BUSINESS: the registered country. Trimmed and upper-cased; blank is null.
    const billing_country = row.kind === 'PERSONAL' ? residence : (row.country_code ?? '').trim().toUpperCase() || null;
    return {
      tenant_id: row.id,
      kind: row.kind,
      status: row.status,
      is_active: row.is_active,
      name: row.name,
      display_name: row.display_name,
      legal_name: row.legal_name,
      // TenantRepository.findOrganizationNameById — display name, else legal name, else name.
      organization_name: (row.display_name ?? '').trim() || (row.legal_name ?? '').trim() || row.name,
      slug: row.slug,
      legal_hold: row.legal_hold,
      owner_user_id: owner?.user_id ?? null,
      profile: {
        address_line1: row.address_line1,
        address_line2: row.address_line2,
        city: row.city,
        state_province: row.state_province,
        postal_code: row.postal_code,
        country_code: row.country_code,
        primary_contact_email: row.primary_contact_email,
      },
      created_at: row.created_at.toISOString(),
      billing_country,
      domain_authoritative,
    };
  }
}

interface TenantRow {
  id: string;
  kind: string;
  status: string;
  is_active: boolean;
  name: string;
  display_name: string | null;
  legal_name: string | null;
  slug: string | null;
  legal_hold: boolean;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state_province: string | null;
  postal_code: string | null;
  country_code: string | null;
  primary_contact_email: string | null;
  created_at: Date;
}

function toUser(row: { id: string; tenant_id: string; email: string; display_name: string | null; is_active: boolean; deactivated_at: Date | null }): OrgUserV1 {
  return {
    user_id: row.id,
    tenant_id: row.tenant_id,
    email: row.email,
    display_name: row.display_name,
    is_active: row.is_active,
    deactivated_at: row.deactivated_at === null ? null : row.deactivated_at.toISOString(),
  };
}

function clampLimit(limit: number | undefined, max: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return max;
  return Math.min(Math.max(1, Math.trunc(limit)), max);
}

// The roster cursor is an opaque offset (the roster is ordered by display name, which a keyset cannot
// follow across NULL names); a malformed cursor starts over.
function encodeCursor(offset: number): string {
  return Buffer.from(`o:${String(offset)}`, 'utf8').toString('base64url');
}

/** The offset a roster cursor names (0 for none or a malformed one). */
export function decodeCursor(cursor: string | null | undefined): number {
  if (cursor === undefined || cursor === null || cursor.length === 0) return 0;
  const m = /^o:(\d{1,9})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  return m === null ? 0 : Number(m[1]);
}

/** Whether a roster cursor is well formed (the controller refuses others with 400). */
export function isRosterCursor(cursor: string): boolean {
  return /^o:\d{1,9}$/.test(Buffer.from(cursor, 'base64url').toString('utf8'));
}
