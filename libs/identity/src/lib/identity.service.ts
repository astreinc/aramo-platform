import { Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { v7 as uuidv7 } from 'uuid';

import { ATS_PRODUCT_ROLE_KEYS, ESIGN_PRODUCT_ROLE_KEYS, PLATFORM_ROLE_KEYS } from './dto/role.dto.js';
import { IdentityAuditService } from './audit/identity-audit.service.js';
import type { ExternalIdentityDto } from './dto/external-identity.dto.js';
import type { InvitationDto } from './dto/invitation.dto.js';
import type { MembershipDto } from './dto/membership.dto.js';
import type { UserDto } from './dto/user.dto.js';
import {
  IdentityRepository,
  type AssignableUserView,
  type DirectoryUserView,
  type TenantUserView,
} from './identity.repository.js';
import {
  displayFromDescription,
  metaRank,
} from './role-catalog/role-catalog.view.js';
import {
  PERSONAL_SINGLE_USER_REASON,
  PersonalTenantSeatTakenError,
} from './tenant-user/personal-single-user.js';
import { rethrowSeatLimitReached, type SeatGuard } from './tenant-user/seat-limit.port.js';
import { RoleBundleValidator } from './tenant-user/role-bundle-validator.js';
import { TenantEntitlementReader } from './tenant-entitlement-reader.service.js';
import {
  generateInvitationToken,
  hashInvitationToken,
  INVITATION_TTL_MS,
} from './tenant-user/invitation-token.js';
import { normalizeEmail } from './util/email-domain.js';
import { TENANT_OWNER_ROLE_KEY } from './util/tenant-last-owner.js';

// ROLES-1 PR-3 — the organization administrator role key (ORG_ROLE_KEYS[1]).
const TENANT_ADMIN_ROLE_KEY = 'tenant_admin';

// IC-1 PR-1 (D-AUTHZ-PLATFORM-INVITE-1 Amendment A1 §4) — who owns an invite
// email, classified BEFORE any side effect (Cognito call or DB write).
export type InviteEmailOwnership =
  | { kind: 'unregistered' }
  | { kind: 'same_tenant'; user: UserDto; membership: MembershipDto }
  | { kind: 'other_tenant'; user: UserDto; membership_tenant_ids: string[] };

// The invite tier that attempted the refused invitation (audit payload only).
export type InviteTier = 'platform' | 'tenant';

// The ACTUAL reason retained in identity.invitation.rejected_cross_tenant
// (never surfaced in the public 409 — the envelope carries `details: {}`).
export type CrossTenantRejectionReason =
  | 'existing_user_owned_by_other_tenant'
  | 'existing_user_without_membership'
  | 'email_uniqueness_race_lost';

// Prisma P2002 on the User.email unique key. Prisma reports the violated
// key in `meta.target` (a field list such as ['email'] or a constraint name
// such as 'User_email_key'); when the driver omits the target, the only
// unique key a FRESH uuid-v7 User create can violate inside the two creation
// transactions is email, so a target-less P2002 on that path is treated as
// the email key too. A P2002 naming a different key is NOT matched.
export function isUserEmailUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  if ((err as { code?: unknown }).code !== 'P2002') return false;
  const target = (err as { meta?: { target?: unknown } }).meta?.target;
  if (target === undefined || target === null) return true;
  if (typeof target === 'string') return /email/i.test(target);
  if (Array.isArray(target)) {
    return target.some((t) => typeof t === 'string' && /email/i.test(t));
  }
  return false;
}

// Aramo-Identity-Me-Endpoint — the public shape returned by GET /v1/me. A
// self-read display projection (NOT the admin TenantUserView): the caller's
// own name + email, the human display names of ALL their roles in this tenant
// (multi-role shows every role), and the tenant org label (display_name with
// a fall back to the workspace name so it is never empty). Carries no scopes,
// no status, no IDs — the JWT remains the lean authorization token; this is the
// display companion (the session DTO stays frozen at 6 fields).
export interface MeView {
  user: { display_name: string | null; email: string };
  roles: string[];
  // Inc-3 PR-3.5 (Workstream C) — `status` is the tenant lifecycle state
  // (ACTIVE / OFFBOARDING / …), added so the shell can render the OFFBOARDING
  // winding-down banner. It is a DISPLAY signal on the display companion; the
  // session JWT stays frozen at 6 fields (the mint gate remains the authority).
  tenant: { display_name: string; status: string };
}

// IdentityService — at AUTHZ-1, this surface was resolve-only (the original
// "never creates a User" §3 + §11 halt rule), with the auth-service
// SessionOrchestrator the only consumer.
//
// AUTHZ-2 (Lead ruling 9): the create surface is added, BOUNDED to the
// invitation flow Pattern A (Cognito-first AdminCreateUser -> mirror to
// identity). createUserFromInvitation is the platform-tier write seam;
// the resolve path (resolveUser) is untouched and remains the auth-
// service /callback seam. The Nx boundary asserts the create method is
// reachable only from apps/platform-admin (no tenant feature lib /
// apps/ats-service edge); the §5 step 8 regression proof guards no behavior
// change for the resolve path consumers.
//
// D-AUTHZ-PLATFORM-INVITE-1 (Gate-6, in-service ruling): the D5 union-non-
// invertibility check moves INTO the membership-role-write methods
// (createUserFromInvitation / createInvitedUserNoSub /
// replaceMembershipRoles; the former addMembershipForExistingUser is
// RETIRED by IC-1 PR-1 — see below). The prior caller-side contract (documented but
// unenforced) was honored by the tenant tier and silently violated by the
// platform tier — a super_admin could persist an invertible scope union
// via POST /platform/tenants/:tenant_id/invitations. Safe-by-construction:
// every caller (tenant, platform, future) is now covered without remembering
// to call the validator. The validator throw fires BEFORE any DB write or
// audit emission, so audit-on-success is preserved. The validator no-ops
// at length<2 (single-role invites are zero-cost). The identity → field-
// masking edge already exists (S3a) and is acyclic.
//
// IC-1 PR-1 (D-AUTHZ-PLATFORM-INVITE-1 Amendment A1 §1/§2/§4) — ONE USER, ONE
// TENANT. Every product identity.User belongs to exactly one owning tenant
// and holds exactly one membership. The in-service guard
// (assertInviteEmailAvailable) runs INSIDE both User-creating write methods
// (createUserFromInvitation — platform tier; createInvitedUserNoSub — tenant
// tier), AFTER the D5 gate and BEFORE any DB write: an email already owned by
// a different tenant is refused with 409 EMAIL_UNAVAILABLE + `details: {}`
// (the tenant-scoped identity.invitation.rejected_cross_tenant audit event
// retains the reason); an email already a member of the SAME tenant is
// refused with the preserved 409 INVITATION_ALREADY_EXISTS (never converted
// into the cross-tenant response). A User.email P2002 lost between the
// pre-check and the insert is re-probed and mapped to the same governed
// 409s (never a raw P2002 / HTTP 500). addMembershipForExistingUser — the
// AUTHZ-2 "new tenant for existing user" branch — is RETIRED: no caller may
// bind a second membership for an existing User. Until the IC-1 PR-2/PR-3
// DB constraints land, these application guards are necessary but are not
// the final structural guarantee.
// ROLES-1 PR-1 (Directive v1.0 LOCKED §4.2) — who is granting or removing roles, for the
// owner-only rule "only a caller holding tenant_owner may grant or remove tenant_owner".
//   - { actor_user_id }: a tenant-user caller (the tenant-user management surface). The
//     actor's OWN active membership in the target tenant must hold tenant_owner.
//   - 'platform': the platform tier (apps/platform-admin provisioning / platform invite,
//     super_admin-gated at its own controller). Not a tenant-user caller.
//   - 'system': a system provisioning path with no human tenant caller.
// ABSENT = no authority: a role change that grants or removes tenant_owner is refused
// (safe-by-default, the IC-2 PR-5 allow_platform_roles precedent). Callers that never touch
// tenant_owner (e.g. Sign member administration, which keeps every non-Sign role) are
// unaffected.
export type OwnerRoleAuthority = 'platform' | 'system' | { actor_user_id: string };

@Injectable()
export class IdentityService {
  private readonly logger = new Logger(IdentityService.name);

  constructor(
    private readonly identityRepo: IdentityRepository,
    private readonly audit: IdentityAuditService,
    private readonly roleBundle: RoleBundleValidator,
    // IC-3 PR-8 — the LIVE tenant-capability read the role-assignability gate
    // consults for the Sign product partition (never cached; HF2 INV-4).
    private readonly entitlements: TenantEntitlementReader,
  ) {}

  async resolveUser(args: {
    provider: string;
    provider_subject: string;
  }): Promise<UserDto | null> {
    return this.identityRepo.findUserByExternalIdentity(args);
  }

  async findUserByEmail(email: string): Promise<UserDto | null> {
    return this.identityRepo.findUserByEmail(email);
  }

  // IC-1 PR-1 — every membership tenant for a user (no is_active /
  // invite_status filter; see the repository note).
  async findMembershipTenantIds(user_id: string): Promise<string[]> {
    return this.identityRepo.findMembershipTenantIdsForUser(user_id);
  }

  // IC-1 PR-1 (Amendment A1 §4) — classify who owns an invite email BEFORE any
  // side effect. The email is normalized (trim + lowercase) HERE as well as at
  // the tier entry points, so the identity lookup is always on the canonical
  // form (the platform tier previously probed with the raw email). Returns:
  //   unregistered — no identity.User for the email;
  //   same_tenant  — the User already holds a membership in the TARGET tenant
  //                  (the preserved same-tenant contracts apply: 409
  //                  INVITATION_ALREADY_EXISTS or roles_updated);
  //   other_tenant — the User exists but holds NO membership in the target
  //                  tenant (owned elsewhere, or — edge — membership-less);
  //                  the caller MUST refuse via rejectCrossTenantInvitation.
  async classifyInviteEmailOwnership(args: {
    email: string;
    tenant_id: string;
  }): Promise<InviteEmailOwnership> {
    const email = normalizeEmail(args.email);
    const user = await this.identityRepo.findUserByEmail(email);
    if (user === null) return { kind: 'unregistered' };
    const membership = await this.identityRepo.findMembership({
      user_id: user.id,
      tenant_id: args.tenant_id,
    });
    if (membership !== null) return { kind: 'same_tenant', user, membership };
    const membership_tenant_ids =
      await this.identityRepo.findMembershipTenantIdsForUser(user.id);
    return { kind: 'other_tenant', user, membership_tenant_ids };
  }

  // IC-1 PR-1 (Amendment A1 §4) — the governed cross-tenant refusal. Writes the
  // tenant-scoped internal audit event (scoped to the ATTEMPTED target tenant;
  // retains the actual reason, the tier, the caller, the attempted tenant and
  // the request id) and throws HTTP 409 EMAIL_UNAVAILABLE with EXACTLY
  // `details: {}`. The public response must not carry a tenant id, tenant
  // name, user id, role, Cognito state or any other ownership detail.
  //
  // Gate-5 G5-08 (audit confidentiality): the tenant-scoped row has its OWN
  // visibility boundary — GET /v1/tenant/audit-events surfaces `subject_id`
  // raw (and accepts `?subject_id=` as a filter) to the target tenant's
  // audit:read holders. So the row carries NO foreign-tenant identifier:
  // subject_id is the ATTEMPTED tenant (the tenant_setting.updated
  // precedent), and the payload holds only reason / tier / attempted tenant /
  // request_id. The cross-tenant correlation (existing user id + the owning
  // tenant ids, never the email) goes to the structured server log keyed by
  // request_id — the already-authorized operator channel (the D-1 ruling) —
  // not to any tenant-readable store. No new audit subsystem.
  async rejectCrossTenantInvitation(args: {
    tenant_id: string;
    actor_user_id: string;
    request_id: string;
    tier: InviteTier;
    existing: { user: UserDto; membership_tenant_ids: readonly string[] };
    reason: CrossTenantRejectionReason;
  }): Promise<never> {
    this.logger.warn(
      `invitation refused (${args.tier} tier, request ${args.request_id}): ` +
        `reason=${args.reason} attempted_tenant=${args.tenant_id} ` +
        `existing_user=${args.existing.user.id} ` +
        `existing_membership_tenants=[${args.existing.membership_tenant_ids.join(',')}]`,
    );
    await this.audit.writeEvent({
      event_type: 'identity.invitation.rejected_cross_tenant',
      actor_type: 'user',
      actor_id: args.actor_user_id,
      tenant_id: args.tenant_id,
      subject_id: args.tenant_id,
      payload: {
        reason: args.reason,
        tier: args.tier,
        attempted_tenant_id: args.tenant_id,
        request_id: args.request_id,
      },
    });
    throw new AramoError(
      'EMAIL_UNAVAILABLE',
      'This email address is not available for invitation',
      409,
      { requestId: args.request_id, details: {} },
    );
  }

  // IC-1 PR-1 — the preserved SAME-tenant refusal used by the create paths: the
  // email is already a member of the target tenant, so a fresh User create is
  // never attempted. Same-tenant is NEVER converted into the cross-tenant
  // response merely because the email is registered (Amendment A1 §3).
  private sameTenantAlreadyMember(args: {
    request_id: string;
    tenant_id: string;
    user: UserDto;
    membership: MembershipDto;
  }): AramoError {
    return new AramoError(
      'INVITATION_ALREADY_EXISTS',
      'User already holds a membership in this tenant',
      409,
      {
        requestId: args.request_id,
        details: {
          user_id: args.user.id,
          tenant_id: args.tenant_id,
          existing_membership_id: args.membership.id,
        },
      },
    );
  }

  // IC-1 PR-1 — the in-service ownership guard shared by BOTH User-creating
  // write methods. Fires AFTER the D5 gate (so an invertible bundle is still
  // rejected without revealing whether the email exists) and BEFORE any DB
  // write or audit-on-success emission.
  private async assertInviteEmailAvailable(args: {
    email: string;
    tenant_id: string;
    actor_user_id: string;
    request_id: string;
    tier: InviteTier;
  }): Promise<void> {
    const ownership = await this.classifyInviteEmailOwnership({
      email: args.email,
      tenant_id: args.tenant_id,
    });
    if (ownership.kind === 'unregistered') return;
    if (ownership.kind === 'same_tenant') {
      throw this.sameTenantAlreadyMember({
        request_id: args.request_id,
        tenant_id: args.tenant_id,
        user: ownership.user,
        membership: ownership.membership,
      });
    }
    await this.rejectCrossTenantInvitation({
      tenant_id: args.tenant_id,
      actor_user_id: args.actor_user_id,
      request_id: args.request_id,
      tier: args.tier,
      existing: ownership,
      reason:
        ownership.membership_tenant_ids.length === 0
          ? 'existing_user_without_membership'
          : 'existing_user_owned_by_other_tenant',
    });
  }

  // IC-1 PR-1 (Amendment A1 §4 — "protect against races between pre-check and
  // insert"). A User.email uniqueness violation raised by the create
  // transaction AFTER the pre-check passed means a concurrent writer won the
  // email. Re-probe ownership and map to the SAME governed 409s the pre-check
  // would have produced; a P2002 on any other key, or a re-probe that no
  // longer finds the user, is rethrown unchanged (never silently absorbed).
  private async mapUserEmailCollision(
    err: unknown,
    args: {
      email: string;
      tenant_id: string;
      actor_user_id: string;
      request_id: string;
      tier: InviteTier;
    },
  ): Promise<never> {
    if (!isUserEmailUniqueViolation(err)) throw err;
    const ownership = await this.classifyInviteEmailOwnership({
      email: args.email,
      tenant_id: args.tenant_id,
    });
    if (ownership.kind === 'same_tenant') {
      throw this.sameTenantAlreadyMember({
        request_id: args.request_id,
        tenant_id: args.tenant_id,
        user: ownership.user,
        membership: ownership.membership,
      });
    }
    if (ownership.kind === 'other_tenant') {
      await this.rejectCrossTenantInvitation({
        tenant_id: args.tenant_id,
        actor_user_id: args.actor_user_id,
        request_id: args.request_id,
        tier: args.tier,
        existing: ownership,
        reason: 'email_uniqueness_race_lost',
      });
    }
    throw err;
  }

  // Platform-Console Increment-2 PR-1.5 (A2) — resolve a tenant's owner
  // (user_id + email) for the resend-owner-invite Cognito re-send.
  async findTenantOwner(
    tenant_id: string,
  ): Promise<{ user_id: string; email: string } | null> {
    return this.identityRepo.findTenantOwner(tenant_id);
  }

  // §5 Auth-Hardening D2 — the reconcile-by-verified-email spine's link step.
  // Links a federated sub to an EXISTING User (resolved by verified email).
  // Delegates to the repository's NO-OP linkExternalIdentity: an idempotent
  // upsert on the (provider, provider_subject) unique key whose `update: {}`
  // REFUSES to re-point an already-linked sub (link-if-absent only). Creates
  // no User and no membership — the User must already exist (the caller
  // matched it by verified email; open JIT / tenant auto-create is NOT here).
  // The reconcile fires only on a resolveUser-by-sub MISS, so the (provider,
  // sub) row is absent and only the upsert's create branch is reached — the
  // no-op is therefore byte-equivalent on this path AND forecloses account-
  // takeover by re-point (§5 D2 §B; the recon's load-bearing instruction).
  async linkExternalIdentity(args: {
    user_id: string;
    provider: string;
    provider_subject: string;
    email_snapshot: string | null;
  }): Promise<ExternalIdentityDto> {
    return this.identityRepo.linkExternalIdentity(args);
  }

  async findUserById(user_id: string): Promise<UserDto | null> {
    return this.identityRepo.findUserById(user_id);
  }

  async findMembership(args: {
    user_id: string;
    tenant_id: string;
  }): Promise<MembershipDto | null> {
    return this.identityRepo.findMembership(args);
  }

  // Aramo-Identity-Me-Endpoint — the self-read behind GET /v1/me. Resolves the
  // caller's own display data (NEVER another user's — the repo keys on the
  // composite (user_id, tenant_id) from the JWT). Returns null when the caller
  // has no membership in the tenant (the controller maps null → 404).
  //
  // Roles: ALL of the caller's active roles, projected to their human display
  // names (displayFromDescription — the same source the roles-catalog uses) and
  // ordered by presentation tier then name (metaRank), so a multi-role user
  // reads e.g. "Tenant Admin" before "Recruiter". The role line shows every
  // role; an empty membership (no roles) yields [].
  //
  // Tenant label: display_name, falling back to the workspace `name` when the
  // branding label is unset — never empty.
  async getMe(args: {
    user_id: string;
    tenant_id: string;
  }): Promise<MeView | null> {
    const ctx = await this.identityRepo.findMeContext(args);
    if (ctx === null) return null;
    const roles = [...ctx.roles]
      .sort(
        (a, b) =>
          metaRank(a.key) - metaRank(b.key) ||
          displayFromDescription(a.description, a.key).localeCompare(
            displayFromDescription(b.description, b.key),
          ),
      )
      .map((r) => displayFromDescription(r.description, r.key));
    return {
      user: { display_name: ctx.display_name, email: ctx.email },
      roles,
      tenant: {
        display_name: ctx.tenant_display_name ?? ctx.tenant_name,
        status: ctx.tenant_status,
      },
    };
  }

  // Settings S5-BE1 — tenant-users reads (the S5b prereq). The user-roster
  // is an ADMIN function gated by tenant:admin:user-manage; the read is
  // TENANT-WIDE within the admin scope (NOT D4b work-visibility-scoped —
  // the mutate side of the controller is already tenant-wide; a narrowed
  // read would be incoherent). The repo scopes the WHERE to tenant_id;
  // the controller derives tenant_id from authContext.
  async listTenantUsers(tenant_id: string): Promise<TenantUserView[]> {
    return this.identityRepo.listTenantUsers(tenant_id);
  }

  // §5 Auth-Hardening D4 — the recruiter-scoped minimal assignable roster
  // (broad: all active tenant members — the non-requisition pickers).
  async listAssignableTenantUsers(
    tenant_id: string,
  ): Promise<AssignableUserView[]> {
    return this.identityRepo.listAssignableTenantUsers(tenant_id);
  }

  // §5 Auth-Hardening D4 — the client-filtered assignable roster (the
  // requisition picker): active + client-mapped (user_ids resolved upstream
  // from company.UserClientAssignment) + req-carrying role.
  async listAssignableTenantUsersByIdsAndRoles(args: {
    tenant_id: string;
    user_ids: readonly string[];
    role_keys: readonly string[];
  }): Promise<AssignableUserView[]> {
    return this.identityRepo.listAssignableTenantUsersByIdsAndRoles(args);
  }

  // §5 Auth-Hardening D4b — the name-resolver directory (id→name for ALL tenant
  // users incl. inactive; optional batch user_ids).
  async listTenantUserDirectory(args: {
    tenant_id: string;
    user_ids?: readonly string[];
  }): Promise<DirectoryUserView[]> {
    return this.identityRepo.listTenantUserDirectory(args);
  }

  async getTenantUser(args: {
    user_id: string;
    tenant_id: string;
  }): Promise<TenantUserView | null> {
    return this.identityRepo.getTenantUser(args);
  }

  // AUTHZ-2: the FIRST runtime User-write surface. Originally bounded to
  // the platform-tier invitation flow (apps/platform-admin) after Cognito
  // AdminCreateUser returned the Cognito sub.
  //
  // Settings S3a (DUAL-TIER consumer): tenant tier (TenantUserLifecycleService)
  // + platform tier (PlatformInvitationService). The actor_user_id flows
  // through as the audit events' actor_id; the emitted audit events
  // (identity.user.created, identity.external_identity.linked,
  // identity.membership.created, identity.invitation.created) are unchanged
  // between tiers — the tenant_id on each event is enough to distinguish
  // the call site.
  //
  // D-AUTHZ-PLATFORM-INVITE-1 (in-service): role_keys + request_id are
  // threaded in so the D5 union-non-invertibility check runs HERE, BEFORE
  // the DB write and BEFORE any audit emission. Every caller is covered;
  // the prior caller-side contract is retired.
  // IC-2 PR-5 — platform-tier role keys (super_admin) are NEVER assignable
  // through a tenant-side path. Only a caller that explicitly asserts the
  // platform tier (apps/platform-admin's platform-admin invite against the
  // sentinel tenant) may pass allow_platform_roles=true; absence denies.
  // Fires BEFORE the D5 bundle check and before any write (safe-by-default).
  //
  // IC-3 PR-8 (IC-0 L10; PX-V1 §10) — second partition: the E-Sign PRODUCT
  // roles (esign_*) are assignable ONLY in a tenant that holds the `sign`
  // capability, read LIVE from the entitlement store (a Sign-only tenant
  // qualifies without any ATS dependency; an ATS-only tenant is refused with
  // VALIDATION_ERROR `esign_role_not_entitled`). The platform pool
  // (allow_platform_roles) is exempt exactly as before — the sentinel never
  // carries a product role through the platform-admin DTO. Fires BEFORE the
  // D5 union check and BEFORE any write, so an unentitled Sign role never
  // reaches the membership tables.
  //
  // D-ORG (§3.F) — `provisioning_capabilities`: the provisioning saga creates the
  // owner membership BEFORE it writes the TenantEntitlement rows (Cognito → identity
  // tx → entitlement tx, Lead ruling 7 compensation order), so a live read would see
  // an unentitled newborn tenant. The saga therefore passes the capability set it is
  // about to grant and the gate evaluates against THAT set — the same product rule,
  // evaluated on the tenant's declared subscription instead of a not-yet-written row.
  // Only the provisioning path sets it; every other caller reads live.
  //
  // ROLES-1 PR-1 (§4.2) — owner-only grants: when the change grants or removes
  // tenant_owner (before_role_keys -> role_keys; before is empty on a create), the caller
  // must hold tenant_owner (see OwnerRoleAuthority). Fires FIRST, before any other gate
  // and before any write.
  //
  // ROLES-1 PR-3 (routine safeguard, TD) — organization-admin grants: when the change
  // grants or removes tenant_admin (the ORGANIZATION administrator — organization-wide,
  // incl. every entitled product's admin rights after PR-2), the caller must hold
  // tenant_owner or tenant_admin (see assertOrgAdminRoleAuthority). A tenant:admin:
  // user-manage holder without an organization role (account_manager,
  // recruiting_manager) can no longer hand out organization administration. Fires right
  // after the owner rule, before any other gate and before any write.
  private async assertRoleKeysAssignable(args: {
    role_keys: readonly string[];
    tenant_id: string;
    allow_platform_roles?: boolean;
    provisioning_capabilities?: readonly string[];
    request_id: string;
    owner_role_authority?: OwnerRoleAuthority;
    before_role_keys?: readonly string[];
  }): Promise<void> {
    const ownerBefore = (args.before_role_keys ?? []).includes(TENANT_OWNER_ROLE_KEY);
    const ownerAfter = args.role_keys.includes(TENANT_OWNER_ROLE_KEY);
    if (ownerBefore !== ownerAfter) {
      await this.assertOwnerRoleAuthority({
        tenant_id: args.tenant_id,
        owner_role_authority: args.owner_role_authority,
        request_id: args.request_id,
        action: ownerAfter ? 'grant' : 'remove',
      });
    }
    const orgAdminBefore = (args.before_role_keys ?? []).includes(TENANT_ADMIN_ROLE_KEY);
    const orgAdminAfter = args.role_keys.includes(TENANT_ADMIN_ROLE_KEY);
    if (orgAdminBefore !== orgAdminAfter) {
      await this.assertOrgAdminRoleAuthority({
        tenant_id: args.tenant_id,
        owner_role_authority: args.owner_role_authority,
        request_id: args.request_id,
        action: orgAdminAfter ? 'grant' : 'remove',
      });
    }
    if (args.allow_platform_roles === true) return;
    const platformKeys = args.role_keys.filter((k) =>
      (PLATFORM_ROLE_KEYS as readonly string[]).includes(k),
    );
    if (platformKeys.length > 0) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'Platform-tier roles cannot be assigned to a tenant membership',
        400,
        {
          requestId: args.request_id,
          details: { reason: 'platform_role_not_assignable', role_keys: platformKeys },
        },
      );
    }
    const esignKeys = args.role_keys.filter((k) =>
      (ESIGN_PRODUCT_ROLE_KEYS as readonly string[]).includes(k),
    );
    const atsKeys = args.role_keys.filter((k) =>
      (ATS_PRODUCT_ROLE_KEYS as readonly string[]).includes(k),
    );
    if (esignKeys.length === 0 && atsKeys.length === 0) return;
    const capabilities: ReadonlySet<string> =
      args.provisioning_capabilities !== undefined
        ? new Set(args.provisioning_capabilities)
        : await this.entitlements.getCapabilities(args.tenant_id);
    // D-ORG (§3.F) — the ATS product partition is assignable only where the tenant
    // holds `ats` (symmetric with the Sign partition below). A Sign-only or
    // PERSONAL tenant therefore cannot be handed an ATS role; its owner keeps the
    // product-neutral org_admin. No automatic grant happens when a product is added.
    if (atsKeys.length > 0 && !capabilities.has('ats')) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'ATS roles require the ats capability on the tenant',
        400,
        {
          requestId: args.request_id,
          details: { reason: 'ats_role_not_entitled', role_keys: atsKeys, missing_capabilities: ['ats'] },
        },
      );
    }
    if (esignKeys.length > 0) {
      if (!capabilities.has('sign')) {
        throw new AramoError(
          'VALIDATION_ERROR',
          'Sign roles require the sign capability on the tenant',
          400,
          {
            requestId: args.request_id,
            details: {
              reason: 'esign_role_not_entitled',
              role_keys: esignKeys,
              missing_capabilities: ['sign'],
            },
          },
        );
      }
    }
  }

  // ROLES-1 PR-1 (§4.2) — the owner-only rule. Passes for the platform tier and system
  // provisioning; a tenant-user caller passes only while their own ACTIVE membership in
  // THIS tenant holds tenant_owner (read live, never from the token). Anything else,
  // including an absent authority, is 403 INSUFFICIENT_PERMISSIONS with
  // details.reason='owner_role_requires_owner'. Also used by the tenant-user disable and
  // revoke paths when their target holds tenant_owner.
  async assertOwnerRoleAuthority(args: {
    tenant_id: string;
    owner_role_authority?: OwnerRoleAuthority;
    request_id: string;
    action: 'grant' | 'remove' | 'disable' | 'revoke' | 'enable';
  }): Promise<void> {
    const authority = args.owner_role_authority;
    if (authority === 'platform' || authority === 'system') return;
    if (authority !== undefined) {
      const membership = await this.identityRepo.findMembership({
        user_id: authority.actor_user_id,
        tenant_id: args.tenant_id,
      });
      if (membership !== null && membership.is_active) {
        const keys = await this.identityRepo.findRoleKeysForMembership(membership.id);
        if (keys.includes(TENANT_OWNER_ROLE_KEY)) return;
      }
    }
    throw new AramoError(
      'INSUFFICIENT_PERMISSIONS',
      'Only an organization owner can grant, remove, disable, enable or revoke the owner role',
      403,
      {
        requestId: args.request_id,
        details: {
          reason: 'owner_role_requires_owner',
          role_key: TENANT_OWNER_ROLE_KEY,
          action: args.action,
        },
      },
    );
  }

  // ROLES-1 PR-3 (routine safeguard, TD) — the organization-admin rule: granting or
  // removing tenant_admin. Passes for the platform tier and system provisioning; a
  // tenant-user caller passes only while their own ACTIVE membership in THIS tenant holds
  // tenant_owner or tenant_admin (read live, never from the token). Anything else,
  // including an absent authority, is 403 INSUFFICIENT_PERMISSIONS with
  // details.reason='org_role_requires_org_admin'.
  async assertOrgAdminRoleAuthority(args: {
    tenant_id: string;
    owner_role_authority?: OwnerRoleAuthority;
    request_id: string;
    action: 'grant' | 'remove';
  }): Promise<void> {
    const authority = args.owner_role_authority;
    if (authority === 'platform' || authority === 'system') return;
    if (authority !== undefined) {
      const membership = await this.identityRepo.findMembership({
        user_id: authority.actor_user_id,
        tenant_id: args.tenant_id,
      });
      if (membership !== null && membership.is_active) {
        const keys = await this.identityRepo.findRoleKeysForMembership(membership.id);
        if (keys.includes(TENANT_OWNER_ROLE_KEY) || keys.includes(TENANT_ADMIN_ROLE_KEY)) return;
      }
    }
    throw new AramoError(
      'INSUFFICIENT_PERMISSIONS',
      'Only an organization owner or administrator can grant or remove the organization administrator role',
      403,
      {
        requestId: args.request_id,
        details: {
          reason: 'org_role_requires_org_admin',
          role_key: TENANT_ADMIN_ROLE_KEY,
          action: args.action,
        },
      },
    );
  }

  // Sign Personal is single-user (PO 2026-11-02). Invite paths call this BEFORE any
  // Cognito side effect; the identity transactions re-check under a row lock
  // (assertPersonalSeatFreeTx) and their PersonalTenantSeatTakenError is mapped by
  // rethrowPersonalSeatTaken to the same governed refusal.
  async assertPersonalSeatAvailable(args: { tenant_id: string; request_id: string }): Promise<void> {
    if (await this.identityRepo.personalTenantSeatTaken(args.tenant_id)) {
      throw personalSeatTakenError(args.request_id);
    }
  }

  async createUserFromInvitation(args: {
    email: string;
    display_name: string | null;
    provider: string;
    provider_subject: string;
    tenant_id: string;
    role_keys: readonly string[];
    role_ids: readonly string[];
    actor_user_id: string;
    request_id: string;
    // IC-2 PR-5 — only the platform-admin invite (sentinel tenant) sets this.
    allow_platform_roles?: boolean;
    // D-ORG — provisioning only: the capability set the saga grants right after
    // this write (the product-role gate evaluates against it, not a live read).
    provisioning_capabilities?: readonly string[];
    // ROLES-1 PR-1 (§4.2) — required to grant tenant_owner.
    owner_role_authority?: OwnerRoleAuthority;
    // Sign per-seat pricing (directive v1.0 §3.2) — the seat-limit guard (platform-console invites).
    seat_guard?: SeatGuard;
  }): Promise<{ user: UserDto; membership_id: string }> {
    await this.assertRoleKeysAssignable(args);
    // D5 integrity gate — in-service. No-ops at length<2; rejects an
    // invertible union with VALIDATION_ERROR (details.reason=
    // 'invertible_role_union'); see-all-tier bypass derived internally.
    await this.roleBundle.assertUnionNonInvertible({
      role_keys: args.role_keys,
      request_id: args.request_id,
    });

    await this.assertPersonalSeatAvailable(args);

    // IC-1 PR-1 — one User, one tenant. Normalized lookup; same-tenant →
    // preserved 409 INVITATION_ALREADY_EXISTS; other-tenant → audit + 409
    // EMAIL_UNAVAILABLE (details {}). Fires BEFORE the DB write.
    const email = normalizeEmail(args.email);
    const guardArgs = {
      email,
      tenant_id: args.tenant_id,
      actor_user_id: args.actor_user_id,
      request_id: args.request_id,
      tier: 'platform' as const,
    };
    await this.assertInviteEmailAvailable(guardArgs);

    const user_id = uuidv7();
    let result;
    try {
      result =
        await this.identityRepo.createUserWithExternalIdentityAndMembership({
          user_id,
          email,
          display_name: args.display_name,
          provider: args.provider,
          provider_subject: args.provider_subject,
          tenant_id: args.tenant_id,
          role_ids: args.role_ids,
          ...(args.seat_guard !== undefined ? { seat_guard: args.seat_guard } : {}),
        });
    } catch (err) {
      rethrowPersonalSeatTaken(err, args.request_id);
      rethrowSeatLimitReached(err, args.request_id);
      // Race backstop: a User.email P2002 lost after the pre-check maps to
      // the governed 409s (never a raw P2002 / HTTP 500).
      await this.mapUserEmailCollision(err, guardArgs);
      throw err;
    }

    // Audit emission — best-effort (the wrapper swallows failures + logs).
    // identity.user.created + identity.external_identity.linked are GLOBAL
    // events (tenant_id null per the EVENT_TYPES -> index-category mapping);
    // identity.membership.created + identity.invitation.created are tenant-
    // scoped (carry the invited-into tenant_id). The two split sites are
    // required by `assertMappingObeyed` in the audit repository.
    await this.audit.writeGlobalEvent({
      event_type: 'identity.user.created',
      actor_type: 'user',
      actor_id: args.actor_user_id,
      subject_id: result.user.id,
      payload: { email: args.email, source: 'invitation' },
    });
    await this.audit.writeGlobalEvent({
      event_type: 'identity.external_identity.linked',
      actor_type: 'user',
      actor_id: args.actor_user_id,
      subject_id: result.user.id,
      payload: {
        provider: args.provider,
        provider_subject: args.provider_subject,
      },
    });
    await this.audit.writeEvent({
      event_type: 'identity.membership.created',
      actor_type: 'user',
      actor_id: args.actor_user_id,
      tenant_id: args.tenant_id,
      subject_id: result.user.id,
      payload: { membership_id: result.membership_id },
    });
    await this.audit.writeEvent({
      event_type: 'identity.invitation.created',
      actor_type: 'user',
      actor_id: args.actor_user_id,
      tenant_id: args.tenant_id,
      subject_id: result.user.id,
      payload: {
        email: args.email,
        provider: args.provider,
        provider_subject: args.provider_subject,
        role_ids: [...args.role_ids],
      },
    });

    return { user: result.user, membership_id: result.membership_id };
  }

  // Invite-S2 (Pattern-2) — the NO-SUB invite create. The tenant-tier
  // federated-invite counterpart to createUserFromInvitation: it mirrors that
  // method MINUS the Cognito sub. No ExternalIdentity is written (no sub is
  // minted at invite time — it links at first federated login via the
  // reconcile spine, exactly as the seeded Astre owner already does), so the
  // identity.external_identity.linked audit event is NOT emitted here.
  //
  // The D5 union-non-invertibility gate runs HERE (REUSED as-is from
  // createUserFromInvitation), BEFORE the DB write and BEFORE any audit
  // emission — every multi-role invite is covered. On success it also issues
  // the Invitation token (hash persisted, raw returned ONCE for the email
  // link) and returns the new response shape (invitation_id + the raw token
  // for the caller's email step; the membership starts in invite_status
  // INVITED).
  // Sign federated owner signup (Aramo-Sign-Signup-Federated-Owner, AUTH-SIGNIN-1)
  // — the self-service organization owner, created WITHOUT a Cognito user and
  // WITHOUT an ExternalIdentity: the owner signs in later with Google or
  // Microsoft and the provider-checked verified-email reconcile links them. The
  // email was proven by the signup link, so there is no invitation token and the
  // membership is ACTIVE (no second accept step). Same role and IC-1 guards as
  // the invite path; same single User-creating site (createUserWithMembership).
  async createFederatedOwnerNoSub(args: {
    email: string;
    display_name: string | null;
    tenant_id: string;
    role_keys: readonly string[];
    role_ids: readonly string[];
    actor_user_id: string;
    request_id: string;
    // ROLES-1 PR-1 (§4.2) — required to grant tenant_owner.
    owner_role_authority?: OwnerRoleAuthority;
  }): Promise<{ user: UserDto; membership_id: string }> {
    await this.assertRoleKeysAssignable(args);
    await this.roleBundle.assertUnionNonInvertible({ role_keys: args.role_keys, request_id: args.request_id });
    const email = normalizeEmail(args.email);
    const guardArgs = { email, tenant_id: args.tenant_id, actor_user_id: args.actor_user_id, request_id: args.request_id, tier: 'tenant' as const };
    await this.assertInviteEmailAvailable(guardArgs);
    const user_id = uuidv7();
    let result;
    try {
      result = await this.identityRepo.createUserWithMembership({
        user_id,
        email,
        display_name: args.display_name,
        tenant_id: args.tenant_id,
        role_ids: args.role_ids,
        invite_status: 'ACTIVE',
      });
    } catch (err) {
      rethrowPersonalSeatTaken(err, args.request_id);
      await this.mapUserEmailCollision(err, guardArgs);
      throw err;
    }
    await this.audit.writeGlobalEvent({
      event_type: 'identity.user.created',
      actor_type: 'system',
      actor_id: args.actor_user_id,
      subject_id: result.user.id,
      payload: { email: args.email, source: 'sign.self_service_signup' },
    });
    return { user: result.user, membership_id: result.membership_id };
  }

  async createInvitedUserNoSub(args: {
    email: string;
    display_name: string | null;
    tenant_id: string;
    role_keys: readonly string[];
    role_ids: readonly string[];
    actor_user_id: string;
    request_id: string;
    // ROLES-1 PR-1 (§4.2) — required to invite someone as tenant_owner.
    owner_role_authority?: OwnerRoleAuthority;
    // Sign per-seat pricing (directive v1.0 §3.2) — the seat-limit guard (an invite with Sign send access).
    seat_guard?: SeatGuard;
  }): Promise<{
    user: UserDto;
    membership_id: string;
    invitation_id: string;
    raw_token: string;
    expires_at: string;
  }> {
    // IC-2 PR-5 — tenant-tier invite: platform roles are never assignable.
    await this.assertRoleKeysAssignable(args);
    // D5 integrity gate — in-service. No-ops at length<2; rejects an
    // invertible union with VALIDATION_ERROR before any write.
    await this.roleBundle.assertUnionNonInvertible({
      role_keys: args.role_keys,
      request_id: args.request_id,
    });

    await this.assertPersonalSeatAvailable(args);

    // IC-1 PR-1 — one User, one tenant (tenant tier). Normalized lookup;
    // same-tenant → preserved 409 INVITATION_ALREADY_EXISTS; other-tenant →
    // audit + 409 EMAIL_UNAVAILABLE (details {}). Fires BEFORE the DB write,
    // so a refused invite leaves no User / membership / Invitation row.
    const email = normalizeEmail(args.email);
    const guardArgs = {
      email,
      tenant_id: args.tenant_id,
      actor_user_id: args.actor_user_id,
      request_id: args.request_id,
      tier: 'tenant' as const,
    };
    await this.assertInviteEmailAvailable(guardArgs);

    const user_id = uuidv7();
    let result;
    try {
      result = await this.identityRepo.createUserWithMembership({
        user_id,
        email,
        display_name: args.display_name,
        tenant_id: args.tenant_id,
        role_ids: args.role_ids,
        ...(args.seat_guard !== undefined ? { seat_guard: args.seat_guard } : {}),
      });
    } catch (err) {
      rethrowPersonalSeatTaken(err, args.request_id);
      rethrowSeatLimitReached(err, args.request_id);
      // Race backstop: a User.email P2002 lost after the pre-check maps to
      // the governed 409s (never a raw P2002 / HTTP 500).
      await this.mapUserEmailCollision(err, guardArgs);
      throw err;
    }

    // Issue the invite token (mirror RefreshToken: hash at rest, raw once).
    const { raw, hash } = generateInvitationToken();
    const expires_at = new Date(Date.now() + INVITATION_TTL_MS);
    const invitation = await this.identityRepo.createInvitation({
      user_id,
      tenant_id: args.tenant_id,
      membership_id: result.membership_id,
      token_hash: hash,
      expires_at,
    });

    // Audit emission — best-effort (the wrapper swallows failures + logs).
    // identity.user.created is GLOBAL; membership.created + invitation.created
    // are tenant-scoped. NO identity.external_identity.linked (no sub minted).
    await this.audit.writeGlobalEvent({
      event_type: 'identity.user.created',
      actor_type: 'user',
      actor_id: args.actor_user_id,
      subject_id: result.user.id,
      payload: { email: args.email, source: 'invitation' },
    });
    await this.audit.writeEvent({
      event_type: 'identity.membership.created',
      actor_type: 'user',
      actor_id: args.actor_user_id,
      tenant_id: args.tenant_id,
      subject_id: result.user.id,
      payload: { membership_id: result.membership_id },
    });
    await this.audit.writeEvent({
      event_type: 'identity.invitation.created',
      actor_type: 'user',
      actor_id: args.actor_user_id,
      tenant_id: args.tenant_id,
      subject_id: result.user.id,
      payload: {
        email: args.email,
        invitation_id: invitation.id,
        role_ids: [...args.role_ids],
        flow: 'pattern2_federated',
      },
    });

    return {
      user: result.user,
      membership_id: result.membership_id,
      invitation_id: invitation.id,
      raw_token: raw,
      expires_at: invitation.expires_at,
    };
  }

  // Invite-S2 — the ACCEPT primitive behind the public acceptance endpoint.
  // Validates the URL-supplied raw token by its stored hash, enforces the
  // single-use / expiry / revoke invariants (each a CLEAR 4xx, never a 500),
  // then atomically stamps accepted_at + flips the membership INVITED →
  // ACCEPTED and emits identity.invitation.accepted. It issues NO session and
  // forces NO sign-in — it returns the context the lifecycle service needs to
  // send the acceptance-confirmation email. Identity-writes stay here in
  // libs/identity; the public controller + the email send live one layer out.
  async acceptInvitationByToken(args: {
    raw_token: string;
    request_id: string;
  }): Promise<{
    invitation_id: string;
    user_id: string;
    membership_id: string;
    tenant_id: string;
    role_keys: string[];
    email: string;
    tenant_name: string;
    tenant_display_name: string | null;
  }> {
    const invalid = (reason: string): AramoError =>
      new AramoError(
        'VALIDATION_ERROR',
        'invitation is invalid or expired',
        400,
        { requestId: args.request_id, details: { reason } },
      );

    const token = (args.raw_token ?? '').trim();
    if (token.length === 0) throw invalid('missing_token');

    const hash = hashInvitationToken(token);
    const invitation = await this.identityRepo.findInvitationByHash(hash);
    if (invitation === null) throw invalid('invalid_token');
    if (invitation.revoked_at !== null) throw invalid('revoked');
    if (invitation.accepted_at !== null) throw invalid('already_accepted');
    if (new Date(invitation.expires_at).getTime() <= Date.now()) {
      throw invalid('expired');
    }

    const accepted_at = new Date();
    await this.identityRepo.acceptInvitationTx({
      invitation_id: invitation.id,
      membership_id: invitation.membership_id,
      accepted_at,
    });

    // Platform-Console Increment-2 PR-1 (R10) — resolve the accepted membership's
    // role keys so (a) the identity.invitation.accepted payload is enriched with
    // tenant_id + role_keys, and (b) the caller (InvitationLifecycleService) can
    // fire the inline tenant activation only for a tenant_owner acceptance.
    const role_keys = await this.identityRepo.findRoleKeysForMembership(
      invitation.membership_id,
    );

    await this.audit.writeEvent({
      event_type: 'identity.invitation.accepted',
      actor_type: 'user',
      actor_id: invitation.user_id,
      tenant_id: invitation.tenant_id,
      subject_id: invitation.user_id,
      payload: {
        invitation_id: invitation.id,
        membership_id: invitation.membership_id,
        tenant_id: invitation.tenant_id,
        role_keys,
      },
    });

    // Reads for the confirmation email (best-effort labels; the accept itself
    // already committed). A missing user/tenant degrades the email greeting,
    // never the acceptance.
    const user = await this.identityRepo.findUserById(invitation.user_id);
    const tenant = await this.identityRepo.findTenantNameById(invitation.tenant_id);

    return {
      invitation_id: invitation.id,
      user_id: invitation.user_id,
      membership_id: invitation.membership_id,
      tenant_id: invitation.tenant_id,
      role_keys,
      email: user?.email ?? '',
      tenant_name: tenant?.name ?? 'your workspace',
      tenant_display_name: tenant?.display_name ?? null,
    };
  }

  // Invite-S2 — the tenant label for the invite email greeting: the branding
  // display_name, falling back to the workspace name (same precedence as
  // GET /v1/me), and a neutral default for an unknown tenant.
  // IC-3 PR-7 — tenant access state for the user re-enable leg (SUSPENDED /
  // CLOSED / soft-disabled tenants never get a user re-enabled at the IdP).
  async getTenantAccessState(
    tenant_id: string,
  ): Promise<{ status: string; is_active: boolean } | null> {
    return this.identityRepo.findTenantAccessStateById(tenant_id);
  }

  // SUBDOMAIN-1 (LOCKED) S-7 — the tenant's Aramo address, or null.
  async getTenantSlug(tenant_id: string): Promise<string | null> {
    return this.identityRepo.findTenantSlugById(tenant_id);
  }

  async getTenantLabel(tenant_id: string): Promise<string> {
    const t = await this.identityRepo.findTenantNameById(tenant_id);
    return t?.display_name ?? t?.name ?? 'your workspace';
  }

  // Domain-Enforcement P1 — the invite domain-lock loads the tenant's locked
  // domain through here. null = unset (legacy) or unknown tenant → the lock
  // allows through (NULL never occurs for a real tenant once provision sets
  // it + Astre is backfilled).
  async getTenantAllowedDomain(tenant_id: string): Promise<string | null> {
    return this.identityRepo.findTenantAllowedDomainById(tenant_id);
  }

  // People&Access activation-on-sign-in fix — THE SINGLE membership-activation
  // seam. The session-orchestrator calls this on EVERY authenticated session
  // (both by-sub HIT and MISS), so a user who reaches first sign-in by-sub HIT
  // — their Cognito sub was linked before the membership was accepted — is
  // activated too. It replaces the original link-coupled ACTIVE-hook, which
  // fired only on the one-time sub-link and so left by-sub-HIT users stuck at
  // ACCEPTED. Strict + idempotent: ONLY ACCEPTED→ACTIVE on an active
  // membership; never INVITED, never disabled, never a downgrade.
  async activateAcceptedMembershipsOnSession(args: {
    user_id: string;
  }): Promise<{ activated: number }> {
    return this.identityRepo.activateAcceptedMembershipsForUser(args.user_id);
  }

  // Invite-S2 — admin revoke of a still-pending invite (§4.3 backend method;
  // the FE action is S3). Idempotent at the repo (already-revoked / accepted
  // invites are not re-stamped). Returns whether a row changed.
  async revokeInvitation(args: {
    invitation_id: string;
  }): Promise<{ changed: boolean }> {
    return this.identityRepo.revokeInvitation({
      invitation_id: args.invitation_id,
      revoked_at: new Date(),
    });
  }

  // Invite-S3 — resolve the active invitation for a user in a tenant (the S3
  // admin actions key on user_id, with no invitation_id on the roster row).
  async findActiveInvitation(args: {
    user_id: string;
    tenant_id: string;
  }): Promise<InvitationDto | null> {
    return this.identityRepo.findActiveInvitationByUserAndTenant(args);
  }

  // Invite-S3 (§4.3) — rotate an invitation's token. Mints a fresh token
  // (hash at rest, raw returned ONCE for the resend email link, mirroring the
  // create path), resets the 7-day TTL, and clears accepted_at/revoked_at so
  // the invite is live-pending again. Returns the raw token + the new expiry.
  async rotateInvitationToken(args: {
    invitation_id: string;
  }): Promise<{ raw_token: string; expires_at: string }> {
    const { raw, hash } = generateInvitationToken();
    const expires_at = new Date(Date.now() + INVITATION_TTL_MS);
    await this.identityRepo.rotateInvitationToken({
      invitation_id: args.invitation_id,
      token_hash: hash,
      expires_at,
    });
    return { raw_token: raw, expires_at: expires_at.toISOString() };
  }

  // Invite-S3 (§4.4) — mutate User.email (the FAILED-only edit path). The
  // FAILED-only precondition is enforced by the caller (lifecycle service); a
  // @unique collision propagates as the Prisma error the caller maps to a 4xx.
  async updateUserEmail(args: {
    user_id: string;
    email: string;
  }): Promise<void> {
    await this.identityRepo.updateUserEmail(args);
  }

  // IC-1 PR-1 (Amendment A1 §2): the AUTHZ-2 "new-tenant re-invite" entry
  // point addMembershipForExistingUser — Lead ruling 8 case 3 — is RETIRED
  // together with its repository writer. An existing User invited into a
  // different tenant is refused (409 EMAIL_UNAVAILABLE) by the in-service
  // guard above; no platform operator, tenant administrator, provisioner or
  // reconciliation path may bind a second membership for an existing User.

  // AUTHZ-2: same-tenant role replacement (Lead ruling 8 case 2). The
  // membership row stays; the role junction is reconciled.
  //
  // D-AUTHZ-PLATFORM-INVITE-1 (in-service): role_keys + request_id threaded
  // for the D5 gate (fires BEFORE the reconcile so an invertible union
  // never reaches the createMany/deleteMany inside the $transaction).
  async replaceMembershipRoles(args: {
    membership_id: string;
    // IC-3 PR-8 — the membership's tenant (the caller already resolved the
    // membership within it); the Sign-partition assignability gate reads this
    // tenant's live capabilities.
    tenant_id: string;
    role_keys: readonly string[];
    role_ids: readonly string[];
    request_id: string;
    // IC-2 PR-5 — only the platform-admin flow (sentinel tenant) sets this.
    allow_platform_roles?: boolean;
    // ROLES-1 PR-1 (§4.2) — required when the change grants or removes tenant_owner.
    owner_role_authority?: OwnerRoleAuthority;
    // Sign per-seat pricing (directive v1.0 §3.2) — set when the change grants Sign send access.
    seat_guard?: SeatGuard;
  }): Promise<{ added_role_ids: string[]; removed_role_ids: string[] }> {
    // ROLES-1 PR-1 (§4.2) — the membership's CURRENT keys decide whether this change
    // grants or removes tenant_owner (read live). The platform tier and system paths are
    // authorized either way, so they skip the read (before = target: no owner delta).
    const privileged =
      args.owner_role_authority === 'platform' || args.owner_role_authority === 'system';
    const before_role_keys = privileged
      ? args.role_keys
      : await this.identityRepo.findRoleKeysForMembership(args.membership_id);
    await this.assertRoleKeysAssignable({ ...args, before_role_keys });
    await this.roleBundle.assertUnionNonInvertible({
      role_keys: args.role_keys,
      request_id: args.request_id,
    });

    // §4.1 — the DB last-owner trigger is the backstop; the repository maps its refusal
    // to 409 TENANT_LAST_OWNER.
    try {
      return await this.identityRepo.replaceMembershipRoles({
        membership_id: args.membership_id,
        role_ids: args.role_ids,
        request_id: args.request_id,
        ...(args.seat_guard !== undefined ? { seat_guard: args.seat_guard } : {}),
      });
    } catch (err) {
      rethrowSeatLimitReached(err, args.request_id);
      throw err;
    }
  }

  // Aramo-Sign-Mobile-Amendment-M-A8 §2.3 — remove one product's role keys from a
  // membership and revoke that product's sessions, in one repository transaction
  // (see IdentityRepository.removeProductAccess). The caller (the tenant-user
  // lifecycle service) has already resolved the membership in the caller's tenant
  // and refused organization-role holders.
  async removeProductAccess(
    args: Parameters<IdentityRepository['removeProductAccess']>[0],
  ): ReturnType<IdentityRepository['removeProductAccess']> {
    return this.identityRepo.removeProductAccess(args);
  }

  async resolveRoleIdsByKeys(role_keys: readonly string[]): Promise<string[]> {
    const map = await this.identityRepo.findRoleIdsByKeys(role_keys);
    const missing = role_keys.filter((k) => !map.has(k));
    if (missing.length > 0) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'Unknown role key(s)',
        400,
        { requestId: 'invitation', details: { missing_role_keys: missing } },
      );
    }
    return role_keys.map((k) => map.get(k)!);
  }

  async findRoleIdsForMembership(membership_id: string): Promise<string[]> {
    return this.identityRepo.findRoleIdsForMembership(membership_id);
  }

  async findRoleKeysForMembership(membership_id: string): Promise<string[]> {
    return this.identityRepo.findRoleKeysForMembership(membership_id);
  }

  // Settings S3a — soft-disable a tenant membership. Identity-first leg
  // of the disable saga (the Cognito leg is the lifecycle service's job
  // because libs/identity does not import the AWS SDK; the controller's
  // saga calls this, then the Cognito port, then compensates via
  // reEnableMembership on Cognito failure).
  //
  // Returns the prior state so the saga can decide whether to emit the
  // identity.tenant_user.disabled audit event (only on a true→false
  // transition; an idempotent re-disable suppresses emission per the
  // S2 no-op-no-audit precedent) and whether to invoke the Cognito
  // disable (only when changed=true; an already-disabled membership
  // means Cognito was already toggled on the prior disable).
  async disableMembership(args: {
    user_id: string;
    tenant_id: string;
    request_id?: string;
  }): Promise<
    | { changed: true; membership_id: string }
    | { changed: false; membership_id: string; already_disabled: true }
    | null
  > {
    // ROLES-1 PR-1 (§4.1) — disabling the last active tenant_owner is refused by the DB
    // trigger (409 TENANT_LAST_OWNER via the repository).
    const result = await this.identityRepo.disableMembership({
      user_id: args.user_id,
      tenant_id: args.tenant_id,
      ...(args.request_id === undefined ? {} : { request_id: args.request_id }),
    });
    if (result === null) return null;
    if (result.changed === true) {
      return { changed: true, membership_id: result.membership_id };
    }
    return {
      changed: false,
      membership_id: result.membership_id,
      already_disabled: true,
    };
  }

  // Settings S3a — re-enable compensation. Invoked by the lifecycle
  // saga ONLY when the Cognito disable leg fails after the identity
  // flip committed; restores is_active=true and clears deactivated_at.
  // Idempotent.
  async reEnableMembership(args: {
    user_id: string;
    tenant_id: string;
    // Sign per-seat pricing (directive v1.0 §3.2) — the tenant-user re-enable of a Sign sender only.
    seat_guard?: SeatGuard;
    request_id?: string;
  }): Promise<{ membership_id: string } | null> {
    try {
      return await this.identityRepo.reEnableMembership({
        user_id: args.user_id,
        tenant_id: args.tenant_id,
        ...(args.seat_guard !== undefined ? { seat_guard: args.seat_guard } : {}),
      });
    } catch (err) {
      rethrowSeatLimitReached(err, args.request_id ?? 'tenant-user.enable');
      throw err;
    }
  }

  // Sign per-seat pricing (directive v1.0 §3.2, S-4) — the tenant's seats in use.
  async countSignSeats(tenant_id: string): Promise<number> {
    return this.identityRepo.countSignSeats(tenant_id);
  }
}

function personalSeatTakenError(request_id: string): AramoError {
  return new AramoError('VALIDATION_ERROR', 'A Personal account has a single user; it cannot add members', 400, {
    requestId: request_id,
    details: { reason: PERSONAL_SINGLE_USER_REASON },
  });
}

function rethrowPersonalSeatTaken(err: unknown, request_id: string): void {
  if (err instanceof PersonalTenantSeatTakenError) throw personalSeatTakenError(request_id);
}
