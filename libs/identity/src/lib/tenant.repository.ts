import { Injectable } from '@nestjs/common';
import type { TenantDto } from '@aramo/identity-contracts';

import type { PrismaClient } from '../../prisma/generated/client/client.js';

import type { DomainClaimTx } from './domain-claim/domain-claim.service.js';
import { PrismaService } from './prisma/prisma.service.js';

/** The client surface createTenant needs (a PrismaService or a transaction client). */
export type TenantCreateTx = Pick<PrismaClient, 'tenant'>;

// Repository for Tenant reads + (AUTHZ-2) the platform-tier create surface.
// Per §7 TenantService.getTenantsByUser, callers want tenants the user has an
// *active* membership in AND the tenant itself is active. Filtering happens
// database-side via the relation predicate.
//
// AUTHZ-2: createTenant is the guarded write surface invoked by
// TenantService.provisionTenant (the platform-tier saga, Lead ruling 6).
// Idempotent-by-name is REJECTED here (TENANT_ALREADY_EXISTS at the service
// layer); the repository writes a row or surfaces the unique-constraint
// failure for the service to map.
//
// Soft-disable on cross-schema-saga failure (Lead ruling 7): the existing
// soft-disable surface (`deactivateTenant`) is reused; it flips is_active=
// false rather than deleting the row. The Cognito user + identity records
// stay durable; the tenant becomes inert (the EntitlementGuard blocks all
// capability access on the empty entitlement set, and the JwtAuthGuard
// /SessionOrchestrator refuse to issue tokens against an inactive tenant).
@Injectable()
export class TenantRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findActiveTenantsForUser(args: { user_id: string }): Promise<TenantDto[]> {
    const rows = await this.prisma.tenant.findMany({
      where: {
        is_active: true,
        memberships: {
          some: {
            user_id: args.user_id,
            is_active: true,
          },
        },
      },
      orderBy: { created_at: 'asc' },
    });
    return rows.map(toTenantDto);
  }

  async findByNameCaseInsensitive(name: string): Promise<TenantDto | null> {
    const row = await this.prisma.tenant.findFirst({
      where: { name: { equals: name, mode: 'insensitive' } },
    });
    return row === null ? null : toTenantDto(row);
  }

  // Subdomain-Identity Directive A — the active-slug lookup. Returns the tenant
  // that owns this subdomain slug AND is active, or null. Both conditions are in
  // the WHERE so a single indexed query (slug is @unique) answers "is
  // <slug>.aramo.ai a real, active tenant?" — the question the Indeed webhook and
  // the auth host-context adapter ask. (The on-demand-cert ask-endpoint that once
  // also used this retired with the nginx wildcard-cert front door, ADR-0023.)
  // Slug is stored normalized (lowercase); the caller passes a lowercased host
  // label, so this is an exact match. A disabled tenant (is_active=false) → null.
  async findActiveBySlug(slug: string): Promise<TenantDto | null> {
    const row = await this.prisma.tenant.findFirst({
      // Platform-Console Increment-2 PR-1 (workstream F, R11): cert-eligibility
      // refuses a CLOSED tenant but REMAINS satisfied for SUSPENDED (a suspended
      // tenant's UX must still render over TLS). The is_active predicate stays
      // during migration (ADD-not-rename). SUSPENDED/PROVISIONED/OFFBOARDING/
      // ACTIVE all keep their subdomain cert; only CLOSED loses it.
      where: { slug, is_active: true, status: { not: 'CLOSED' } },
    });
    return row === null ? null : toTenantDto(row);
  }

  // Domain-Enforcement P1 — allowed_domain is set at creation by
  // TenantService.provisionTenant (derived from the owner's non-personal
  // email domain, stored normalized). Optional so legacy/test callers that
  // do not supply it leave it NULL (the invite domain-lock then allows
  // through — see TenantUserLifecycleService.inviteTenantUser).
  async createTenant(args: {
    id: string;
    name: string;
    allowed_domain?: string | null;
    // IC-4 PR-9 — BUSINESS (default) | PERSONAL; validated upstream by
    // TenantService.provisionTenant (isTenantKind).
    kind?: string;
    // Subdomain-Identity Directive A — the validated subdomain slug (DNS-safe,
    // lowercased by deriveSlugOrThrow upstream). Optional so legacy/test callers
    // that do not supply it leave it NULL (no subdomain; the ask-endpoint 404s
    // for that tenant until a slug is set).
    slug?: string | null;
    // Sign Signup Amendment A1 — the organization profile written in the SAME
    // insert that creates the tenant (atomic tenant/profile provisioning).
    profile?: Readonly<Record<string, string | null>>;
  }, tx?: TenantCreateTx): Promise<TenantDto> {
    // Domain-Enforcement P3 — `tx` lets the tenant insert share a transaction
    // with the domain claim (TenantService.provisionTenant).
    const row = await (tx ?? this.prisma).tenant.create({
      data: {
        id: args.id,
        name: args.name,
        allowed_domain: args.allowed_domain ?? null,
        slug: args.slug ?? null,
        ...(args.kind === undefined ? {} : { kind: args.kind }),
        ...(args.profile ?? {}),
      },
    });
    return toTenantDto(row);
  }

  // Domain-Enforcement P3 — one interactive transaction for the tenant insert and
  // the domain claim (TenantService.provisionTenant).
  async withTransaction<T>(fn: (tx: TenantCreateTx & DomainClaimTx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => fn(tx));
  }

  async deactivateTenant(args: { id: string }): Promise<void> {
    await this.prisma.tenant.update({
      where: { id: args.id },
      data: { is_active: false },
    });
  }

  // Platform-Console Increment-2 PR-1.5 (Workstream A1) — the platform-operator
  // tenant list. DELIBERATELY UNGATED: no membership predicate and no is_active
  // predicate — an operator must see EVERY tenant in EVERY status (a suspended
  // tenant must be MORE visible to an operator, not less). This is the exact
  // inverse of findActiveTenantsForUser (the session-mint read, which stays
  // byte-untouched): that answers "which live tenants can THIS user act in";
  // this answers "show me the whole estate". Optional filters: exact `status`
  // and `q` (case-insensitive contains on name OR slug). Ordered created_at desc.
  // No pagination yet (single-digit tenant counts) — the controller wraps the
  // rows in a `{ tenants: [...] }` envelope so pagination metadata can be added
  // later without a breaking shape change.
  async listAllTenants(args: {
    status?: string;
    q?: string;
  }): Promise<PlatformTenantListRow[]> {
    const where: Record<string, unknown> = {};
    if (args.status !== undefined && args.status.length > 0) {
      where['status'] = args.status;
    }
    if (args.q !== undefined && args.q.length > 0) {
      where['OR'] = [
        { name: { contains: args.q, mode: 'insensitive' } },
        { slug: { contains: args.q, mode: 'insensitive' } },
      ];
    }
    const rows = await this.prisma.tenant.findMany({
      where,
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        status_reason_code: true,
        status_changed_at: true,
        is_active: true,
        created_at: true,
        activated_at: true,
        suspended_at: true,
        kind: true,
      },
    });
    return rows.map(toPlatformTenantListRow);
  }

  // Platform-Console Increment-2 PR-1 — single-tenant read for the platform
  // console detail endpoint (GET /platform/tenants/:id). Returns null for an
  // unknown id (controller maps to NOT_FOUND).
  // PX-1 — the tenant's subdomain label (`<slug>.aramo.ai`), or null. Lets a
  // product host (esign.aramo.ai) link back to the tenant host's Organization
  // administration without widening TenantDto.
  // SUBDOMAIN-1 (LOCKED) S-2 — what the address rules need about one tenant.
  async findSubdomainState(id: string): Promise<{ slug: string | null; kind: string; allowed_domain: string | null } | null> {
    return this.prisma.tenant.findUnique({ where: { id }, select: { slug: true, kind: true, allowed_domain: true } });
  }

  // SUBDOMAIN-1 S-2 — any row holds the label (a CLOSED tenant keeps its address:
  // the unique index still covers it).
  async isSlugInUse(slug: string): Promise<boolean> {
    return (await this.prisma.tenant.count({ where: { slug } })) > 0;
  }

  // SUBDOMAIN-1 S-2 — set-once: writes only while the address is still empty, in
  // one statement (two owners racing cannot both win). A unique violation on the
  // slug index (another tenant took it in between) is 'taken'.
  async setSlugIfUnset(id: string, slug: string): Promise<'set' | 'already_set' | 'taken'> {
    try {
      const res = await this.prisma.tenant.updateMany({ where: { id, slug: null }, data: { slug } });
      return res.count === 1 ? 'set' : 'already_set';
    } catch (err) {
      if (isSlugUniqueViolation(err)) return 'taken';
      throw err;
    }
  }

  async findSlugById(id: string): Promise<string | null> {
    const row = await this.prisma.tenant.findUnique({ where: { id }, select: { slug: true } });
    return row?.slug ?? null;
  }

  async findById(id: string): Promise<TenantDto | null> {
    const row = await this.prisma.tenant.findUnique({ where: { id } });
    return row === null ? null : toTenantDto(row);
  }

  // The organization's name as people see it — the same rule the ATS shell, the RTR
  // binding and the tenant logo use: display name, else legal name, else the tenant
  // name (the short internal handle). Null for an unknown tenant.
  async findOrganizationNameById(id: string): Promise<string | null> {
    const row = await this.prisma.tenant.findUnique({ where: { id }, select: { name: true, display_name: true, legal_name: true } });
    if (row === null) return null;
    return (row.display_name ?? '').trim() || (row.legal_name ?? '').trim() || row.name;
  }

  // Platform-Console Increment-2 PR-1 — the lifecycle status read used by the
  // transition service to load the current state before validating a transition.
  // Returns null for an unknown tenant (caller maps to NOT_FOUND).
  async findLifecycleById(
    id: string,
  ): Promise<{ id: string; status: string; is_active: boolean } | null> {
    const row = await this.prisma.tenant.findUnique({
      where: { id },
      select: { id: true, status: true, is_active: true },
    });
    return row === null ? null : row;
  }

  // Inc-3 PR-3.8 (A) — dashboard status counts. Groups tenants by lifecycle
  // status, EXCLUDING the platform sentinel tenant (infrastructure, not estate).
  // The sentinel has no flag/column — its fixed UUID is the sole identifier, so
  // exclusion is `id != <sentinel>` (the caller passes PLATFORM_TENANT_SENTINEL_ID).
  // Returns only the statuses that actually occur; the service zero-fills the full
  // TENANT_STATUSES set so a status with no tenants still reports a count of 0.
  async countTenantsByStatus(
    excludeId: string,
  ): Promise<{ status: string; count: number }[]> {
    const groups = await this.prisma.tenant.groupBy({
      by: ['status'],
      where: { id: { not: excludeId } },
      _count: { _all: true },
    });
    return groups.map((g) => ({ status: g.status, count: g._count._all }));
  }

  // Inc-3 PR-3.8 (A) — the onboarding funnel: PROVISIONED tenants (created but
  // not yet activated), oldest-first so the most-stuck sit at the top, capped.
  // Sentinel excluded for symmetry with the counts (it is ACTIVE, so already out).
  // created_at is the age anchor the FE renders; invited-state is derived
  // separately (audit-ledger probe) by the service.
  async findOnboardingProvisioned(
    excludeId: string,
    limit: number,
  ): Promise<{ id: string; name: string; created_at: string }[]> {
    const rows = await this.prisma.tenant.findMany({
      where: { status: 'PROVISIONED', id: { not: excludeId } },
      orderBy: { created_at: 'asc' },
      take: limit,
      select: { id: true, name: true, created_at: true },
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      created_at: r.created_at.toISOString(),
    }));
  }

  // Inc-3 PR-3.8 (A) — resolve tenant display names for a set of ids. The
  // recent-activity feed shows the tenant name, but audit rows carry only
  // tenant_id; this is one indexed IN read returning an id→name map. Empty in →
  // empty map (no query).
  async findNamesByIds(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.prisma.tenant.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  // Document Templates slice 1 (PO ruling 2026-10-16) — the tenant's LEGAL name
  // (Tenant.legal_name), the authority for the RTR `recruiting_company.name`
  // binding. Distinct from findNamesByIds (workspace `name`, used by the platform
  // dashboard). Returns null when the tenant is unknown or has no legal name on
  // record — callers must fail closed, never substitute name/display_name.
  async findLegalNameById(id: string): Promise<string | null> {
    const row = await this.prisma.tenant.findUnique({
      where: { id },
      select: { legal_name: true },
    });
    const legal = row?.legal_name?.trim() ?? '';
    return legal.length > 0 ? legal : null;
  }

  // DOC-TEMPLATE-ADMIN-RTR-1 A1 §2.4 — the tenant-profile branding read for template
  // letterheads: the stored logo URL + the names (workspace / branding / legal). Null when
  // the tenant is unknown. Read-only; callers choose the name precedence.
  // DOC-TEMPLATE-LIB-1 T-3 (§4.3) — extended with the tenant-profile ADDRESS columns, the
  // source of the organization.address_* template variables.
  // TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 5, L-2 — and the tenant `kind`: for a PERSONAL
  // tenant the name printed as organization.name is the account holder's, never the handle.
  async findBrandingById(id: string): Promise<{
    name: string;
    kind: string;
    display_name: string | null;
    legal_name: string | null;
    logo_url: string | null;
    address_line1: string | null;
    address_line2: string | null;
    city: string | null;
    state_province: string | null;
    postal_code: string | null;
    country_code: string | null;
  } | null> {
    return this.prisma.tenant.findUnique({
      where: { id },
      select: {
        name: true,
        kind: true,
        display_name: true,
        legal_name: true,
        logo_url: true,
        address_line1: true,
        address_line2: true,
        city: true,
        state_province: true,
        postal_code: true,
        country_code: true,
      },
    });
  }

  // Platform-Console Increment-2 PR-1 — the lifecycle status write. Sets status +
  // status_changed_at + reason columns + whatever milestone/retention columns the
  // caller computed for this transition. Transition legality is enforced by the
  // TenantService (this is the persistence step only).
  async updateStatus(
    id: string,
    patch: {
      status: string;
      status_reason_code: string | null;
      status_reason_text: string | null;
      status_changed_at: Date;
      owner_accepted_at?: Date;
      activated_at?: Date;
      suspended_at?: Date;
      offboarding_started_at?: Date;
      closed_at?: Date;
      retention_policy_code?: string | null;
      retention_delete_after?: Date | null;
    },
  ): Promise<void> {
    await this.prisma.tenant.update({ where: { id }, data: patch });
  }

  // Settings Rebuild Directive 3 — tenant-profile read/update. tenant_id is
  // always the caller's own (pinned from the JWT at the controller); there is
  // no cross-tenant path. Returns null for a missing/unknown tenant.
  async findProfileById(id: string): Promise<TenantProfileRow | null> {
    const row = await this.prisma.tenant.findUnique({ where: { id } });
    return row === null ? null : toProfileRow(row);
  }

  async updateProfile(
    id: string,
    patch: Record<string, string | null>,
  ): Promise<TenantProfileRow> {
    const row = await this.prisma.tenant.update({ where: { id }, data: patch });
    return toProfileRow(row);
  }

  // Domain-Enforcement P2b — the DNS-verification read. tenant_id is always the
  // caller's own (pinned from the JWT at the controller); no cross-tenant path.
  // Returns null for a missing/unknown tenant. allowed_domain (the P1 column) is
  // carried alongside the verification state because the record-to-publish is
  // derived from it.
  async findDomainVerificationById(
    id: string,
  ): Promise<DomainVerificationRow | null> {
    const row = await this.prisma.tenant.findUnique({
      where: { id },
      select: {
        id: true,
        allowed_domain: true,
        domain_verification_status: true,
        domain_verification_token: true,
        domain_verified_at: true,
        domain_token_issued_at: true,
      },
    });
    return row === null ? null : row;
  }

  // Domain-Enforcement P2b — the DNS-verification write (mint token → PENDING;
  // check match → VERIFIED). Only the verification columns are touched.
  async updateDomainVerification(
    id: string,
    patch: {
      domain_verification_status?: string;
      domain_verification_token?: string | null;
      domain_verified_at?: Date | null;
      domain_token_issued_at?: Date | null;
    },
  ): Promise<DomainVerificationRow> {
    const row = await this.prisma.tenant.update({
      where: { id },
      data: patch,
      select: {
        id: true,
        allowed_domain: true,
        domain_verification_status: true,
        domain_verification_token: true,
        domain_verified_at: true,
        domain_token_issued_at: true,
      },
    });
    return row;
  }
}

export interface DomainVerificationRow {
  id: string;
  allowed_domain: string | null;
  domain_verification_status: string;
  domain_verification_token: string | null;
  domain_verified_at: Date | null;
  domain_token_issued_at: Date | null;
}

// Platform-Console Increment-2 PR-1.5 (A1) — the platform-operator list row.
// Distinct from TenantDto: it carries the lifecycle-snapshot columns an operator
// needs to triage the estate (status + reason + the activated/suspended
// milestones) and the slug, but NOT the profile/domain fields. Capability
// summary stays on the detail endpoint (PR-1), not the list. Timestamps are
// serialized to ISO strings at the repository boundary (the DTO convention).
export interface PlatformTenantListRow {
  id: string;
  name: string;
  // IC-4 PR-9 — BUSINESS | PERSONAL (lifecycle-triage column).
  kind: string;
  slug: string | null;
  status: string;
  status_reason_code: string | null;
  status_changed_at: string;
  is_active: boolean;
  created_at: string;
  activated_at: string | null;
  suspended_at: string | null;
}

function toPlatformTenantListRow(row: {
  id: string;
  name: string;
  slug: string | null;
  status: string;
  status_reason_code: string | null;
  status_changed_at: Date;
  is_active: boolean;
  created_at: Date;
  activated_at: Date | null;
  suspended_at: Date | null;
  kind: string;
}): PlatformTenantListRow {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    slug: row.slug,
    status: row.status,
    status_reason_code: row.status_reason_code,
    status_changed_at: row.status_changed_at.toISOString(),
    is_active: row.is_active,
    created_at: row.created_at.toISOString(),
    activated_at: row.activated_at === null ? null : row.activated_at.toISOString(),
    suspended_at: row.suspended_at === null ? null : row.suspended_at.toISOString(),
  };
}

type TenantRow = {
  id: string;
  name: string;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
  // Subdomain-Identity Directive B — carried so findActiveBySlug surfaces it to
  // the login redirect for Home Realm Discovery.
  identity_provider: string | null;
  // Platform-Console Increment-2 PR-1 — the lifecycle status.
  status: string;
  // IC-4 PR-9 — BUSINESS | PERSONAL.
  kind: string;
};

export interface TenantProfileRow {
  id: string;
  name: string;
  legal_name: string | null;
  display_name: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state_province: string | null;
  postal_code: string | null;
  country_code: string | null;
  tax_id: string | null;
  registration_number: string | null;
  primary_contact_name: string | null;
  primary_contact_email: string | null;
  primary_contact_phone: string | null;
  logo_url: string | null;
  updated_at: Date;
}

function toProfileRow(row: {
  id: string;
  name: string;
  legal_name: string | null;
  display_name: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state_province: string | null;
  postal_code: string | null;
  country_code: string | null;
  tax_id: string | null;
  registration_number: string | null;
  primary_contact_name: string | null;
  primary_contact_email: string | null;
  primary_contact_phone: string | null;
  logo_url: string | null;
  updated_at: Date;
}): TenantProfileRow {
  return {
    id: row.id,
    name: row.name,
    legal_name: row.legal_name,
    display_name: row.display_name,
    address_line1: row.address_line1,
    address_line2: row.address_line2,
    city: row.city,
    state_province: row.state_province,
    postal_code: row.postal_code,
    country_code: row.country_code,
    tax_id: row.tax_id,
    registration_number: row.registration_number,
    primary_contact_name: row.primary_contact_name,
    primary_contact_email: row.primary_contact_email,
    primary_contact_phone: row.primary_contact_phone,
    logo_url: row.logo_url,
    updated_at: row.updated_at,
  };
}

function toTenantDto(row: TenantRow): TenantDto {
  return {
    id: row.id,
    name: row.name,
    is_active: row.is_active,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    identity_provider: row.identity_provider,
    status: row.status,
    kind: row.kind,
  };
}

/** SUBDOMAIN-1 S-2 — a unique violation on Tenant_slug_key (P2002 naming the slug). */
export function isSlugUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  if ((err as { code?: unknown }).code !== 'P2002') return false;
  let meta = '';
  try {
    meta = JSON.stringify((err as { meta?: unknown }).meta ?? {});
  } catch {
    meta = '';
  }
  return /slug/.test(meta);
}
