import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from './prisma/prisma.service.js';

// AUTH-SIGNIN-1 (LOCKED) R1/R2 + Lead Architect HALT disposition 2026-10-20.
//
// Two rules, evaluated by the auth-service principal directory BEFORE an
// identity link is written and again for every session:
//
//   R2 (all tenants) — no cross-provider merge on email equality: a User that
//      already holds a link recorded for one federated provider is never
//      linked to an identity from another provider. Fail closed (legacy-link gap
//      ruling, 2026-10-26): a link is never written for an unresolved or
//      ambiguous provider, and a User holding a legacy link (no recorded
//      provider) is never linked to a new identity.
//
//   R1 (NARROW cohort) — a tenant with a TenantIdentityProviderPolicy row (only
//      new Sign Business signup tenants) enforces its pin
//      (Tenant.identity_provider): the first authorized OWNER federation sets it
//      once (compare-and-set on `identity_provider IS NULL`), every later
//      sign-in must come from that provider, even when the email matches.
//      Tenants without a row keep the fail-open hint of Subdomain-Identity-B; a
//      mismatch there is only logged.
//
// Apple Go-Live (LOCKED) R-1/R-4 + Amendment A1 L-6:
//   - `apple` (Cognito provider `SignInWithApple`) is a third federated provider.
//   - PERSONAL tenants accept only {google, apple}; Microsoft is refused
//     (idp_not_permitted_for_tenant). A returning sign-in into an enforced
//     PERSONAL tenant is allowed when the provider is the pin OR one of the
//     user's recorded links (a provider attached by proven linking, A1 L-1).
//     BUSINESS enforced tenants keep strict pin equality.

export const FEDERATED_IDPS = ['google', 'microsoft', 'apple'] as const;
export type FederatedIdp = (typeof FEDERATED_IDPS)[number];
// Apple Go-Live R-4 — the providers a PERSONAL tenant may use.
export const PERSONAL_IDPS: readonly FederatedIdp[] = ['google', 'apple'];
// Cognito provider names that alias an Aramo value (lowercased).
const IDP_ALIASES: Readonly<Record<string, FederatedIdp>> = { signinwithapple: 'apple' };
// Owner roles that may establish a cohort tenant's first pin. ROLES-1 PR-2 (§3.4;
// Conforming Amendment 7): only the organization owner, tenant_owner.
const PIN_OWNER_ROLE_KEYS = new Set(['tenant_owner']);

export type IdpDecision =
  | { ok: true; pinned_now: boolean }
  | { ok: false; reason: 'idp_not_permitted_for_tenant' | 'idp_identity_conflict' };

export function normalizeIdp(raw: string | null | undefined): FederatedIdp | 'ambiguous' | null {
  if (raw === null || raw === undefined) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'ambiguous') return 'ambiguous';
  const aliased = IDP_ALIASES[v];
  if (aliased !== undefined) return aliased;
  return (FEDERATED_IDPS as readonly string[]).includes(v) ? (v as FederatedIdp) : null;
}

/** Apple Go-Live R-4 — may a tenant of this kind use this provider at all? */
export function idpAllowedForTenantKind(kind: string | null | undefined, idp: FederatedIdp): boolean {
  return kind === 'PERSONAL' ? PERSONAL_IDPS.includes(idp) : true;
}

@Injectable()
export class IdentityProviderPolicyService {
  private readonly logger = new Logger(IdentityProviderPolicyService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Mark a newly created tenant as an enforced-pin tenant (Sign signup cohort). */
  async enrollEnforcedTenant(tenant_id: string): Promise<void> {
    await this.prisma.tenantIdentityProviderPolicy.createMany({ data: [{ tenant_id }], skipDuplicates: true });
  }

  /**
   * Sign Personal (Free) Launch v1.1 (LOCKED) §5 — V1 Personal sign-in is Google
   * only: enroll the tenant in the enforced cohort with its pin ALREADY set, so
   * the owner's first federation must be Google (any other provider is
   * idp_not_permitted_for_tenant) and still binds only through the existing
   * provider-checked verified-email reconcile. Idempotent; never re-points an
   * existing pin.
   */
  async enrollEnforcedTenantPinned(tenant_id: string, idp: FederatedIdp): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.tenantIdentityProviderPolicy.createMany({ data: [{ tenant_id }], skipDuplicates: true });
      const n = await tx.$executeRaw`
        UPDATE "identity"."Tenant" SET "identity_provider" = ${idp}, "updated_at" = now()
        WHERE "id" = ${tenant_id}::uuid AND "identity_provider" IS NULL`;
      if (n === 1) {
        await tx.tenantIdentityProviderPolicy.update({ where: { tenant_id }, data: { pinned_at: new Date() } });
      }
    });
  }

  async policyOf(tenant_id: string): Promise<{ enforced: boolean; pin: string | null; kind: string | null }> {
    const [policy, tenant] = await Promise.all([
      this.prisma.tenantIdentityProviderPolicy.findUnique({ where: { tenant_id } }),
      this.prisma.tenant.findUnique({ where: { id: tenant_id }, select: { identity_provider: true, kind: true } }),
    ]);
    return { enforced: policy !== null, pin: tenant?.identity_provider ?? null, kind: tenant?.kind ?? null };
  }

  // D-7(b) R-2 / R-5 (S4b part 2) — the link facts (recorded providers, legacy links) and the provider records
  // are auth-service's (libs/auth-storage SignInLinkRepository); they arrive here with each request.

  /**
   * Apple Go-Live A1 L-5 — the organization facts of a proven-link attach (D-7(b) S4b part 2, the org half of
   * the former IdentityLinkService.attachIdentity): the user is active (and not deactivated), the account
   * email, and whether the user's tenant permits `idp` — PERSONAL: {google, apple}; an enforced BUSINESS
   * tenant with a pin: the pinned provider only. Read-only (never pins).
   */
  async linkAttachFacts(user_id: string, rawIdp: string): Promise<{ active: boolean; account_email: string | null; idp_permitted: boolean }> {
    const user = await this.prisma.user.findUnique({ where: { id: user_id }, select: { email: true, is_active: true, deactivated_at: true, tenant_id: true } });
    if (user === null) return { active: false, account_email: null, idp_permitted: false };
    const active = user.is_active && user.deactivated_at === null;
    const idp = normalizeIdp(rawIdp);
    if (idp === null || idp === 'ambiguous') return { active, account_email: user.email, idp_permitted: false };
    const [tenant, policy] = await Promise.all([
      this.prisma.tenant.findUnique({ where: { id: user.tenant_id }, select: { kind: true, identity_provider: true } }),
      this.prisma.tenantIdentityProviderPolicy.findUnique({ where: { tenant_id: user.tenant_id }, select: { tenant_id: true } }),
    ]);
    const kind = tenant?.kind ?? null;
    let idp_permitted = idpAllowedForTenantKind(kind, idp);
    const pin = tenant?.identity_provider ?? null;
    if (idp_permitted && kind !== 'PERSONAL' && policy !== null && pin !== null && pin.trim().toLowerCase() !== idp) idp_permitted = false;
    return { active, account_email: user.email, idp_permitted };
  }

  /** D-7(b) R-2 — whether the user holds an active membership in the tenant (the sign-in tenant check). */
  async isActiveMember(user_id: string, tenant_id: string): Promise<boolean> {
    const n = await this.prisma.userTenantMembership.count({ where: { user_id, tenant_id, is_active: true } });
    return n > 0;
  }

  /** The user's single active membership tenant (IC-1), or null. */
  async membershipTenantOf(user_id: string): Promise<string | null> {
    const rows = await this.prisma.userTenantMembership.findMany({ where: { user_id, is_active: true }, select: { tenant_id: true }, take: 2 });
    return rows.length === 1 ? rows[0]!.tenant_id : null;
  }

  private async isOwner(user_id: string, tenant_id: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ key: string }[]>`
      SELECT r.key FROM "identity"."UserTenantMembership" m
      JOIN "identity"."UserTenantMembershipRole" mr ON mr.membership_id = m.id
      JOIN "identity"."Role" r ON r.id = mr.role_id
      WHERE m.user_id = ${user_id}::uuid AND m.tenant_id = ${tenant_id}::uuid AND m.is_active = true`;
    return rows.some((r) => PIN_OWNER_ROLE_KEYS.has(r.key));
  }

  /**
   * The one provider rule (R1/R2, Apple Go-Live A1 L-6). D-7(b) R-2: the facts about the user's sign-in
   * links are auth-service's (it owns the link tables) and arrive with the request — `recorded_idps`, the
   * providers recorded on the user's links, and `has_unrecorded_link`, a pre-R2 link without one. The
   * tenant's policy and pin are org-service's, read and (owner's first federation) written here.
   * `linking` = this sign-in is about to create the user's link (first sign-in).
   */
  async decide(input: {
    user_id: string;
    tenant_id?: string | null;
    idp: string | null | undefined;
    linking: boolean;
    recorded_idps: readonly string[];
    has_unrecorded_link: boolean;
  }): Promise<IdpDecision> {
    const idp = normalizeIdp(input.idp);
    // The user's single tenant (IC-1) when the caller has not resolved it yet —
    // read from the membership directly so the caller's activation/tenant
    // resolution order is untouched.
    const tenant_id = input.tenant_id ?? (await this.membershipTenantOf(input.user_id));
    const recordedIdps = (): readonly string[] => input.recorded_idps;

    // R2 — never merge a second provider into a user on email equality.
    // Legacy-link gap ruling (v1.0 LOCKED, 2026-10-26, decision 2): fail closed.
    //   - A link whose own provider cannot be resolved (null, or 'ambiguous' from a
    //     Cognito user that carries several providers) is never written: it would be
    //     unrecorded, and an unrecorded link cannot be defended by R2 later.
    //   - A user who already holds a link WITHOUT a recorded provider (a legacy link)
    //     is treated as conflicting with any new provider, instead of keeping the
    //     pre-R2 behaviour of linking anything with a matching email.
    // Returning users resolve by subject and never reach this (linking=false).
    // (The enforced-pin cohort below refuses an unresolved provider with its own
    // reason, idp_not_permitted_for_tenant; every other path refuses it here.)
    const unresolvedLink = input.linking && (idp === null || idp === 'ambiguous');
    if (input.linking && !unresolvedLink) {
      const recorded = recordedIdps();
      if (recorded.some((r) => r !== idp)) return { ok: false, reason: 'idp_identity_conflict' };
      if (input.has_unrecorded_link) return { ok: false, reason: 'idp_identity_conflict' };
    }

    if (tenant_id === null) {
      return unresolvedLink ? { ok: false, reason: 'idp_identity_conflict' } : { ok: true, pinned_now: false };
    }
    const { enforced, pin, kind } = await this.policyOf(tenant_id);
    if (!enforced) {
      if (unresolvedLink) return { ok: false, reason: 'idp_identity_conflict' };
      // Subdomain-Identity-B fail-open hint: observability only, never refused.
      if (pin !== null && idp !== null && pin.toLowerCase() !== idp) {
        this.logger.warn(JSON.stringify({ event: 'auth.idp_pin', mode: 'log', outcome: 'mismatch', pin: pin.toLowerCase(), idp }));
      }
      return { ok: true, pinned_now: false };
    }

    // Enforced cohort: only a single, known federated provider can authenticate.
    if (idp === null || idp === 'ambiguous') return { ok: false, reason: 'idp_not_permitted_for_tenant' };
    // Apple Go-Live R-4 — a PERSONAL tenant uses only {google, apple}.
    if (!idpAllowedForTenantKind(kind, idp)) return { ok: false, reason: 'idp_not_permitted_for_tenant' };
    if (input.linking) {
      const recorded = recordedIdps();
      if (recorded.some((r) => r !== idp)) return { ok: false, reason: 'idp_identity_conflict' };
    }
    if (pin !== null) {
      if (pin.toLowerCase() === idp) return { ok: true, pinned_now: false };
      // A1 L-6 — a returning PERSONAL sign-in may also use any provider the user
      // holds a recorded link for (attached by proven linking). BUSINESS: strict.
      if (kind === 'PERSONAL' && !input.linking && recordedIdps().includes(idp)) {
        return { ok: true, pinned_now: false };
      }
      return { ok: false, reason: 'idp_not_permitted_for_tenant' };
    }

    // No pin yet: only the tenant's owner may establish it, exactly once.
    if (!(await this.isOwner(input.user_id, tenant_id))) return { ok: false, reason: 'idp_not_permitted_for_tenant' };
    const won = await this.prisma.$transaction(async (tx) => {
      const n = await tx.$executeRaw`
        UPDATE "identity"."Tenant" SET "identity_provider" = ${idp}, "updated_at" = now()
        WHERE "id" = ${tenant_id}::uuid AND "identity_provider" IS NULL`;
      if (n === 1) {
        await tx.tenantIdentityProviderPolicy.update({
          where: { tenant_id },
          data: { pinned_at: new Date(), pinned_by_user_id: input.user_id },
        });
      }
      return n === 1;
    });
    if (won) return { ok: true, pinned_now: true };
    // Lost the race: whoever won decides.
    const after = await this.policyOf(tenant_id);
    return after.pin !== null && after.pin.toLowerCase() === idp ? { ok: true, pinned_now: false } : { ok: false, reason: 'idp_not_permitted_for_tenant' };
  }
}
