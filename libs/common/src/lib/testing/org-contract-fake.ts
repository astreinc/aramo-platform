import { randomUUID } from 'node:crypto';

import {
  ORG_ROLES_REPLACE_CALLER_POLICY_V1,
  ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1,
  orgAuditEventRequestProblem,
  type OrgAccountHolderV1,
  type OrgAuditEventRequestV1,
  type OrgBillingRegionLockRequestV1,
  type OrgDomainClaimOperatorViewV1,
  type OrgIdentityCommands,
  type OrgIdentityDirectory,
  type OrgMembershipV1,
  type OrgMeV1,
  type OrgProductAvailabilityV1,
  type OrgRolesReplaceRequestV1,
  type OrgS2sProductCaller,
  type OrgSignCustomRoleMemberRequestV1,
  type OrgSignCustomRoleV1,
  type OrgSignInDirectory,
  type OrgSignRetentionDirectory,
  type OrgTenantBrandingV1,
  type OrgTenantProfileV1,
  type OrgTenantStatusV1,
  type OrgTenantUserV1,
  type OrgTenantV1,
  type OrgUserV1,
  type OrgVerifiedEmailDirectory,
} from '@aramo/org-connections';

import { AramoError } from '../errors/aramo-error.js';
import type { ErrorCode } from '../errors/error-codes.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-8 (S7).
//
// The ONE shared contract fake: an in-memory org-service. A spec of a service other than org-service binds
// the org contract ports it consumes to the facades of ONE InMemoryOrgService and seeds organization facts
// through its seed helpers, in place of seeded identity tables. It answers:
//   - R-1  the effective authorization (`authorization`: resolve / resolveCurrent): version check, RBAC
//          union (tenant-wide ∪ site-matched memberships), Sign custom role scopes for consumer `sign`, the
//          consumer scope policy (a hook: libs/common cannot import @aramo/identity-contracts, so the spec's
//          harness passes `filterScopesForConsumer`), and the live `sign` capability for consumer `sign`;
//   - R-3  the read contracts (`directory`, `tenantStatus`, `branding`, `displayName`, `signRetention`,
//          `planAccess` (COMMERCE_PLAN_ACCESS), `verifiedEmail`, `signIn` reads, and the platform console reads in org-contract-fake-platform.ts);
//   - R-4  the commands (`commands(caller)`, `audit(caller)`, `signIn` writes, the platform commands and the
//          privacy commands in org-contract-fake-privacy.ts).
// The org-service owner specs cover the real behaviour of every route (R-8 owner coverage); this fake keeps
// the contract shapes and the rules a consumer relies on (fail-closed unresolvable, stale on a version
// bump, refusals as the AramoError the consumer re-raises). It never touches a database.

export type FakeClock = () => Date;

export interface OrgContractFakeOptions {
  /** The fixed passwordless-portal scope set (consumer `portal` is resolved without RBAC, version 1). */
  portalScopes?: readonly string[];
  /** The consumer scope policy (pass @aramo/identity-contracts filterScopesForConsumer). Default: unchanged. */
  consumerScopes?: (q: { consumer: string; scopes: string[]; tenantHasEsign: boolean }) => string[];
  /** The clock every timestamp is taken from. Default: the wall clock. */
  now?: FakeClock;
}

export interface FakeTenant {
  tenant_id: string;
  kind: string;
  status: string;
  is_active: boolean;
  name: string;
  display_name: string | null;
  legal_name: string | null;
  slug: string | null;
  legal_hold: boolean;
  billing_country: string | null;
  billing_region: string | null;
  domain_authoritative: boolean;
  profile: OrgTenantProfileV1;
  logo_url: string | null;
  /** The pinned sign-in provider and whether the tenant enforces it. */
  identity_provider: string | null;
  idp_enforced: boolean;
  status_reason_code: string | null;
  owner_invite_sent: boolean;
  created_at: Date;
  updated_at: Date;
  status_changed_at: Date;
  activated_at: Date | null;
  suspended_at: Date | null;
  closed_at: Date | null;
  /** Entitled product capabilities (`sign`, `ats`, …): consumer `sign` reads `sign` live. */
  capabilities: Set<string>;
  /** The /v1/me/products answer for this tenant. */
  products: OrgProductAvailabilityV1[];
}

export interface FakeUser {
  user_id: string;
  tenant_id: string;
  email: string;
  display_name: string | null;
  phone_e164: string | null;
  is_active: boolean;
  email_verified: boolean;
  cognito_sub: string | null;
  deactivated_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface FakeMembership {
  membership_id: string;
  tenant_id: string;
  user_id: string;
  /** null = tenant-wide. */
  site_id: string | null;
  is_active: boolean;
  invite_status: string;
  role_keys: string[];
  deactivated_at: Date | null;
  updated_at: Date;
}

export interface FakeSignCustomRole {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  scope_keys: string[];
  members: Set<string>;
  created_at: Date;
  updated_at: Date;
}

export interface FakeTeam {
  team_id: string;
  tenant_id: string;
  name: string;
  is_active: boolean;
  member_user_ids: string[];
}

export interface FakeAuditEvent {
  id: string;
  caller: OrgS2sProductCaller | 'org';
  tenant_id: string | null;
  actor_type: string;
  actor_id: string | null;
  event_type: string;
  subject_id: string;
  event_payload: Record<string, unknown>;
  request_id: string | null;
  created_at: Date;
}

/** A command or read the fake received (the spec's oracle for "what did the consumer ask org-service"). */
export interface FakeCall {
  port: string;
  method: string;
  args: unknown;
}

export type TenantSeed = Partial<Omit<FakeTenant, 'capabilities' | 'profile'>> & {
  tenant_id: string;
  capabilities?: readonly string[];
  profile?: Partial<OrgTenantProfileV1>;
};
export type UserSeed = Partial<FakeUser> & { user_id: string; tenant_id: string; email?: string };
export type MembershipSeed = Partial<FakeMembership> & { tenant_id: string; user_id: string };

const EMPTY_PROFILE: OrgTenantProfileV1 = {
  address_line1: null,
  address_line2: null,
  city: null,
  state_province: null,
  postal_code: null,
  country_code: null,
  primary_contact_email: null,
};

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());
const sorted = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();

/** The refusal a consumer's client re-raises (same code, status and details as org-service's envelope). */
export function orgFakeRefusal(code: ErrorCode, message: string, status: number, details: Record<string, unknown> = {}, requestId = 'org-contract-fake'): AramoError {
  return new AramoError(code, message, status, { requestId, details });
}

/** The structural CommercePlanAccess (@aramo/commerce-contracts) the fake serves. */
export interface FakeCommercePlanAccess {
  getCapabilities(tenant_id: string): Promise<Set<string>>;
  listTenantIdsWithCapability(capability: string): Promise<string[]>;
  grantCapabilities(req: { tenant_id: string; capabilities: readonly string[]; granted_source: string; granted_by?: string | null }): Promise<{ granted: string[]; already_held: string[]; withheld_revoked: string[] }>;
}

export class InMemoryOrgService {
  readonly tenants = new Map<string, FakeTenant>();
  readonly users = new Map<string, FakeUser>();
  readonly memberships: FakeMembership[] = [];
  /** role key → its scope keys (the role catalog). */
  readonly roleScopes = new Map<string, string[]>();
  readonly signCustomRoles = new Map<string, FakeSignCustomRole>();
  readonly authzVersions = new Map<string, number>();
  readonly managementEdges: Array<{ tenant_id: string; manager_user_id: string; report_user_id: string }> = [];
  readonly teams: FakeTeam[] = [];
  readonly auditEvents: FakeAuditEvent[] = [];
  readonly calls: FakeCall[] = [];
  /** Verified-email matches (sign-in links are auth-service's; the fake answers what the spec seeds). */
  readonly verifiedEmails = new Map<string, { user_id: string; tenant_id: string }>();
  /** platform-admin's domain-claim operator views (seed with `domainClaims.set`). */
  readonly domainClaims = new Map<string, OrgDomainClaimOperatorViewV1>();
  /** Personal pilot invites issued through the platform console (only the code hash is kept). */
  readonly personalInvites: Array<{ email: string; code_hash: string; issued_by: string }> = [];
  /** When true every read/command fails the way an unreachable org-service does (R-1: unresolvable). */
  unavailable = false;

  readonly portalScopes: readonly string[];
  readonly now: FakeClock;
  private readonly consumerScopes: NonNullable<OrgContractFakeOptions['consumerScopes']>;

  constructor(options: OrgContractFakeOptions = {}) {
    this.portalScopes = options.portalScopes ?? [];
    this.now = options.now ?? (() => new Date());
    this.consumerScopes = options.consumerScopes ?? ((q) => q.scopes);
  }

  // ── seed helpers ────────────────────────────────────────────────────────────────────────────────

  /** Adds (or replaces) role catalog entries: role key → scope keys. */
  defineRoles(roles: Record<string, readonly string[]>): this {
    for (const [k, s] of Object.entries(roles)) this.roleScopes.set(k, [...s]);
    return this;
  }

  /** Creates or updates a tenant (defaults: BUSINESS, ACTIVE, active, name = 'tenant-<id prefix>'). */
  seedTenant(seed: TenantSeed): FakeTenant {
    const prior = this.tenants.get(seed.tenant_id);
    const at = this.now();
    const { capabilities, profile, ...rest } = seed;
    const t: FakeTenant = {
      kind: 'BUSINESS',
      status: 'ACTIVE',
      is_active: true,
      name: `tenant-${seed.tenant_id.slice(0, 8)}`,
      display_name: null,
      legal_name: null,
      slug: null,
      legal_hold: false,
      billing_country: null,
      billing_region: null,
      domain_authoritative: false,
      logo_url: null,
      identity_provider: null,
      idp_enforced: false,
      status_reason_code: null,
      owner_invite_sent: false,
      created_at: at,
      updated_at: at,
      status_changed_at: at,
      activated_at: null,
      suspended_at: null,
      closed_at: null,
      products: [],
      ...prior,
      ...rest,
      profile: { ...EMPTY_PROFILE, ...prior?.profile, ...profile },
      capabilities: new Set(capabilities ?? prior?.capabilities ?? []),
    };
    this.tenants.set(t.tenant_id, t);
    return t;
  }

  /** Creates or updates a user (the tenant is seeded too when unknown). */
  seedUser(seed: UserSeed): FakeUser {
    if (!this.tenants.has(seed.tenant_id)) this.seedTenant({ tenant_id: seed.tenant_id });
    const prior = this.users.get(seed.user_id);
    const at = this.now();
    const u: FakeUser = {
      email: `${seed.user_id.slice(0, 8)}@example.test`,
      display_name: null,
      phone_e164: null,
      is_active: true,
      email_verified: true,
      cognito_sub: null,
      deactivated_at: null,
      created_at: at,
      updated_at: at,
      ...prior,
      ...seed,
    } as FakeUser;
    this.users.set(u.user_id, u);
    return u;
  }

  /** Creates or updates the membership of (tenant, user, site) (the user is seeded too when unknown). */
  seedMembership(seed: MembershipSeed): FakeMembership {
    if (!this.users.has(seed.user_id)) this.seedUser({ user_id: seed.user_id, tenant_id: seed.tenant_id });
    if (!this.tenants.has(seed.tenant_id)) this.seedTenant({ tenant_id: seed.tenant_id });
    const site = seed.site_id ?? null;
    const prior = this.memberships.find((m) => m.tenant_id === seed.tenant_id && m.user_id === seed.user_id && m.site_id === site);
    const m: FakeMembership = {
      membership_id: randomUUID(),
      is_active: true,
      invite_status: 'ACTIVE',
      role_keys: [],
      deactivated_at: null,
      updated_at: this.now(),
      ...prior,
      ...seed,
      site_id: site,
    };
    if (prior === undefined) this.memberships.push(m);
    else Object.assign(prior, m);
    return prior ?? m;
  }

  /**
   * One call for the common case: a tenant member holding `role_keys` (and, optionally, `scopes` through a
   * per-user synthetic role so a spec can grant exact scopes without a catalog).
   */
  seedMember(seed: { tenant_id: string; user_id: string; role_keys?: string[]; scopes?: readonly string[]; email?: string; display_name?: string | null; site_id?: string | null }): FakeMembership {
    this.seedUser({ user_id: seed.user_id, tenant_id: seed.tenant_id, ...(seed.email === undefined ? {} : { email: seed.email }), ...(seed.display_name === undefined ? {} : { display_name: seed.display_name }) });
    const role_keys = [...(seed.role_keys ?? [])];
    if (seed.scopes !== undefined) {
      const key = `fake_${seed.user_id.replace(/-/g, '').slice(0, 24)}`;
      this.roleScopes.set(key, [...seed.scopes]);
      role_keys.push(key);
    }
    return this.seedMembership({ tenant_id: seed.tenant_id, user_id: seed.user_id, role_keys, site_id: seed.site_id ?? null });
  }

  grantCapability(tenant_id: string, ...capabilities: string[]): this {
    const t = this.tenants.get(tenant_id) ?? this.seedTenant({ tenant_id });
    for (const c of capabilities) t.capabilities.add(c);
    return this;
  }

  revokeCapability(tenant_id: string, capability: string): this {
    this.tenants.get(tenant_id)?.capabilities.delete(capability);
    return this;
  }

  addManagementEdge(tenant_id: string, manager_user_id: string, report_user_id: string): this {
    this.managementEdges.push({ tenant_id, manager_user_id, report_user_id });
    return this;
  }

  seedTeam(team: Partial<FakeTeam> & { tenant_id: string; member_user_ids: string[] }): FakeTeam {
    const t: FakeTeam = { team_id: randomUUID(), name: 'team', is_active: true, ...team };
    this.teams.push(t);
    return t;
  }

  seedSignCustomRole(role: { tenant_id: string; name: string; scope_keys: string[]; description?: string | null; member_user_ids?: string[]; id?: string }): FakeSignCustomRole {
    const at = this.now();
    const r: FakeSignCustomRole = {
      id: role.id ?? randomUUID(),
      tenant_id: role.tenant_id,
      name: role.name,
      description: role.description ?? null,
      scope_keys: [...role.scope_keys],
      members: new Set(role.member_user_ids ?? []),
      created_at: at,
      updated_at: at,
    };
    this.signCustomRoles.set(r.id, r);
    return r;
  }

  /** The current authorization version of (tenant, principal) (1 when never bumped, as org-service). */
  authzVersion(tenant_id: string, principal_id: string): number {
    return this.authzVersions.get(`${tenant_id}:${principal_id}`) ?? 1;
  }

  setAuthzVersion(tenant_id: string, principal_id: string, version: number): this {
    this.authzVersions.set(`${tenant_id}:${principal_id}`, version);
    return this;
  }

  /** Revocation: the principal's next request with an older token is `stale`. */
  bumpAuthzVersion(tenant_id: string, principal_id: string): number {
    const v = this.authzVersion(tenant_id, principal_id) + 1;
    this.setAuthzVersion(tenant_id, principal_id, v);
    return v;
  }

  // ── derived facts ───────────────────────────────────────────────────────────────────────────────

  /** The tenant's earliest active tenant_owner membership's user, or null. */
  ownerOf(tenant_id: string): string | null {
    return this.memberships.find((m) => m.tenant_id === tenant_id && m.is_active && m.role_keys.includes('tenant_owner'))?.user_id ?? null;
  }

  /** The scope union of the principal's active memberships (tenant-wide ∪ site-matched). */
  scopesOf(tenant_id: string, user_id: string, site_id?: string): string[] {
    const user = this.users.get(user_id);
    if (user !== undefined && !user.is_active) return [];
    const out = new Set<string>();
    for (const m of this.memberships) {
      if (m.tenant_id !== tenant_id || m.user_id !== user_id || !m.is_active) continue;
      if (m.site_id !== null && m.site_id !== site_id) continue;
      for (const k of m.role_keys) for (const s of this.roleScopes.get(k) ?? []) out.add(s);
    }
    return sorted(out);
  }

  roleKeysOf(tenant_id: string, user_id: string): string[] {
    return sorted(this.memberships.filter((m) => m.tenant_id === tenant_id && m.user_id === user_id && m.is_active).flatMap((m) => m.role_keys));
  }

  private membershipOf(tenant_id: string, user_id: string): FakeMembership | undefined {
    return this.memberships.find((m) => m.tenant_id === tenant_id && m.user_id === user_id && m.site_id === null) ?? this.memberships.find((m) => m.tenant_id === tenant_id && m.user_id === user_id);
  }

  private signCustomScopesOf(tenant_id: string, user_id: string): string[] {
    return [...this.signCustomRoles.values()].filter((r) => r.tenant_id === tenant_id && r.members.has(user_id)).flatMap((r) => r.scope_keys);
  }

  private record(port: string, method: string, args: unknown): void {
    this.calls.push({ port, method, args });
    if (this.unavailable) throw orgFakeRefusal('INTERNAL_ERROR', 'org-service is not available (fake)', 503, { reason: 'org_service_unavailable' });
  }

  private tenantV1(t: FakeTenant): OrgTenantV1 {
    return {
      tenant_id: t.tenant_id,
      kind: t.kind,
      status: t.status,
      is_active: t.is_active,
      name: t.name,
      display_name: t.display_name,
      legal_name: t.legal_name,
      organization_name: t.display_name ?? t.legal_name ?? t.name,
      slug: t.slug,
      legal_hold: t.legal_hold,
      owner_user_id: this.ownerOf(t.tenant_id),
      profile: { ...t.profile },
      created_at: t.created_at.toISOString(),
      billing_country: t.billing_country,
      domain_authoritative: t.domain_authoritative,
    };
  }

  private userV1(u: FakeUser): OrgUserV1 {
    return { user_id: u.user_id, tenant_id: u.tenant_id, email: u.email, display_name: u.display_name, is_active: u.is_active, deactivated_at: iso(u.deactivated_at) };
  }

  private membershipV1(m: FakeMembership): OrgMembershipV1 {
    return {
      membership_id: m.membership_id,
      user_id: m.user_id,
      tenant_id: m.tenant_id,
      is_active: m.is_active,
      invite_status: m.invite_status,
      deactivated_at: iso(m.deactivated_at),
      role_keys: sorted(m.role_keys),
      scopes: m.is_active ? this.scopesOf(m.tenant_id, m.user_id, m.site_id ?? undefined) : [],
    };
  }

  private writeAudit(caller: FakeAuditEvent['caller'], e: OrgAuditEventRequestV1, request_id: string | null): { id: string } {
    const ev: FakeAuditEvent = { id: randomUUID(), caller, ...e, request_id, created_at: this.now() };
    this.auditEvents.push(ev);
    return { id: ev.id };
  }

  /** The audit events of one type (the spec's oracle). */
  auditOf(event_type: string): FakeAuditEvent[] {
    return this.auditEvents.filter((e) => e.event_type === event_type);
  }

  // ── R-1: the effective authorization ────────────────────────────────────────────────────────────

  readonly authorization = {
    resolve: async (input: { tenant_id: string; principal_id: string; consumer_type: string; site_id?: string; token_authz_version: number | null }): Promise<{ status: 'ok'; scopes: string[]; capabilities?: string[] } | { status: 'stale' } | { status: 'unresolvable' }> => {
      this.calls.push({ port: 'authorization', method: 'resolve', args: input });
      if (input.consumer_type === 'portal') {
        return input.token_authz_version === 1 ? { status: 'ok', scopes: [...this.portalScopes] } : { status: 'stale' };
      }
      if (this.unavailable) return { status: 'unresolvable' };
      if (input.token_authz_version !== null && input.token_authz_version !== this.authzVersion(input.tenant_id, input.principal_id)) return { status: 'stale' };
      let scopes = this.scopesOf(input.tenant_id, input.principal_id, input.site_id);
      if (input.consumer_type === 'sign') scopes = sorted([...scopes, ...this.signCustomScopesOf(input.tenant_id, input.principal_id)]);
      const tenantHasEsign = input.consumer_type === 'sign' && (this.tenants.get(input.tenant_id)?.capabilities.has('sign') ?? false);
      const out = this.consumerScopes({ consumer: input.consumer_type, scopes, tenantHasEsign });
      if (input.consumer_type !== 'sign') return { status: 'ok', scopes: out };
      // COMMERCE-OWNER-1 R-4 — consumer sign: the plan capabilities ride along (as the real resolver).
      return { status: 'ok', scopes: out, capabilities: sorted([...(this.tenants.get(input.tenant_id)?.capabilities ?? [])]) };
    },
    /** sign-service's delegated-grant refresh: the current version, no token. */
    resolveCurrent: async (input: { tenant_id: string; principal_id: string; consumer_type: string; site_id?: string }) =>
      this.authorization.resolve({ ...input, token_authz_version: this.authzVersion(input.tenant_id, input.principal_id) }),
  };

  // ── R-3: the read contracts ─────────────────────────────────────────────────────────────────────

  readonly directory: OrgIdentityDirectory = {
    user: async (q) => {
      this.record('directory', 'user', q);
      const u = this.users.get(q.user_id);
      return u === undefined || u.tenant_id !== q.tenant_id ? null : this.userV1(u);
    },
    users: async (q) => {
      this.record('directory', 'users', q);
      return [...new Set(q.user_ids)].map((id) => this.users.get(id)).filter((u): u is FakeUser => u !== undefined && u.tenant_id === q.tenant_id).map((u) => this.userV1(u));
    },
    userByEmail: async (q) => {
      this.record('directory', 'userByEmail', q);
      const u = [...this.users.values()].find((x) => x.email.toLowerCase() === q.email.toLowerCase());
      return u === undefined ? null : { user_id: u.user_id, is_active: u.is_active };
    },
    tenant: async (q) => {
      this.record('directory', 'tenant', q);
      const t = this.tenants.get(q.tenant_id);
      return t === undefined ? null : this.tenantV1(t);
    },
    tenantBySlug: async (q) => {
      this.record('directory', 'tenantBySlug', q);
      const t = [...this.tenants.values()].find((x) => x.slug !== null && x.slug === q.slug);
      return t === undefined ? null : this.tenantV1(t);
    },
    membership: async (q) => {
      this.record('directory', 'membership', q);
      const m = this.membershipOf(q.tenant_id, q.user_id);
      return m === undefined ? null : this.membershipV1(m);
    },
    tenantUsers: async (q) => {
      this.record('directory', 'tenantUsers', q);
      const all: OrgTenantUserV1[] = this.memberships
        .filter((m) => m.tenant_id === q.tenant_id && m.site_id === null)
        .map((m) => {
          const u = this.users.get(m.user_id);
          return {
            membership_id: m.membership_id,
            user_id: m.user_id,
            tenant_id: m.tenant_id,
            is_active: m.is_active,
            invite_status: m.invite_status,
            deactivated_at: iso(m.deactivated_at),
            role_keys: sorted(m.role_keys),
            email: u?.email ?? '',
            display_name: u?.display_name ?? null,
          };
        })
        .sort((a, b) => (a.display_name ?? '').localeCompare(b.display_name ?? '') || a.user_id.localeCompare(b.user_id));
      const start = q.cursor === undefined || q.cursor === null ? 0 : Number(q.cursor);
      const limit = q.limit ?? 500;
      const items = all.slice(start, start + limit);
      return { tenant_id: q.tenant_id, items, next_cursor: start + limit < all.length ? String(start + limit) : null };
    },
    seats: async (q) => {
      this.record('directory', 'seats', q);
      const used = new Set(
        this.memberships
          .filter((m) => m.tenant_id === q.tenant_id && m.is_active && m.invite_status !== 'INVITED' && m.role_keys.some((k) => this.isSignSeatRole(k)))
          .map((m) => m.user_id),
      ).size;
      return { tenant_id: q.tenant_id, product: 'sign', used };
    },
    idpPolicy: async (q) => {
      this.record('directory', 'idpPolicy', q);
      const t = this.tenants.get(q.tenant_id);
      return { tenant_id: q.tenant_id, enforced: t?.idp_enforced ?? false, pin: t?.identity_provider ?? null };
    },
    visibility: async (q) => {
      this.record('directory', 'visibility', q);
      const reports = new Set<string>();
      let frontier = [q.principal_id];
      for (let depth = 0; depth < q.max_depth && frontier.length > 0; depth++) {
        const next: string[] = [];
        for (const mgr of frontier) {
          for (const e of this.managementEdges) {
            if (e.tenant_id === q.tenant_id && e.manager_user_id === mgr && !reports.has(e.report_user_id) && e.report_user_id !== q.principal_id) {
              reports.add(e.report_user_id);
              next.push(e.report_user_id);
            }
          }
        }
        frontier = next;
      }
      const team_ids = this.teams.filter((t) => t.tenant_id === q.tenant_id && t.is_active && t.member_user_ids.includes(q.principal_id)).map((t) => t.team_id);
      return { tenant_id: q.tenant_id, principal_id: q.principal_id, report_user_ids: sorted(reports), team_ids: sorted(team_ids) };
    },
    teams: async (q) => {
      this.record('directory', 'teams', q);
      return {
        tenant_id: q.tenant_id,
        teams: this.teams.filter((t) => t.tenant_id === q.tenant_id).map((t) => ({ team_id: t.team_id, name: t.name, is_active: t.is_active, member_user_ids: [...t.member_user_ids] })),
      };
    },
    me: async (q): Promise<OrgMeV1> => {
      this.record('directory', 'me', q);
      const t = this.tenants.get(q.tenant_id);
      const u = this.users.get(q.principal_id);
      const m = this.membershipOf(q.tenant_id, q.principal_id);
      const me =
        t === undefined || u === undefined || m === undefined || !m.is_active
          ? null
          : { user: { display_name: u.display_name, email: u.email }, roles: this.roleKeysOf(q.tenant_id, q.principal_id), tenant: { display_name: t.display_name ?? t.name, status: t.status } };
      return { tenant_id: q.tenant_id, principal_id: q.principal_id, me, products: { tenant_id: q.tenant_id, products: [...(t?.products ?? [])] } };
    },
    accountHolders: async (q) => {
      this.record('directory', 'accountHolders', q);
      const all: OrgAccountHolderV1[] = [...this.users.values()]
        .filter((u) => u.is_active)
        .map((u) => ({ user_id: u.user_id, tenant_id: u.tenant_id, email: u.email, tenant_kind: this.tenants.get(u.tenant_id)?.kind ?? 'BUSINESS' }))
        .filter((h) => q.audience === 'ALL' || h.tenant_kind === 'PERSONAL')
        .sort((a, b) => a.user_id.localeCompare(b.user_id))
        .filter((h) => q.after_user_id === null || h.user_id > q.after_user_id);
      const items = all.slice(0, q.limit);
      return { items, next_after_user_id: all.length > q.limit ? (items[items.length - 1]?.user_id ?? null) : null };
    },
  };

  /** Role keys that occupy a Sign seat (the owner's catalog rule: a role granting any esign: scope, or an owner/admin). */
  isSignSeatRole(role_key: string): boolean {
    if (role_key === 'tenant_owner' || role_key === 'tenant_admin') return true;
    return (this.roleScopes.get(role_key) ?? []).some((s) => s.startsWith('esign:') || s.startsWith('sign:'));
  }

  /** ORG_TENANT_STATUS_READER (ats / documents write freeze; tenant lifecycle reads). */
  readonly tenantStatus = {
    read: async (tenant_id: string): Promise<OrgTenantStatusV1 | null> => {
      this.record('tenantStatus', 'read', { tenant_id });
      const t = this.tenants.get(tenant_id);
      return t === undefined ? null : { tenant_id, kind: t.kind, status: t.status, is_active: t.is_active };
    },
    findLifecycleById: async (tenant_id: string): Promise<{ id: string; status: string; is_active: boolean } | null> => {
      this.record('tenantStatus', 'findLifecycleById', { tenant_id });
      const t = this.tenants.get(tenant_id);
      return t === undefined ? null : { id: tenant_id, status: t.status, is_active: t.is_active };
    },
  };

  /** ORG_BRANDING_READER (documents / ats / sign branding). */
  readonly branding = {
    read: async (tenant_id: string): Promise<OrgTenantBrandingV1 | null> => {
      this.record('branding', 'read', { tenant_id });
      const t = this.tenants.get(tenant_id);
      if (t === undefined) return null;
      const owner = this.ownerOf(tenant_id);
      const p = t.profile;
      return {
        tenant_id,
        name: t.name,
        kind: t.kind,
        display_name: t.display_name,
        legal_name: t.legal_name,
        logo_url: t.logo_url,
        address_line1: p.address_line1,
        address_line2: p.address_line2,
        city: p.city,
        state_province: p.state_province,
        postal_code: p.postal_code,
        country_code: p.country_code,
        owner_display_name: owner === null ? null : (this.users.get(owner)?.display_name ?? null),
      };
    },
  };

  /** users/display-name. */
  readonly displayName = {
    read: async (user_id: string): Promise<{ user_id: string; display_name: string | null } | null> => {
      this.record('displayName', 'read', { user_id });
      const u = this.users.get(user_id);
      return u === undefined ? null : { user_id, display_name: u.display_name };
    },
  };

  /**
   * COMMERCE-OWNER-1 F-14 (pulled forward in S2) — the commerce plan-access port (COMMERCE_PLAN_ACCESS, the
   * structural shape of @aramo/commerce-contracts CommercePlanAccess; libs/common takes no commerce edge). It
   * shares the tenants' capability sets with the org fake, so R-1's sign esign check, the R-4 capabilities and
   * every plan read agree. An unknown tenant has none (an empty set, not a refusal). `commerceUnavailable`
   * (independent of `unavailable`) makes every call refuse 503 COMMERCE_SERVICE_UNAVAILABLE (fail closed).
   * Grants never clear a revoked capability: the fake models none (withheld_revoked is always empty).
   */
  readonly planAccess: FakeCommercePlanAccess = {
    getCapabilities: async (tenant_id: string): Promise<Set<string>> => {
      this.recordCommerce('getCapabilities', { tenant_id });
      return new Set(this.tenants.get(tenant_id)?.capabilities ?? []);
    },
    listTenantIdsWithCapability: async (capability: string): Promise<string[]> => {
      this.recordCommerce('listTenantIdsWithCapability', { capability });
      return sorted([...this.tenants.values()].filter((t) => t.capabilities.has(capability)).map((t) => t.tenant_id));
    },
    grantCapabilities: async (req) => {
      this.recordCommerce('grantCapabilities', req);
      const held = this.tenants.get(req.tenant_id)?.capabilities;
      const granted = sorted(req.capabilities.filter((c) => held === undefined || !held.has(c)));
      const already_held = sorted(req.capabilities.filter((c) => held !== undefined && held.has(c)));
      for (const c of granted) held?.add(c);
      return { granted, already_held, withheld_revoked: [] };
    },
  };

  /** COMMERCE-OWNER-1 — when set, the plan-access fake refuses every call (commerce-service down). */
  commerceUnavailable = false;

  private recordCommerce(method: string, args: unknown): void {
    this.calls.push({ port: 'planAccess', method, args });
    if (this.commerceUnavailable) {
      throw orgFakeRefusal('COMMERCE_SERVICE_UNAVAILABLE', 'The plan could not be read; try again shortly.', 503, { reason: 'commerce_unreachable' }, 'commerce-contract-fake');
    }
  }

  /** ORG_SIGN_RETENTION_DIRECTORY (sign-service). */
  readonly signRetention: OrgSignRetentionDirectory = {
    tenantsUnderLegalHold: async () => {
      this.record('signRetention', 'tenantsUnderLegalHold', {});
      return sorted([...this.tenants.values()].filter((t) => t.legal_hold).map((t) => t.tenant_id));
    },
    usersLifecycle: async (q) => {
      this.record('signRetention', 'usersLifecycle', q);
      const seen = new Set<string>();
      const out = [];
      for (const p of q.pairs) {
        const key = `${p.tenant_id}:${p.user_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const t = this.tenants.get(p.tenant_id);
        const m = this.memberships.find((x) => x.tenant_id === p.tenant_id && x.user_id === p.user_id);
        const u = this.users.get(p.user_id);
        const at = q.as_of.getTime();
        out.push({
          tenant_id: p.tenant_id,
          user_id: p.user_id,
          tenant_closed: t !== undefined && t.status === 'CLOSED' && (t.closed_at ?? t.status_changed_at).getTime() <= at,
          membership_inactive: m !== undefined && !m.is_active && (m.deactivated_at ?? m.updated_at).getTime() <= at,
          user_inactive: u !== undefined && u.tenant_id === p.tenant_id && !u.is_active && (u.deactivated_at ?? u.updated_at).getTime() <= at,
        });
      }
      return out;
    },
  };

  /** ORG_VERIFIED_EMAIL_DIRECTORY (sign-service): what the spec seeds in `verifiedEmails`, else an active verified user. */
  readonly verifiedEmail: OrgVerifiedEmailDirectory = {
    verifiedUserByEmail: async (req) => {
      this.record('verifiedEmail', 'verifiedUserByEmail', req);
      const email = req.email.trim().toLowerCase();
      const seeded = this.verifiedEmails.get(email);
      if (seeded !== undefined) return { match: seeded };
      const u = [...this.users.values()].find((x) => x.email.toLowerCase() === email && x.is_active && x.email_verified);
      return { match: u === undefined ? null : { user_id: u.user_id, tenant_id: u.tenant_id } };
    },
  };

  // ── R-4: commands ───────────────────────────────────────────────────────────────────────────────

  /** ORG_AUDIT_EVENT_WRITER for `caller`: the audit route's allowlist check, then the ledger. */
  audit(caller: OrgS2sProductCaller): { write(e: OrgAuditEventRequestV1, requestId?: string): Promise<void>; record(e: OrgAuditEventRequestV1, requestId?: string): Promise<{ id: string }> } {
    const record = async (e: OrgAuditEventRequestV1, requestId?: string): Promise<{ id: string }> => {
      this.record('audit', 'record', e);
      const problem = orgAuditEventRequestProblem(e, caller);
      if (problem !== null) throw orgFakeRefusal('VALIDATION_ERROR', 'The audit event is not one this service may record', 400, { reason: 'invalid_audit_event', field: problem }, requestId);
      return this.writeAudit(caller, e, requestId ?? null);
    };
    return { record, write: async (e, requestId) => void (await record(e, requestId)) };
  }

  /** ORG_IDENTITY_COMMANDS for `caller` (roles/replace, Sign custom roles, billing-region lock). */
  commands(caller: OrgS2sProductCaller): OrgIdentityCommands {
    const customRole = (tenant_id: string, id: string): FakeSignCustomRole => {
      const r = this.signCustomRoles.get(id);
      if (r === undefined || r.tenant_id !== tenant_id) throw orgFakeRefusal('NOT_FOUND', 'The custom role was not found', 404, { reason: 'custom_role_not_found' });
      return r;
    };
    const view = (r: FakeSignCustomRole): OrgSignCustomRoleV1 => ({
      id: r.id,
      name: r.name,
      description: r.description,
      scope_keys: [...r.scope_keys],
      member_count: r.members.size,
      created_at: r.created_at.toISOString(),
      updated_at: r.updated_at.toISOString(),
    });
    const bumpHolders = (r: FakeSignCustomRole): void => {
      for (const u of r.members) this.bumpAuthzVersion(r.tenant_id, u);
    };
    const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    return {
      replaceRoles: async (req: OrgRolesReplaceRequestV1) => {
        this.record('commands', 'replaceRoles', { caller, ...req });
        const policy = ORG_ROLES_REPLACE_CALLER_POLICY_V1[caller];
        if (policy === undefined) throw orgFakeRefusal('INSUFFICIENT_PERMISSIONS', 'This caller may not change roles', 403, { reason: 'caller_role_policy' }, req.request_id);
        const m = this.membershipOf(req.tenant_id, req.user_id);
        if (m === undefined || (!m.is_active && policy.allows_inactive_member !== true)) throw orgFakeRefusal('NOT_FOUND', 'The membership was not found', 404, { reason: 'membership_not_found' }, req.request_id);
        const before = sorted(m.role_keys);
        const after = sorted(req.role_keys);
        const changed = before.join(',') !== after.join(',');
        if (changed) {
          m.role_keys = after;
          m.updated_at = this.now();
          this.bumpAuthzVersion(req.tenant_id, req.user_id);
          this.writeAudit('org', { tenant_id: req.tenant_id, actor_type: req.actor.actor_type, actor_id: req.actor.actor_id, event_type: 'identity.membership.roles_replaced', subject_id: m.membership_id, event_payload: { caller, before, after } }, req.request_id);
        }
        return { tenant_id: req.tenant_id, user_id: req.user_id, membership_id: m.membership_id, before_role_keys: before, role_keys: after, changed };
      },
      signCustomRoles: async (q) => {
        this.record('commands', 'signCustomRoles', q);
        return { tenant_id: q.tenant_id, roles: [...this.signCustomRoles.values()].filter((r) => r.tenant_id === q.tenant_id).map(view) };
      },
      signCustomRoleMembers: async (q) => {
        this.record('commands', 'signCustomRoleMembers', q);
        const ids = sorted(this.memberships.filter((m) => m.tenant_id === q.tenant_id && m.is_active).map((m) => m.user_id));
        return {
          tenant_id: q.tenant_id,
          members: ids.map((user_id) => ({
            user_id,
            email: this.users.get(user_id)?.email ?? null,
            display_name: this.users.get(user_id)?.display_name ?? null,
            role_keys: this.roleKeysOf(q.tenant_id, user_id),
            custom_role_ids: [...this.signCustomRoles.values()].filter((r) => r.tenant_id === q.tenant_id && r.members.has(user_id)).map((r) => r.id),
          })),
        };
      },
      createSignCustomRole: async (req) => {
        this.record('commands', 'createSignCustomRole', req);
        const name = typeof req.name === 'string' ? req.name.trim() : '';
        if (name.length === 0) throw orgFakeRefusal('VALIDATION_ERROR', 'A custom role needs a name', 400, { field: 'name' }, req.request_id);
        if ([...this.signCustomRoles.values()].some((r) => r.tenant_id === req.tenant_id && r.name.toLowerCase() === name.toLowerCase())) {
          throw orgFakeRefusal('SIGN_CUSTOM_ROLE_CONFLICT', 'A custom role with this name already exists', 409, {}, req.request_id);
        }
        const r = this.seedSignCustomRole({ tenant_id: req.tenant_id, name, scope_keys: strArr(req.scope_keys), description: typeof req.description === 'string' ? req.description : null });
        return { tenant_id: req.tenant_id, role: view(r) };
      },
      updateSignCustomRole: async (req) => {
        this.record('commands', 'updateSignCustomRole', req);
        const r = customRole(req.tenant_id, req.custom_role_id);
        if (typeof req.name === 'string') r.name = req.name.trim();
        if (req.description !== undefined) r.description = typeof req.description === 'string' ? req.description : null;
        if (req.scope_keys !== undefined) {
          r.scope_keys = strArr(req.scope_keys);
          bumpHolders(r);
        }
        r.updated_at = this.now();
        return { tenant_id: req.tenant_id, role: view(r) };
      },
      deleteSignCustomRole: async (req) => {
        this.record('commands', 'deleteSignCustomRole', req);
        const r = customRole(req.tenant_id, req.custom_role_id);
        bumpHolders(r);
        this.signCustomRoles.delete(r.id);
        return { tenant_id: req.tenant_id, deleted: true };
      },
      assignSignCustomRole: async (req: OrgSignCustomRoleMemberRequestV1) => {
        this.record('commands', 'assignSignCustomRole', req);
        const r = customRole(req.tenant_id, req.custom_role_id);
        if (this.membershipOf(req.tenant_id, req.user_id) === undefined) throw orgFakeRefusal('NOT_FOUND', 'The member was not found', 404, { reason: 'membership_not_found' }, req.request_id);
        const assigned = !r.members.has(req.user_id);
        r.members.add(req.user_id);
        if (assigned) this.bumpAuthzVersion(req.tenant_id, req.user_id);
        return { tenant_id: req.tenant_id, assigned };
      },
      unassignSignCustomRole: async (req: OrgSignCustomRoleMemberRequestV1) => {
        this.record('commands', 'unassignSignCustomRole', req);
        const r = customRole(req.tenant_id, req.custom_role_id);
        const unassigned = r.members.delete(req.user_id);
        if (unassigned) this.bumpAuthzVersion(req.tenant_id, req.user_id);
        return { tenant_id: req.tenant_id, unassigned };
      },
      lockBillingRegion: async (req: OrgBillingRegionLockRequestV1) => {
        this.record('commands', 'lockBillingRegion', { caller, ...req });
        const t = this.tenants.get(req.tenant_id);
        if (t === undefined) throw orgFakeRefusal('NOT_FOUND', 'The tenant was not found', 404, { reason: 'tenant_not_found' }, req.request_id);
        if (t.billing_region !== null) return { tenant_id: t.tenant_id, region: t.billing_region, changed: false };
        t.billing_region = req.region;
        return { tenant_id: t.tenant_id, region: req.region, changed: true };
      },
    };
  }

  // ── R-2: auth-service's sign-in directory ───────────────────────────────────────────────────────

  readonly signIn: OrgSignInDirectory = {
    userById: async (user_id) => {
      this.record('signIn', 'userById', { user_id });
      const u = this.users.get(user_id);
      return u === undefined ? null : { user_id: u.user_id, email: u.email, is_active: u.is_active };
    },
    userByEmail: async (email) => {
      this.record('signIn', 'userByEmail', { email });
      const u = [...this.users.values()].find((x) => x.email.toLowerCase() === email.trim().toLowerCase());
      return u === undefined ? null : { user_id: u.user_id, email: u.email, is_active: u.is_active };
    },
    tenantsOfUser: async (user_id) => {
      this.record('signIn', 'tenantsOfUser', { user_id });
      const ids = sorted(this.memberships.filter((m) => m.user_id === user_id && m.is_active && m.invite_status !== 'INVITED').map((m) => m.tenant_id));
      return {
        user_id,
        tenants: ids.map((id) => this.tenants.get(id)).filter((t): t is FakeTenant => t !== undefined && t.is_active).map((t) => ({ tenant_id: t.tenant_id, kind: t.kind, status: t.status })),
      };
    },
    mint: async (q) => {
      this.record('signIn', 'mint', q);
      const m = this.memberships.find((x) => x.tenant_id === q.tenant_id && x.user_id === q.user_id && x.is_active);
      if (m === undefined) return null;
      if (q.consumer === 'sign' && !(this.tenants.get(q.tenant_id)?.capabilities.has('sign') ?? false)) return { status: 'not_entitled', tenant_id: q.tenant_id, user_id: q.user_id };
      // Mint answers the raw role-scope union (site rule; plus Sign custom roles for `sign`): the consumer scope
      // policy runs at resolve time, as org-service's.
      const site = m.site_id ?? undefined;
      let scopes = this.scopesOf(q.tenant_id, q.user_id, site);
      if (q.consumer === 'sign') scopes = sorted([...scopes, ...this.signCustomScopesOf(q.tenant_id, q.user_id)]);
      return { status: 'ok', tenant_id: q.tenant_id, user_id: q.user_id, site_id: m.site_id, scopes, authz_version: this.authzVersion(q.tenant_id, q.user_id) };
    },
    hostBySlug: async (slug) => {
      this.record('signIn', 'hostBySlug', { slug });
      const t = [...this.tenants.values()].find((x) => x.slug === slug);
      return t === undefined ? null : { tenant_id: t.tenant_id, identity_provider: t.identity_provider };
    },
    idpPolicy: async (req) => {
      this.record('signIn', 'idpPolicy', req);
      const tenant_id = req.tenant_id ?? this.memberships.find((m) => m.user_id === req.user_id && m.is_active)?.tenant_id ?? null;
      const t = tenant_id === null ? undefined : this.tenants.get(tenant_id);
      if (t !== undefined && t.idp_enforced && t.identity_provider !== null && req.idp !== null && req.idp !== t.identity_provider) return { ok: false, reason: 'idp_not_permitted_for_tenant' };
      return { ok: true, pinned_now: false };
    },
    linkAttachPolicy: async (req) => {
      this.record('signIn', 'linkAttachPolicy', req);
      const u = this.users.get(req.user_id);
      if (u === undefined) return { user_id: req.user_id, active: false, account_email: null, idp_permitted: false };
      const t = this.tenants.get(u.tenant_id);
      const permitted = t === undefined || !t.idp_enforced || t.identity_provider === null || t.identity_provider === req.idp;
      return { user_id: u.user_id, active: u.is_active && u.deactivated_at === null, account_email: u.email, idp_permitted: permitted };
    },
    activateAccepted: async (req) => {
      this.record('signIn', 'activateAccepted', req);
      let activated = 0;
      for (const m of this.memberships) {
        if (m.user_id === req.user_id && m.invite_status === 'ACCEPTED') {
          m.invite_status = 'ACTIVE';
          m.is_active = true;
          m.updated_at = this.now();
          activated++;
        }
      }
      return { user_id: req.user_id, activated };
    },
    transitionTenantStatus: async (req) => {
      this.record('signIn', 'transitionTenantStatus', req);
      const policy = ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1.auth;
      const t = this.tenants.get(req.tenant_id);
      if (policy === undefined || t === undefined) throw orgFakeRefusal('NOT_FOUND', 'The tenant was not found', 404, { reason: 'tenant_not_found' }, req.request_id);
      const held = this.roleKeysOf(req.tenant_id, req.user_id).some((k) => policy.requires_any_held.includes(k));
      if (!policy.to.includes(req.to) || !policy.sources.includes(req.source) || !held || !policy.from.includes(t.status)) return { tenant_id: t.tenant_id, status: t.status, changed: false };
      t.status = req.to;
      t.status_changed_at = this.now();
      if (req.to === 'ACTIVE') t.activated_at = t.status_changed_at;
      this.writeAudit('auth', { tenant_id: t.tenant_id, actor_type: 'system', actor_id: null, event_type: 'tenant.activated', subject_id: t.tenant_id, event_payload: { source: req.source } }, req.request_id);
      return { tenant_id: t.tenant_id, status: t.status, changed: true };
    },
    recordAudit: async (e) => this.audit('auth').record(e),
  };
}
