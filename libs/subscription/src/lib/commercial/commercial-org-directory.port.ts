// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 + R-7 — the organization facts the commercial
// (CCP) services need: tenant names / slugs / kinds / statuses, user names, and the live platform-operator roster. The
// identity schema is org-service's; libs/subscription never reads it (no raw identity SQL, no @aramo/identity). The
// hosting app binds this port (@Global):
//   platform-admin  org-service's operator-console reads (/internal/org/platform/*, caller platform; signed, fail closed)
//   org-service     the owner's in-process reads (the roster inside the caller's transaction, FOR SHARE when `lock`)
// Unbound ⇒ the commercial call that needs it fails closed (never an in-process identity read). Typed divergences:
// PU-DV-2 (the reads moved out of the subscription transaction: a separate, uncached org read), PU-DV-3 (over HTTP the
// operator roster takes no FOR SHARE lock — the approval's role check then has the R-1 per-request semantics).

export const COMMERCIAL_ORG_DIRECTORY = 'COMMERCIAL_ORG_DIRECTORY';

export interface CommercialTenantFacts {
  tenant_id: string;
  name: string;
  slug: string | null;
  /** BUSINESS | PERSONAL as stored. */
  kind: string;
  /** PROVISIONED / ACTIVE / SUSPENDED / OFFBOARDING / CLOSED as stored. */
  status: string;
}

export interface CommercialUserFacts {
  user_id: string;
  email: string;
  display_name: string | null;
}

/** One live operator: the keys of the active roles they hold in the tenant and every scope of those roles. */
export interface CommercialOperatorRoles {
  user_id: string;
  role_keys: string[];
  scope_keys: string[];
}

/** The subject's live platform membership (an active User with an active membership in the platform tenant). */
export interface CommercialPlatformSubject {
  is_platform_member: boolean;
  /** Present only from the owner's in-process binding (the role write needs it); null over HTTP. */
  membership_id: string | null;
  role_keys: string[];
}

/** A role write's outcome: the membership-role row, or the typed reason it was not written. */
export type CommercialPlatformRoleWrite = { ok: true; membership_role_id: string } | { ok: false; reason: 'ROLE_NOT_IN_CATALOG' | 'ROLE_NOT_HELD' };

/**
 * D-7(b) R-6 + PO ruling H2 — the identity side of the governed platform role change, the platform-owner bootstrap and
 * the roster's last-owner flag, owned by org-service. Each `tx` is the caller's subscription transaction: org-service's
 * in-process binding (libs/identity) runs inside it (aramo_org_rw reaches `subscription` + `identity`), so the role
 * write, its AuthorizationVersion bump and the subscription records stay ONE transaction. A remote binding
 * (platform-admin) serves `subject` / `owners` from org-service's operator roster and refuses every write.
 */
export interface CommercialPlatformRoles {
  /** The subject's membership and role keys (`lock` = FOR UPDATE of the membership, in-process only). */
  subject(q: { platform_tenant_id: string; user_id: string; lock: boolean }, tx?: unknown): Promise<CommercialPlatformSubject>;
  /** The effective platform_owner holders (A1-4: active User, active platform membership, platform_owner). */
  owners(platform_tenant_id: string, tx?: unknown): Promise<string[]>;
  /** Grants `role_key` on the membership (`id` = the row id; ON CONFLICT DO NOTHING) and bumps AuthorizationVersion. */
  grant(tx: unknown, q: { platform_tenant_id: string; membership_id: string; user_id: string; role_key: string; id: string }): Promise<CommercialPlatformRoleWrite>;
  /** Removes `role_key` from the membership (the DB last-owner trigger is the authority) and bumps AuthorizationVersion. */
  revoke(tx: unknown, q: { platform_tenant_id: string; membership_id: string; user_id: string; role_key: string }): Promise<CommercialPlatformRoleWrite>;
  /** The bootstrap target candidates: users with `email` holding `role_key` in the platform tenant (any activity). */
  bootstrapTargets(tx: unknown, q: { email: string; platform_tenant_id: string; role_key: string }): Promise<Array<{ user_id: string; user_active: boolean; membership_active: boolean }>>;
  /** The user's membership id in the platform tenant (any activity), or null. */
  membershipId(tx: unknown, q: { platform_tenant_id: string; user_id: string }): Promise<string | null>;
}

export interface CommercialOrgDirectory {
  /** The tenants among `ids` (an unknown id is absent from the map). */
  tenants(ids: readonly string[]): Promise<Map<string, CommercialTenantFacts>>;
  /** The users among `ids`, in any tenant (an unknown id is absent from the map). */
  users(ids: readonly string[]): Promise<Map<string, CommercialUserFacts>>;
  /**
   * The live operator roster of `platform_tenant_id` (only `user_ids` when given). `tx` is the caller's subscription
   * transaction: an in-process owner binding (org-service) reads inside it and honours `lock` (FOR SHARE); a remote
   * binding ignores both.
   */
  operators(q: { platform_tenant_id: string; user_ids: readonly string[] | null; lock: boolean }, tx?: unknown): Promise<CommercialOperatorRoles[]>;
  /** The platform role reads / writes (absent ⇒ the CCP role paths fail closed in this service). */
  platformRoles?: CommercialPlatformRoles;
}

export class CommercialOrgDirectoryUnboundError extends Error {
  constructor() {
    super('the commercial organization directory (COMMERCIAL_ORG_DIRECTORY) is not bound in this service');
    this.name = 'CommercialOrgDirectoryUnboundError';
  }
}

/**
 * A binding that serves only the reads its hosting service's reachable paths need (sign-service: `tenants`)
 * refuses the others with this error (fail closed; never an in-process identity read).
 */
export class CommercialOrgDirectoryMethodUnavailableError extends Error {
  constructor(service: string, method: keyof CommercialOrgDirectory | keyof CommercialPlatformRoles) {
    super(`the commercial organization directory does not serve ${String(method)}() in ${service}`);
    this.name = 'CommercialOrgDirectoryMethodUnavailableError';
  }
}

/** The bound platform-role port, or a fail-closed refusal (never an in-process identity read). */
export function requirePlatformRoles(dir: CommercialOrgDirectory | undefined): CommercialPlatformRoles {
  const roles = requireCommercialOrg(dir).platformRoles;
  if (roles === undefined) throw new CommercialOrgDirectoryUnboundError();
  return roles;
}

/** The bound directory, or a fail-closed refusal (never an in-process identity read). */
export function requireCommercialOrg(dir: CommercialOrgDirectory | undefined): CommercialOrgDirectory {
  if (dir === undefined) throw new CommercialOrgDirectoryUnboundError();
  return dir;
}

/** One tenant's facts, or null when org-service has no such tenant. */
export async function commercialTenant(dir: CommercialOrgDirectory | undefined, tenant_id: string): Promise<CommercialTenantFacts | null> {
  return (await requireCommercialOrg(dir).tenants([tenant_id])).get(tenant_id) ?? null;
}

/** Name decoration: the name of each tenant id (absent ⇒ not in the map). */
export async function commercialTenantNames(dir: CommercialOrgDirectory | undefined, ids: Iterable<string>): Promise<Map<string, CommercialTenantFacts>> {
  const unique = [...new Set(ids)];
  return unique.length === 0 ? new Map() : requireCommercialOrg(dir).tenants(unique);
}
