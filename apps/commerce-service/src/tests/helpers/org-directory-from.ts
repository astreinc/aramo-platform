import type {
  OrgIdentityDirectory,
  OrgMembershipV1,
  OrgTenantUserV1,
  OrgTenantV1,
  OrgUserV1,
} from '@aramo/org-connections';

// D-7(b) (LOCKED) R-3 / S2 — TEST-ONLY stand-in for org-service's read contracts (ORG_IDENTITY_DIRECTORY),
// which sign-service reads users, tenants, memberships, the roster and Sign seats through. ONE shared
// helper for every sign unit spec (the behaviour is uniform): it answers from the spec's own legacy
// repository fakes — `tenants` (findById / findSlugById / findOrganizationNameById / findProfileById),
// `identity` (findUserById / findUserByEmail / findMembership / findRoleKeysForMembership /
// countSignSeats / findTenantOwner / listTenantUsers; a PersonalSignupRepository-style declaredResidenceOf and a
// DomainClaimService-style isAuthoritative, in either source, feed tenants/by-id's billing_country and
// domain_authoritative) and `roles` (getScopesByUserAndTenant) — shaped as
// the contracts' V1 answers, the same rows org-service's OrgIdentityReadsService answers them from. So
// each spec keeps its fixtures and the behaviour it asserted before.
//
// D-7(b) S7 (S7-DV-7): the unit specs keep these mock-to-contract adapters; booted specs use the shared fake.

type Fn = (...args: never[]) => unknown;
type One = Record<string, unknown> | null | undefined;
/** A fake, or several (the first one with the method answers: e.g. an IdentityRepository fake + an IdentityService fake). */
type Fake = One | readonly One[];

function call<T>(fake: Fake, name: string, ...args: unknown[]): Promise<T> | undefined {
  const all: readonly One[] = Array.isArray(fake) ? fake : [fake as One];
  for (const one of all) {
    const f = one?.[name];
    if (typeof f === 'function') return Promise.resolve((f as Fn).apply(one, args as never[]) as T);
  }
  return undefined;
}

function has(fake: Fake, name: string): boolean {
  const all: readonly One[] = Array.isArray(fake) ? fake : [fake as One];
  return all.some((one) => typeof one?.[name] === 'function');
}

/** The owner a legacy findTenantOwner fake names (one without a user_id gets a stable stand-in id). */
async function ownerOf(i: Fake, tenant_id: string): Promise<{ user_id: string; email: string } | null> {
  const o = await call<{ user_id?: string; email: string } | null>(i, 'findTenantOwner', tenant_id);
  return o === null || o === undefined ? null : { user_id: o.user_id ?? `owner-of-${tenant_id}`, email: o.email };
}

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : String(v));

function toUser(row: Record<string, unknown>, tenant_id: string): OrgUserV1 {
  return {
    user_id: String(row['id'] ?? row['user_id']),
    tenant_id,
    email: String(row['email'] ?? ''),
    display_name: (row['display_name'] as string | null | undefined) ?? null,
    is_active: row['is_active'] !== false,
    deactivated_at: iso(row['deactivated_at']),
  };
}

export interface OrgDirectoryFakeSources {
  tenants?: unknown;
  identity?: unknown;
  roles?: unknown;
}

/** An OrgIdentityDirectory answering from a spec's legacy repository fakes. */
export function orgDirectoryFrom(tenants?: unknown, identity?: unknown, roles?: unknown): OrgIdentityDirectory & { sources: OrgDirectoryFakeSources } {
  const t = tenants as Fake;
  const i = identity as Fake;
  const r = roles as Fake;

  const user = async (q: { tenant_id: string; user_id: string }): Promise<OrgUserV1 | null> => {
    const row = await call<Record<string, unknown> | null>(i, 'findUserById', q.user_id);
    if (row !== null && row !== undefined && (row['id'] === undefined || row['id'] === q.user_id)) return toUser(row, q.tenant_id);
    // The owner a legacy findTenantOwner fake names (tenants/by-id owner_user_id, then users/by-id).
    const owner = await ownerOf(i, q.tenant_id);
    if (owner !== null && owner.user_id === q.user_id) return toUser({ id: owner.user_id, email: owner.email }, q.tenant_id);
    return row === null || row === undefined ? null : toUser(row, q.tenant_id);
  };

  const membership = async (q: { tenant_id: string; user_id: string }): Promise<OrgMembershipV1 | null> => {
    const m = await call<Record<string, unknown> | null>(i, 'findMembership', { user_id: q.user_id, tenant_id: q.tenant_id });
    if (m === null || m === undefined) return null;
    const id = String(m['id'] ?? 'm-1');
    const is_active = m['is_active'] !== false;
    const role_keys = (await call<string[]>(i, 'findRoleKeysForMembership', id)) ?? [];
    const scopes = is_active ? ((await call<string[]>(r, 'getScopesByUserAndTenant', { user_id: q.user_id, tenant_id: q.tenant_id })) ?? []) : [];
    return {
      membership_id: id,
      user_id: q.user_id,
      tenant_id: q.tenant_id,
      is_active,
      invite_status: String(m['invite_status'] ?? 'ACTIVE'),
      deactivated_at: iso(m['deactivated_at']),
      role_keys: [...role_keys].sort(),
      scopes: [...scopes].sort(),
    };
  };

  const tenant = async (q: { tenant_id: string }): Promise<OrgTenantV1 | null> => {
    // findById, else (a narrower legacy fake) findProfileById, else IdentityRepository.findTenantNameById.
    // (A spec with no tenant fake at all but a findTenantOwner fake gets a stand-in tenant row.)
    const row: Record<string, unknown> | null = has(t, 'findById')
      ? ((await call<Record<string, unknown> | null>(t, 'findById', q.tenant_id)) ?? null)
      : has(t, 'findProfileById')
        ? ((await call<Record<string, unknown> | null>(t, 'findProfileById', q.tenant_id)) ?? null)
        : has(i, 'findTenantNameById')
          ? ((await call<Record<string, unknown> | null>(i, 'findTenantNameById', q.tenant_id)) ?? null)
          : has(i, 'findTenantOwner')
            ? { id: q.tenant_id, name: 'tenant' }
            : null;
    if (row === null) return null;
    const slug = (await call<string | null>(t, 'findSlugById', q.tenant_id)) ?? (row['slug'] as string | null | undefined) ?? null;
    const orgName = await call<string | null>(t, 'findOrganizationNameById', q.tenant_id);
    const profile = ((await call<Record<string, unknown> | null>(t, 'findProfileById', q.tenant_id)) ?? row) as Record<string, unknown>;
    const owner = await ownerOf(i, q.tenant_id);
    const name = String(row['name'] ?? '');
    const display_name = (row['display_name'] as string | null | undefined) ?? (profile['display_name'] as string | null | undefined) ?? null;
    const legal_name = (profile['legal_name'] as string | null | undefined) ?? (row['legal_name'] as string | null | undefined) ?? null;
    const p = (k: string): string | null => (profile[k] as string | null | undefined) ?? null;
    const kind = String(row['kind'] ?? 'BUSINESS');
    const both: readonly One[] = [...(Array.isArray(t) ? t : [t as One]), ...(Array.isArray(i) ? i : [i as One])];
    const upper = (v: string | null | undefined): string | null => (v ?? '').trim().toUpperCase() || null;
    // R-3 billing_country — PERSONAL: the declared signup residence; BUSINESS: the registered country.
    const billing_country = kind === 'PERSONAL' ? upper((await call<string | null>(both, 'declaredResidenceOf', q.tenant_id)) ?? null) : upper(p('country_code'));
    const domain_authoritative = (await call<boolean>(both, 'isAuthoritative', q.tenant_id)) === true;
    return {
      tenant_id: String(row['id'] ?? q.tenant_id),
      kind,
      status: String(row['status'] ?? 'ACTIVE'),
      is_active: row['is_active'] !== false,
      name,
      display_name,
      legal_name,
      organization_name: orgName ?? ((display_name ?? '').trim() || (legal_name ?? '').trim() || name),
      slug,
      legal_hold: row['legal_hold'] === true,
      owner_user_id: owner?.user_id ?? null,
      profile: {
        address_line1: p('address_line1'),
        address_line2: p('address_line2'),
        city: p('city'),
        state_province: p('state_province'),
        postal_code: p('postal_code'),
        country_code: p('country_code'),
        primary_contact_email: p('primary_contact_email'),
      },
      created_at: iso(row['created_at']) ?? new Date(0).toISOString(),
      billing_country,
      domain_authoritative,
    };
  };

  return {
    sources: { tenants, identity, roles },
    user,
    async users(q) {
      const out: OrgUserV1[] = [];
      for (const id of new Set(q.user_ids)) {
        const u = await user({ tenant_id: q.tenant_id, user_id: id });
        if (u !== null) out.push(u);
      }
      return out;
    },
    async userByEmail(q) {
      const row = await call<Record<string, unknown> | null>(i, 'findUserByEmail', q.email);
      // DV-4 narrowed per PO ruling 2026-12-15 — { user_id, is_active } only.
      return row === null || row === undefined ? null : { user_id: String(row['id']), is_active: row['is_active'] !== false };
    },
    tenant,
    async tenantBySlug() {
      return null;
    },
    membership,
    async tenantUsers(q) {
      const rows = (await call<Array<Record<string, unknown>>>(i, 'listTenantUsers', q.tenant_id)) ?? [];
      const items: OrgTenantUserV1[] = rows.map((u) => ({
        membership_id: String(u['membership_id'] ?? u['id'] ?? 'm'),
        user_id: String(u['user_id'] ?? u['id']),
        tenant_id: q.tenant_id,
        is_active: u['is_active'] !== false,
        invite_status: String(u['invite_status'] ?? 'ACTIVE'),
        deactivated_at: iso(u['deactivated_at']),
        role_keys: (u['role_keys'] as string[] | undefined) ?? [],
        email: String(u['email'] ?? ''),
        display_name: (u['display_name'] as string | null | undefined) ?? null,
      }));
      return { tenant_id: q.tenant_id, items, next_cursor: null };
    },
    async seats(q) {
      return { tenant_id: q.tenant_id, product: 'sign', used: (await call<number>(i, 'countSignSeats', q.tenant_id)) ?? 0 };
    },
    async idpPolicy(q) {
      // D-7(b) S3b — the tenant's provider pin (a mock's IdentityProviderPolicyService-style policyOf, if any).
      const p = (await call<{ enforced: boolean; pin: string | null }>(i, 'policyOf', q.tenant_id)) ?? { enforced: false, pin: null };
      return { tenant_id: q.tenant_id, enforced: p.enforced, pin: p.pin };
    },
    async visibility(q) {
      return { tenant_id: q.tenant_id, principal_id: q.principal_id, report_user_ids: [], team_ids: [] };
    },
    async teams(q) {
      return { tenant_id: q.tenant_id, teams: [] };
    },
    async me(q) {
      return { tenant_id: q.tenant_id, principal_id: q.principal_id, me: null, products: { tenant_id: q.tenant_id, products: [] } };
    },
    async accountHolders() {
      return { items: [], next_after_user_id: null };
    },
  };
}
