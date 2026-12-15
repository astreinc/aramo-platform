import { Injectable } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  classifyEmailDomain,
  deriveAllowedDomainOrThrow,
  deriveSlugOrThrow,
  extractEmailDomain,
  normalizeEmail,
  personalPilotCap,
} from '@aramo/identity-contracts';
import type {
  OrgDomainClaimOperatorViewV1,
  OrgPlatformConsoleHandler,
  OrgPlatformDashboardV1,
  OrgPlatformInvitePrecheckRequestV1,
  OrgPlatformInvitePrecheckV1,
  OrgPlatformMeV1,
  OrgPlatformOperatorsRequestV1,
  OrgPlatformOperatorsV1,
  OrgPlatformOwnerInviteV1,
  OrgPlatformPersonalInviteIssueRequestV1,
  OrgPlatformPersonalInviteV1,
  OrgPlatformPersonalReviewEvidenceRequestV1,
  OrgPlatformPersonalReviewEvidenceV1,
  OrgPlatformProvisionPrecheckRequestV1,
  OrgPlatformProvisionPrecheckV1,
  OrgPlatformTenantAuditV1,
  OrgPlatformTenantDetailV1,
  OrgPlatformTenantListV1,
  OrgPlatformTenantsBatchRequestV1,
  OrgPlatformTenantsBatchV1,
  OrgPlatformUsersBatchRequestV1,
  OrgPlatformUsersBatchV1,
} from '@aramo/org-connections';

import { IdentityAuditRepository } from '../audit/identity-audit.repository.js';
import { DomainClaimService, domainUnavailableError } from '../domain-claim/domain-claim.service.js';
import { IdentityRepository } from '../identity.repository.js';
import { IdentityService } from '../identity.service.js';
import { PersonalSignupRepository } from '../personal/personal-signup.repository.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { TenantRepository } from '../tenant.repository.js';
import { TenantService } from '../tenant.service.js';
import { TenantSubdomainService, subdomainError } from '../tenant-subdomain/tenant-subdomain.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-4 + D-7 (a) — the owner's answers to the
// operator console's reads (org-service's /internal/org/platform/* controllers, caller `platform` only; a non-org
// spec's in-process binding until the S7 shared contract fake). Each answer runs the SAME owner read platform-admin
// (and libs/subscription's CCP console) ran in-process before:
//   me                  IdentityRepository.findMeContext (the membership's user, tenant and active role keys)
//   tenants / dashboard TenantService.listTenantsForPlatform / getPlatformDashboard
//   tenant detail       TenantService.getTenantById + TenantRepository.findSlugById
//   tenant audit        IdentityAuditRepository.findTenantLifecycleAudit (404 for an unknown tenant)
//   tenant domain       DomainClaimService.operatorView (404 for an unknown tenant)
//   owner invite        TenantService.getTenantById / hasOwnerInviteBeenSent + IdentityService.findTenantOwner
//   tenants / users     the CCP console's name decoration (formerly raw identity reads in libs/subscription)
//   operators           the CCP live operator roster (formerly libs/subscription ROSTER_SQL): active, tenant-wide
//                       membership of an active user with an active role, plus that role's scopes
//   provision pre-check the console's former pre-Cognito sequence: name → owner domain (BUSINESS) → slug format and
//                       availability → email already registered → domain held (BUSINESS); the first refusal raised
//   invite pre-check    IdentityService.assertPersonalSeatAvailable → resolveRoleIdsByKeys →
//                       classifyInviteEmailOwnership (+ findRoleIdsForMembership for a same-tenant member)
//   personal evidence   PersonalSignupRepository.reviewEvidence
//   personal invite     the pilot cap (activePersonalTenantCount vs personalPilotCap) then issueInvite (audited)

/** The raw-query surface the operator roster runs on (the identity client, or org-service's in-transaction client). */
export interface OperatorRosterClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

/**
 * The CCP live operator roster (moved from libs/subscription CommercialOperatorRepository, unchanged): the same
 * membership filter as the platform token's server-side resolution plus an active User. `lock` holds the read
 * membership and role-assignment rows FOR SHARE until the caller's transaction ends (org-service's in-process
 * binding inside the governed role-change transaction; never over HTTP).
 */
const ROSTER_SQL = `
SELECT m.user_id::text AS user_id, r.key AS role_key, s.key AS scope_key
  FROM identity."UserTenantMembership" m
  JOIN identity."User" u ON u.id = m.user_id AND u.is_active
  JOIN identity."UserTenantMembershipRole" mr ON mr.membership_id = m.id
  JOIN identity."Role" r ON r.id = mr.role_id AND r.is_active
  LEFT JOIN identity."RoleScope" rs ON rs.role_id = r.id
  LEFT JOIN identity."Scope" s ON s.id = rs.scope_id
 WHERE m.tenant_id = $1::uuid AND m.is_active AND m.site_id IS NULL`;

export async function readOperatorRoster(
  client: OperatorRosterClient,
  tenant_id: string,
  user_ids: readonly string[] | null,
  lock = false,
): Promise<OrgPlatformOperatorsV1['operators']> {
  const params: unknown[] = [tenant_id];
  let sql = ROSTER_SQL;
  if (user_ids !== null) {
    if (user_ids.length === 0) return [];
    params.push([...user_ids]);
    sql += ` AND m.user_id = ANY($2::uuid[])`;
  }
  if (lock) sql += ` FOR SHARE OF m, mr`;
  const rows = await client.$queryRawUnsafe<Array<{ user_id: string; role_key: string; scope_key: string | null }>>(sql, ...params);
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
}

@Injectable()
export class OrgPlatformConsoleReadsService implements OrgPlatformConsoleHandler {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identityRepo: IdentityRepository,
    private readonly identity: IdentityService,
    private readonly tenantSvc: TenantService,
    private readonly tenantRepo: TenantRepository,
    private readonly audit: IdentityAuditRepository,
    private readonly domainClaims: DomainClaimService,
    private readonly subdomains: TenantSubdomainService,
    private readonly signups: PersonalSignupRepository,
  ) {}

  async me(q: { tenant_id: string; user_id: string }): Promise<OrgPlatformMeV1 | null> {
    const ctx = await this.identityRepo.findMeContext({ user_id: q.user_id, tenant_id: q.tenant_id });
    if (ctx === null) return null;
    return {
      user_id: q.user_id,
      tenant_id: q.tenant_id,
      email: ctx.email,
      display_name: ctx.display_name,
      tenant_name: ctx.tenant_name,
      tenant_display_name: ctx.tenant_display_name,
      role_keys: ctx.roles.map((r) => r.key),
    };
  }

  async tenants(q: { status?: string; q?: string }): Promise<OrgPlatformTenantListV1> {
    return { tenants: await this.tenantSvc.listTenantsForPlatform({ status: q.status, q: q.q }) };
  }

  async dashboard(): Promise<OrgPlatformDashboardV1> {
    const d = await this.tenantSvc.getPlatformDashboard();
    return { status_counts: [...d.status_counts], onboarding: [...d.onboarding], recent_activity: [...d.recent_activity] };
  }

  async tenantDetail(q: { tenant_id: string }): Promise<OrgPlatformTenantDetailV1 | null> {
    const tenant = await this.tenantSvc.getTenantById(q.tenant_id);
    if (tenant === null) return null;
    const slug = await this.tenantRepo.findSlugById(q.tenant_id);
    return { tenant: { ...tenant, slug } };
  }

  async tenantAudit(q: { tenant_id: string }): Promise<OrgPlatformTenantAuditV1 | null> {
    if ((await this.tenantSvc.getTenantById(q.tenant_id)) === null) return null;
    const rows = await this.audit.findTenantLifecycleAudit(q.tenant_id);
    return {
      tenant_id: q.tenant_id,
      events: rows.map((row) => ({
        event_type: row.event_type,
        created_at: row.created_at.toISOString(),
        actor_type: row.actor_type,
        actor_id: row.actor_id,
        event_payload: row.event_payload,
      })),
    };
  }

  async tenantDomain(q: { tenant_id: string }): Promise<OrgDomainClaimOperatorViewV1 | null> {
    if ((await this.tenantSvc.getTenantById(q.tenant_id)) === null) return null;
    const v = await this.domainClaims.operatorView(q.tenant_id);
    return {
      tenant_id: q.tenant_id,
      domain_claim:
        v.claim === null
          ? null
          : { domain: v.claim.domain, claim: v.claim.claim, expires_at: v.claim.expires_at === null ? null : v.claim.expires_at.toISOString(), reason: v.claim.reason, exception: v.claim.exception },
      exceptions: v.exceptions.map((e) => ({
        id: e.id,
        domain: e.domain,
        justification: e.justification,
        evidence_ref: e.evidence_ref,
        granted_by_user_id: e.granted_by_user_id,
        granted_at: e.granted_at.toISOString(),
        revoked_by_user_id: e.revoked_by_user_id,
        revoked_at: e.revoked_at === null ? null : e.revoked_at.toISOString(),
      })),
    };
  }

  async ownerInvite(q: { tenant_id: string }): Promise<OrgPlatformOwnerInviteV1 | null> {
    const tenant = await this.tenantSvc.getTenantById(q.tenant_id);
    if (tenant === null) return null;
    const [owner, owner_invite_sent] = await Promise.all([this.identity.findTenantOwner(q.tenant_id), this.tenantSvc.hasOwnerInviteBeenSent(q.tenant_id)]);
    return { tenant_id: q.tenant_id, status: tenant.status, owner: owner === null ? null : { user_id: owner.user_id, email: owner.email }, owner_invite_sent };
  }

  async tenantsBatch(req: OrgPlatformTenantsBatchRequestV1): Promise<OrgPlatformTenantsBatchV1> {
    const rows = await this.prisma.tenant.findMany({
      where: { id: { in: [...new Set(req.tenant_ids)] } },
      select: { id: true, name: true, display_name: true, slug: true, kind: true, status: true },
      orderBy: { id: 'asc' },
    });
    return { tenants: rows.map((t) => ({ tenant_id: t.id, name: t.name, display_name: t.display_name, slug: t.slug, kind: String(t.kind), status: String(t.status) })) };
  }

  async usersBatch(req: OrgPlatformUsersBatchRequestV1): Promise<OrgPlatformUsersBatchV1> {
    const rows = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(req.user_ids)] } },
      select: { id: true, email: true, display_name: true },
      orderBy: { id: 'asc' },
    });
    return { users: rows.map((u) => ({ user_id: u.id, email: u.email, display_name: u.display_name })) };
  }

  async operators(req: OrgPlatformOperatorsRequestV1): Promise<OrgPlatformOperatorsV1> {
    return { tenant_id: req.tenant_id, operators: await readOperatorRoster(this.prisma, req.tenant_id, req.user_ids) };
  }

  /**
   * The operator roster for org-service's in-process commercial work (its COMMERCIAL_ORG_DIRECTORY binding): inside the
   * caller's transaction when `client` is given (org-service's login reaches `subscription` + `identity`), FOR SHARE when
   * `lock`; otherwise on the identity client.
   */
  operatorRoster(tenant_id: string, user_ids: readonly string[] | null, lock: boolean, client?: OperatorRosterClient): Promise<OrgPlatformOperatorsV1['operators']> {
    return readOperatorRoster(client ?? this.prisma, tenant_id, user_ids, lock);
  }

  async provisionPrecheck(req: OrgPlatformProvisionPrecheckRequestV1): Promise<OrgPlatformProvisionPrecheckV1> {
    // 0a — the name (case-insensitive).
    const existing = await this.tenantSvc.findByNameCaseInsensitive(req.name);
    if (existing !== null) {
      throw new AramoError('TENANT_ALREADY_EXISTS', 'A tenant with this name already exists', 409, {
        requestId: 'platform.provision',
        details: { name: req.name, existing_tenant_id: existing.id },
      });
    }
    // 0a-bis — Domain-Enforcement P1: a personal / disposable owner domain (BUSINESS only).
    if (req.kind !== 'PERSONAL') deriveAllowedDomainOrThrow(req.owner_email, 'platform.provision');
    // 0a-bis-2 — IC-2 PR-4 / SUBDOMAIN-1: the slug's format, then its availability.
    if (req.slug !== null) {
      deriveSlugOrThrow(req.slug, req.request_id);
      const { available, reason } = await this.subdomains.availability(req.slug, null);
      if (!available && reason !== null) throw subdomainError(reason, req.request_id);
    }
    // 0a-ter — IC-1 PR-1: one User, one tenant (never says which account holds the email).
    const ownerEmail = normalizeEmail(req.owner_email);
    if ((await this.identity.findUserByEmail(ownerEmail)) !== null) {
      throw new AramoError('EMAIL_UNAVAILABLE', 'This email address is not available for invitation', 409, { requestId: req.request_id, details: {} });
    }
    // 0a-quater — Domain-Enforcement P3: one organization per email domain (BUSINESS only).
    if (req.kind !== 'PERSONAL' && (await this.domainClaims.isDomainHeld(extractEmailDomain(ownerEmail)))) {
      throw domainUnavailableError(req.request_id);
    }
    return { passed: true };
  }

  async invitePrecheck(req: OrgPlatformInvitePrecheckRequestV1): Promise<OrgPlatformInvitePrecheckV1> {
    await this.identity.assertPersonalSeatAvailable({ tenant_id: req.tenant_id, request_id: req.request_id });
    const role_ids = await this.identity.resolveRoleIdsByKeys(req.role_keys);
    const ownership = await this.identity.classifyInviteEmailOwnership({ email: normalizeEmail(req.email), tenant_id: req.tenant_id });
    if (ownership.kind !== 'same_tenant') {
      return { tenant_id: req.tenant_id, ownership: ownership.kind, user_id: null, membership_id: null, same_role_set: null };
    }
    const existing = new Set(await this.identity.findRoleIdsForMembership(ownership.membership.id));
    const want = new Set(role_ids);
    const same_role_set = existing.size === want.size && [...existing].every((id) => want.has(id));
    return { tenant_id: req.tenant_id, ownership: 'same_tenant', user_id: ownership.user.id, membership_id: ownership.membership.id, same_role_set };
  }

  async personalReviewEvidence(req: OrgPlatformPersonalReviewEvidenceRequestV1): Promise<OrgPlatformPersonalReviewEvidenceV1> {
    return { items: await this.signups.reviewEvidence(req.tenant_ids) };
  }

  async issuePersonalInvite(req: OrgPlatformPersonalInviteIssueRequestV1): Promise<OrgPlatformPersonalInviteV1> {
    const email = normalizeEmail(req.email);
    if (classifyEmailDomain(extractEmailDomain(email)) !== 'personal') {
      throw new AramoError('VALIDATION_ERROR', 'A personal invite needs a personal email address', 400, { requestId: req.request_id, details: { reason: 'personal_email_required' } });
    }
    if ((await this.signups.activePersonalTenantCount()) >= personalPilotCap()) {
      throw new AramoError('VALIDATION_ERROR', 'The personal pilot is full', 400, { requestId: req.request_id, details: { reason: 'personal_pilot_full', cap: personalPilotCap() } });
    }
    const invite = await this.signups.issueInvite(email, req.issued_by, new Date());
    return { code: invite.code, email: invite.email, expires_at: invite.expires_at.toISOString() };
  }
}
