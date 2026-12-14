import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { MAILER_PORT, type MailerPort } from '@aramo/mailer';

import { IdentityService } from '../identity.service.js';
import type { UserDto } from '../dto/user.dto.js';
import {
  extractEmailDomain,
  normalizeEmail,
} from '../util/email-domain.js';
import { TENANT_OWNER_ROLE_KEY } from '../util/tenant-last-owner.js';
import { ESIGN_ROLE_KEYS } from '../dto/esign-permissions.js';

import {
  TENANT_COGNITO_PORT,
  type TenantCognitoPort,
} from './tenant-cognito.port.js';
import {
  AUDIT_FINANCIALS_GATE,
  type AuditFinancialsGate,
} from './audit-financials-gate.port.js';
import {
  buildAcceptUrl,
  loadInviteLinkConfig,
  onTenantHost,
  renderAcceptanceEmail,
  renderInviteEmail,
} from './invite-emails.js';
import { deriveDisplayedStatus } from './invitation-token.js';
import { SEAT_LIMIT_PORT, type SeatGuard, type SeatLimitPort, holdsSignSendAccess, seatGuardOf } from './seat-limit.port.js';

// Settings S4 — the narrow role-key whose grant is policy-gated by the
// tenant's `audit.financials_enabled` KNOWN_SETTING. Exported as a const
// (not a string-literal repeated at the call site) so the load-bearing
// match is single-source-of-truth between the precondition and the
// proof-side tests.
const AUDITOR_WITH_FINANCIALS_ROLE_KEY = 'auditor_with_financials';

// Settings S3a — TenantUserLifecycleService.
//
// The cross-store saga orchestrator for tenant-admin user lifecycle:
//   - invite (2-leg: Cognito-tenant-pool → identity; NO entitlement leg,
//     because capabilities are tenant-level and a per-user invite never
//     mutates the tenant's capability grant).
//   - disable (identity-first → Cognito-tenant-pool, with re-enable
//     compensation on Cognito failure).
//
// The DESIGN MIRRORS apps/platform-admin's PlatformInvitationService
// (the AUTHZ-2 precedent) but applies in the tenant tier and on a
// different invariant set:
//   - tenant_id comes from the caller's AuthContext (the controller
//     never accepts a body-supplied tenant_id — per-tenant isolation).
//   - the invite's D5 union-non-invertibility check fires here BEFORE
//     the Cognito leg (so a multi-role invite with an invertible union
//     is rejected without any external side effect).
//   - the disable's identity-first order is deliberate: our access
//     decision (EntitlementGuard + session pipeline) gates on
//     membership.is_active, so flipping the membership first means
//     access is denied the moment the identity tx commits; the inverse
//     order would open a "Cognito disabled / membership active" split-
//     state window. On a Cognito failure post-flip, the identity flip
//     is rolled back (reEnableMembership) so the prior consistent
//     state is restored.
//
// The saga does NOT auto-reassign work owned by the disabled user
// (UserClientAssignment / D4a edges stay intact). Reassignment is a
// separate operational action via the live D4a endpoints — the disable
// surface is the user-state mutation only.

export interface InviteResult {
  user: UserDto;
  membership_id: string;
  // Invite-S2 — the Pattern-2 response: the 3-state field's initial value
  // (always INVITED at create) + the issued invitation's id. The dead
  // cognito_sub is gone (no sub is minted at invite time — it links at first
  // federated login).
  invite_status: string;
  invitation_id: string;
}

export interface DisableResult {
  membership_id: string;
  changed: boolean;
  already_disabled: boolean;
}

// Settings S3b — role-assign result. The reconcile can yield BOTH adds AND
// removes in a single PATCH; the controller emits two audit events when both
// deltas are non-empty (and zero when neither is — the empty-delta-no-audit
// precedent). before / after carry role KEYS (not ids) so the audit row is
// human-readable; the delta lists are derived from the key sets.
export interface AssignRolesResult {
  membership_id: string;
  before_role_keys: string[];
  after_role_keys: string[];
  added_role_keys: string[];
  removed_role_keys: string[];
}

// Aramo-Sign-Mobile-Amendment-M-A8 §2.3 — the result of DELETE
// /v1/tenant/users/:user_id/products/sign (counts only; never a token or session id).
export interface RemoveProductAccessResult {
  membership_id: string;
  product: 'sign';
  removed_role_keys: string[];
  after_role_keys: string[];
  refresh_tokens_revoked: number;
  device_sessions_revoked: number;
  changed: boolean;
}

// M-A8 §2.3 — the Sign session consumers revoked with Sign access: browser `sign` and
// native `sign_native` refresh tokens; native device sessions carry consumer `sign`.
export const SIGN_REFRESH_TOKEN_CONSUMERS: readonly string[] = ['sign', 'sign_native'];
export const SIGN_NATIVE_SESSION_CONSUMER = 'sign';
// The organization roles carry Sign authority of their own (ADR-0035 R1); removing
// Sign access never touches them, so a holder keeps Sign through that role.
const ORGANIZATION_ROLE_KEYS: readonly string[] = [TENANT_OWNER_ROLE_KEY, 'tenant_admin'];

@Injectable()
export class TenantUserLifecycleService {
  private readonly logger = new Logger(TenantUserLifecycleService.name);

  // D-AUTHZ-PLATFORM-INVITE-1 (Gate-6, in-service ruling): RoleBundleValidator
  // is no longer a dependency here — the D5 union-non-invertibility check
  // moved INTO IdentityService's three membership-role-write methods, so
  // every caller (tenant, platform, future) is covered safe-by-construction.
  // The validator remains a provider in IdentityModule (registered for
  // IdentityService injection); other consumers of libs/identity can still
  // import the class directly if they need it.
  constructor(
    private readonly identitySvc: IdentityService,
    @Inject(TENANT_COGNITO_PORT) private readonly cognito: TenantCognitoPort,
    @Inject(AUDIT_FINANCIALS_GATE)
    private readonly auditFinancialsGate: AuditFinancialsGate,
    // Invite-S2 — the S1 generic mailer. Injected here for the invite email
    // (sent at INVITED). MailerModule binds MAILER_PORT in IdentityModule's
    // scope (a clean static leaf import — no forRoot, no multi-instance risk).
    @Inject(MAILER_PORT) private readonly mailer: MailerPort,
    // Sign Business per-seat pricing (directive v1.0 §3.2) — the seat limit. apps/ats-service binds it
    // (IdentityModule.forRoot); unbound = no limit.
    @Optional() @Inject(SEAT_LIMIT_PORT) private readonly seatLimit?: SeatLimitPort,
  ) {}

  /** Sign per-seat pricing — the identity write's seat guard, when the change takes a seat and a limit port is bound. */
  private seatGuardArg(tenant_id: string, takesSeat: boolean): { seat_guard?: SeatGuard } {
    const guard = takesSeat ? seatGuardOf(this.seatLimit, tenant_id) : undefined;
    return guard === undefined ? {} : { seat_guard: guard };
  }

  // INVITE — Pattern-2 (no-sub) flow.
  //   step 0: validate role_keys is non-empty.
  //   step 1: resolve role-keys → ids.
  //   step 2: no-sub identity create + token issue via
  //           createInvitedUserNoSub (the D5 union-non-invertibility gate
  //           runs INSIDE it, BEFORE any write; no Cognito user is minted).
  //           IC-1 PR-1 (Amendment A1 §4): the one-User-one-tenant guard
  //           ALSO runs inside it, after D5 and before the write, on the
  //           normalized email — same-tenant → 409 INVITATION_ALREADY_EXISTS;
  //           owned by another tenant → tenant-scoped audit + 409
  //           EMAIL_UNAVAILABLE (details {}); a User.email P2002 lost
  //           between pre-check and insert maps to the same governed 409s.
  //           A refused invite persists nothing and sends no email.
  //   step 3: send the invite email (S1 mailer) with the raw token link.
  // The audit events (identity.user.created / membership.created /
  // invitation.created) are emitted from inside createInvitedUserNoSub —
  // NO identity.external_identity.linked (no sub) and no new event types.
  //
  // There is NO Cognito leg and therefore NO Cognito-rollback saga: the
  // federated sub is minted by Cognito at the invitee's FIRST login and
  // linked by the reconcile spine (which also flips the membership to
  // ACTIVE). adminCreateUser stays RETAINED in the adapter for the
  // backlogged native-account path; it is not called here.
  async inviteTenantUser(args: {
    tenant_id: string;
    email: string;
    display_name: string | null;
    role_keys: readonly string[];
    actor_user_id: string;
    request_id: string;
  }): Promise<InviteResult> {
    // Step 0 — role_keys must be non-empty (an invite without a role would
    // produce a Membership with zero role assignments, leaving the user with
    // no scopes; reject up-front rather than create an inert membership).
    if (args.role_keys.length === 0) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'invitation requires at least one role_key',
        400,
        {
          requestId: args.request_id,
          details: { reason: 'empty_role_keys' },
        },
      );
    }

    // Domain-Enforcement P1 — normalize the invited email ONCE (trim +
    // lowercase) and use the normalized form for the domain-lock, the store,
    // AND the email send. Normalizing on store closes the latent reconcile bug
    // (a mixed-case invite — `Divya@astreinc.com` — was stored verbatim while
    // the reconcile spine looks up the lowercased login email, so it could
    // fail to reconcile). The reconcile spine itself is NOT rewired here.
    const email = normalizeEmail(args.email);

    // Domain-Enforcement P1 — the invite domain-lock (exact match). Load the
    // tenant's locked allowed_domain; the invited email's domain MUST equal it
    // exactly (no subdomain/suffix match — `user@mail.astreinc.com` is REJECTED
    // when allowed_domain=astreinc.com). NULL allowed_domain (legacy tenant
    // pre-backfill) → allow-through (no lock); NULL does not occur for a real
    // tenant once provision sets it + Astre is backfilled. The personal/
    // disposable blocklist is NOT consulted here — the equality against an
    // already-non-personal allowed_domain enforces it transitively.
    const allowed_domain = await this.identitySvc.getTenantAllowedDomain(
      args.tenant_id,
    );
    if (allowed_domain !== null) {
      const invitedDomain = extractEmailDomain(email);
      if (invitedDomain !== allowed_domain) {
        throw new AramoError(
          'VALIDATION_ERROR',
          `This email must be on the tenant's domain (${allowed_domain})`,
          400,
          {
            requestId: args.request_id,
            details: {
              reason: 'email_domain_mismatch',
              allowed_domain,
              invited_domain: invitedDomain,
            },
          },
        );
      }
    }

    // Step 1 — resolve role keys to ids. resolveRoleIdsByKeys throws
    // VALIDATION_ERROR on unknown keys (existing behavior).
    const role_ids = await this.identitySvc.resolveRoleIdsByKeys(
      args.role_keys,
    );

    // Step 2 — no-sub identity create + token. The D5 union-non-invertibility
    // gate fires INSIDE createInvitedUserNoSub (REUSED as-is), BEFORE the DB
    // write and BEFORE any audit emission — an invertible bundle never
    // persists. The membership starts in invite_status INVITED. The email is
    // the NORMALIZED form (domain-locked + lowercased above).
    const created = await this.identitySvc.createInvitedUserNoSub({
      email,
      display_name: args.display_name,
      tenant_id: args.tenant_id,
      role_keys: args.role_keys,
      role_ids,
      actor_user_id: args.actor_user_id,
      request_id: args.request_id,
      // ROLES-1 PR-1 (§4.2) — inviting someone as tenant_owner needs an owner caller.
      owner_role_authority: { actor_user_id: args.actor_user_id },
      // Sign per-seat pricing (§3.2.4) — an invite with Sign send access needs a free seat (409 seat_limit_reached).
      ...this.seatGuardArg(args.tenant_id, holdsSignSendAccess(args.role_keys)),
    });

    // Step 3 — send the invite email (S1 mailer). BEST-EFFORT: the user +
    // token already committed, so a send failure does not roll back the
    // invite (the admin can resend). It logs LOUD rather than failing the
    // request — the StubMailerAdapter already warns when no real email is
    // sent (non-prod / misconfig).
    try {
      const tenantLabel = await this.identitySvc.getTenantLabel(args.tenant_id);
      const { acceptBaseUrl } = loadInviteLinkConfig();
      // SUBDOMAIN-1 S-7 — on the organization's own host when it has an address.
      const acceptUrl = buildAcceptUrl(onTenantHost(acceptBaseUrl, await this.identitySvc.getTenantSlug(args.tenant_id)), created.raw_token);
      const inviteEmail = renderInviteEmail({ tenantLabel, acceptUrl });
      await this.mailer.send({
        to: email,
        subject: inviteEmail.subject,
        html: inviteEmail.html,
        text: inviteEmail.text,
      });
    } catch (err) {
      this.logger.warn(
        `tenant invite — invite email send failed (invite persisted; resend available): ${(err as Error).message}`,
      );
    }

    return {
      user: created.user,
      membership_id: created.membership_id,
      invite_status: 'INVITED',
      invitation_id: created.invitation_id,
    };
  }

  // DISABLE — identity-first saga.
  //   step 1: identity flip (UserTenantMembership.is_active = false +
  //           deactivated_at). Returns prior state.
  //   step 2: Cognito AdminDisableUser (tenant pool). On failure,
  //           reEnableMembership compensation (restore is_active=true,
  //           clear deactivated_at) → surface COGNITO error.
  // Idempotent: a re-disable of an already-disabled membership skips
  // both Cognito and audit (no spurious side effects, no spurious
  // events).
  //
  // No-auto-reassign boundary preserved: this method only flips the
  // membership state. UserClientAssignment rows + ManagementEdge rows
  // are not touched.
  async disableTenantUser(args: {
    tenant_id: string;
    user_id: string;
    actor_user_id: string;
    reason: string | null;
    request_id: string;
  }): Promise<DisableResult> {
    // Look up the User row to derive the Cognito Username (email — Aramo's
    // Cognito convention, see CognitoAdminService.adminCreateUser). A hard-
    // deleted user → 404. Then check the membership; the deeper check
    // (membership exists for the (user_id, tenant_id) pair) lives inside
    // disableMembership.
    const user = await this.identitySvc.findUserById(args.user_id);
    if (user === null) {
      throw new AramoError(
        'NOT_FOUND',
        'user not found',
        404,
        {
          requestId: args.request_id,
          details: { user_id: args.user_id },
        },
      );
    }

    // ROLES-1 PR-1 (§4.2) — disabling an ACTIVE user who holds tenant_owner removes an
    // owner: only a tenant_owner caller may do it (403 owner_role_requires_owner).
    await this.assertOwnerTargetAuthority({ ...args, action: 'disable' });

    // Step 1 — identity flip. ROLES-1 PR-1 (§4.1): the DB refuses disabling the tenant's
    // last active tenant_owner (409 TENANT_LAST_OWNER).
    const result = await this.identitySvc.disableMembership({
      user_id: args.user_id,
      tenant_id: args.tenant_id,
      request_id: args.request_id,
    });

    if (result === null) {
      throw new AramoError(
        'NOT_FOUND',
        'membership not found for user in this tenant',
        404,
        {
          requestId: args.request_id,
          details: { user_id: args.user_id, tenant_id: args.tenant_id },
        },
      );
    }

    if (result.changed === false) {
      // Idempotent re-disable. Skip Cognito (already disabled) and
      // skip the audit event (no state transition to record).
      return {
        membership_id: result.membership_id,
        changed: false,
        already_disabled: true,
      };
    }

    // Step 2 — Cognito disable. Compensate on failure (the load-bearing
    // re-enable; restores the prior state when the cross-store leg
    // breaks).
    try {
      await this.cognito.adminDisableUser({ email: user.email });
    } catch (err) {
      await this.identitySvc
        .reEnableMembership({
          user_id: args.user_id,
          tenant_id: args.tenant_id,
        })
        .catch((compErr: unknown) => {
          this.logger.error(
            `tenant disable — compensation re-enable FAILED: ${(compErr as Error).message}. ` +
              `Membership is_active=false but Cognito is still enabled. Manual reconciliation required.`,
          );
        });
      throw new AramoError(
        'COGNITO_PROVISION_FAILED',
        'Cognito AdminDisableUser failed; membership re-enabled',
        502,
        {
          requestId: args.request_id,
          details: {
            user_id: args.user_id,
            email: user.email,
            pool: 'tenant',
            error_message: (err as Error).message,
            compensation: 're_enabled',
          },
        },
      );
    }

    return {
      membership_id: result.membership_id,
      changed: true,
      already_disabled: false,
    };
  }

  // ROLE-ASSIGN (S3b) — single-store; no Cognito; no cross-store saga.
  //
  // Flow (the S3 Gate-5 design, confirmed at S3b Gate-5):
  //   step 0: resolve role_keys -> role_ids (resolveRoleIdsByKeys throws
  //           VALIDATION_ERROR on unknown).
  //   step 1: THE D5 INTEGRITY GATE (load-bearing) — RoleBundleValidator
  //           asserts the UNION of the requested role-set's scopes is
  //           non-invertible (the merged validator; field-masking owns
  //           the boundary). Fires WRITE-TIME, BEFORE the reconcile —
  //           an invertible union can NEVER persist.
  //   step 2: find the membership (user_id + tenant_id from the caller's
  //           session) — 404 if missing (per-tenant isolation).
  //   step 3: snapshot before-state (role KEYS for the audit payload).
  //   step 4: reconcile via the merged replaceMembershipRoles (atomic
  //           createMany/deleteMany on UserTenantMembershipRole).
  //   step 5: compute the key-set delta (added / removed).
  //
  // The controller emits role_assigned / role_removed events from the
  // delta (per the S2 app-layer two-call seam); an empty delta (both
  // sides empty) suppresses BOTH events (the S2 no-op-no-audit
  // precedent).
  //
  // Step 1 is intentionally BEFORE step 2's membership lookup so a bad
  // role-set rejects without leaking membership existence (a tenant_admin
  // who proposes an invertible union gets the same 400 whether or not
  // the user has a membership in the tenant). The membership-not-found
  // branch is the per-tenant isolation 404 (same as disable).
  async assignTenantUserRoles(args: {
    tenant_id: string;
    user_id: string;
    role_keys: readonly string[];
    actor_user_id: string;
    request_id: string;
  }): Promise<AssignRolesResult> {
    if (args.role_keys.length === 0) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'role-assign requires at least one role_key',
        400,
        {
          requestId: args.request_id,
          details: { reason: 'empty_role_keys' },
        },
      );
    }

    // Step 0 — resolve. Unknown key surfaces as VALIDATION_ERROR
    // (existing behavior at resolveRoleIdsByKeys).
    const role_ids = await this.identitySvc.resolveRoleIdsByKeys(
      args.role_keys,
    );

    // Settings S4 — THE NARROW GATE PRECONDITION.
    //
    // Policy gate keyed to the SINGLE role-key 'auditor_with_financials':
    // the tenant's `audit.financials_enabled` KNOWN_SETTING must be true
    // BEFORE the grant persists. The check fires ONLY when the requested
    // role-set contains this one key — every other role-set flows
    // through unchanged (S3b's general behavior is preserved; the GATE
    // is NOT a global precondition).
    //
    // Order: AFTER resolve (so an unknown role-key fails fast with the
    // existing error shape), BEFORE the D5 union check + the membership
    // lookup. The precondition is policy, not integrity — both are
    // checked write-time, before any membership-row mutation. A
    // rejected GATE NEVER reaches the reconcile.
    //
    // Rejection: VALIDATION_ERROR (400) with
    // details.reason='financials_audit_not_enabled' — a SEPARATE reason
    // from the D5 boundary's 'invertible_role_union' so callers can
    // distinguish a policy-precondition failure from an integrity
    // failure. Details carry the role_key for self-correction.
    if (args.role_keys.includes(AUDITOR_WITH_FINANCIALS_ROLE_KEY)) {
      const enabled = await this.auditFinancialsGate.isFinancialsAuditEnabled(
        args.tenant_id,
      );
      if (!enabled) {
        throw new AramoError(
          'VALIDATION_ERROR',
          'audit.financials_enabled must be true to grant auditor_with_financials',
          400,
          {
            requestId: args.request_id,
            details: {
              reason: 'financials_audit_not_enabled',
              role_key: AUDITOR_WITH_FINANCIALS_ROLE_KEY,
            },
          },
        );
      }
    }

    // D-AUTHZ-PLATFORM-INVITE-1 (Gate-6, in-service ruling): the D5 union-
    // non-invertibility check that historically lived HERE (between the S4
    // gate and the membership lookup) has been moved INTO
    // IdentityService.replaceMembershipRoles. The S4 gate stays here
    // (policy precondition, not integrity); the D5 check fires inside the
    // reconcile primitive in step 4 below. Re-ordering note: this changes
    // the rejection ordering for the (invertible-union + missing-membership)
    // case — pre-fix the D5 400 surfaced; post-fix the membership lookup
    // runs first and a missing membership returns 404 before the D5 check
    // is reached. The information-disclosure tradeoff (was: same 400 for
    // missing-or-present; now: 404 if missing, 400 if present-and-
    // invertible) is acceptable per the in-service ruling — the
    // membership-existence info is already exposed by the disable surface,
    // and the single-source-of-enforcement guarantee outweighs the
    // ordering nuance.

    // Step 2 — locate the membership in THIS tenant. 404 if absent;
    // per-tenant isolation.
    const membership = await this.identitySvc.findMembership({
      user_id: args.user_id,
      tenant_id: args.tenant_id,
    });
    if (membership === null) {
      throw new AramoError(
        'NOT_FOUND',
        'membership not found for user in this tenant',
        404,
        {
          requestId: args.request_id,
          details: { user_id: args.user_id, tenant_id: args.tenant_id },
        },
      );
    }

    // Step 3 — snapshot before-state (KEYS for the audit payload).
    const before_role_keys =
      await this.identitySvc.findRoleKeysForMembership(membership.id);

    // Step 4 — reconcile. The merged primitive is atomic
    // (createMany/deleteMany inside $transaction). The D5 union-non-
    // invertibility check fires INSIDE replaceMembershipRoles
    // (D-AUTHZ-PLATFORM-INVITE-1 in-service) — an invertible union
    // throws VALIDATION_ERROR here and never reaches the $transaction.
    await this.identitySvc.replaceMembershipRoles({
      membership_id: membership.id,
      tenant_id: args.tenant_id,
      role_keys: args.role_keys,
      role_ids,
      request_id: args.request_id,
      // ROLES-1 PR-1 (§4.2) — granting or removing tenant_owner needs an owner caller.
      owner_role_authority: { actor_user_id: args.actor_user_id },
      // Sign per-seat pricing (§3.2.4) — GRANTING Sign send access needs a free seat; a change that keeps
      // (or removes) it never does (O-6: removing frees the seat at once).
      ...this.seatGuardArg(args.tenant_id, holdsSignSendAccess(args.role_keys) && !holdsSignSendAccess(before_role_keys)),
    });

    // Step 5 — compute key-set delta. We compute from keys rather than
    // ids because the audit payload carries keys, and a key-based diff
    // is the human-readable change-log primary identity used downstream.
    const beforeSet = new Set(before_role_keys);
    const afterSet = new Set(args.role_keys);
    const after_role_keys = [...afterSet].sort();
    const added_role_keys = [...afterSet]
      .filter((k) => !beforeSet.has(k))
      .sort();
    const removed_role_keys = [...beforeSet]
      .filter((k) => !afterSet.has(k))
      .sort();

    return {
      membership_id: membership.id,
      before_role_keys: [...before_role_keys].sort(),
      after_role_keys,
      added_role_keys,
      removed_role_keys,
    };
  }

  // Aramo-Sign-Mobile-Amendment-M-A8 §2.3 — REMOVE SIGN ACCESS (organization-
  // administered deprovisioning of one product; never account deletion).
  //
  //   - Per-tenant isolation: the membership is looked up in the caller's tenant
  //     only (404 otherwise), exactly as role assignment.
  //   - Removes ONLY the Sign product role keys (sign_admin, sign_sender,
  //     sign_viewer). Allowed even when no role remains: the membership stays.
  //   - Never touches tenant_owner / tenant_admin: a holder of an organization role
  //     keeps Sign authority through it (ADR-0035 R1), so the request is refused
  //     (400 sign_access_via_organization_role) instead of silently doing nothing
  //     useful; the owner and the last-owner invariant are therefore unaffected.
  //   - In ONE transaction (repository): Sign refresh tokens + native device
  //     sessions of (user, tenant) revoked, principal_version bumped, audit row
  //     identity.tenant_user.product_access_removed { product: 'sign' }.
  //   - Single-store: NO Cognito call (the shared identity, ATS and other roles,
  //     the membership, envelopes, agreements and evidence are preserved).
  //   - Idempotent: a repeat removes and revokes nothing and writes no audit row.
  async removeSignAccess(args: {
    tenant_id: string;
    user_id: string;
    actor_user_id: string;
    request_id: string;
  }): Promise<RemoveProductAccessResult> {
    const membership = await this.identitySvc.findMembership({
      user_id: args.user_id,
      tenant_id: args.tenant_id,
    });
    if (membership === null) {
      throw new AramoError(
        'NOT_FOUND',
        'membership not found for user in this tenant',
        404,
        {
          requestId: args.request_id,
          details: { user_id: args.user_id, tenant_id: args.tenant_id },
        },
      );
    }
    const current = await this.identitySvc.findRoleKeysForMembership(membership.id);
    const orgRoles = current.filter((k) => ORGANIZATION_ROLE_KEYS.includes(k));
    if (orgRoles.length > 0) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'This person has Aramo Sign through an organization role. Change the organization role instead.',
        400,
        {
          requestId: args.request_id,
          details: { reason: 'sign_access_via_organization_role', role_keys: orgRoles },
        },
      );
    }
    const result = await this.identitySvc.removeProductAccess({
      membership_id: membership.id,
      tenant_id: args.tenant_id,
      user_id: args.user_id,
      product: 'sign',
      role_keys: ESIGN_ROLE_KEYS,
      refresh_consumers: SIGN_REFRESH_TOKEN_CONSUMERS,
      native_consumer: SIGN_NATIVE_SESSION_CONSUMER,
      actor_user_id: args.actor_user_id,
      request_id: args.request_id,
    });
    return {
      membership_id: membership.id,
      product: 'sign',
      removed_role_keys: result.removed_role_keys,
      after_role_keys: result.after_role_keys,
      refresh_tokens_revoked: result.refresh_tokens_revoked,
      device_sessions_revoked: result.device_sessions_revoked,
      changed: result.changed,
    };
  }

  // ──────────────────────────────────────────────────────────────────────
  // Invite-S3 — the state-dependent lifecycle actions (§4). All keyed by
  // user_id (implicit-tenant from the controller's AuthContext) and resolve
  // the active invitation internally (no invitation_id on the roster row).
  // The action gating mirrors the §3 matrix and reuses the §0 display model
  // (deriveDisplayedStatus) so backend enforcement and FE rendering agree.
  // ──────────────────────────────────────────────────────────────────────

  // §4.1 ENABLE — route over the existing identity-only reEnableMembership.
  // INACTIVE → restores is_active=true (deactivated_at cleared); invite_status
  // is untouched so the prior lifecycle state is recovered (ACTIVE-disabled →
  // INACTIVE → ACTIVE; a revoked-then-re-enabled invite → its prior INVITED).
  // No Cognito leg (the directive's route-only scope; mirrors the existing
  // identity-only re-enable). Idempotent (re-enabling an active membership is a
  // no-op). 404 when the user has no membership in this tenant.
  async enableTenantUser(args: {
    tenant_id: string;
    user_id: string;
    // ROLES-1 PR-2 (§4.2, PR-1 gap) — the caller: re-enabling a disabled tenant_owner
    // restores an owner, so it needs an owner caller (as disable / revoke do).
    actor_user_id: string;
    request_id: string;
  }): Promise<{ membership_id: string; changed: boolean; cognito: 'enabled' | 'skipped' }> {
    // IC-3 PR-7 (PR-5 residual) — the complete re-enable: identity first
    // (reEnableMembership, the established lifecycle), then the IdP leg
    // (adminEnableUser) that the disable saga's adminDisableUser left behind.
    //
    //  step 0: the user must exist (404) — the IdP username is the email.
    //  step 1: the TENANT must permit access: SUSPENDED/CLOSED or soft-disabled
    //          (is_active=false) tenants never get a user re-enabled at the IdP
    //          (403 TENANT_SUSPENDED / TENANT_CLOSED — the same codes the mint
    //          gate uses). Product entitlement is NOT consulted: enabling a
    //          membership grants no product access (PR-6 gates every mint).
    //  step 2: identity flip via reEnableMembership (404 if no membership in
    //          this tenant; idempotent — an already-active membership is a
    //          no-op and the IdP leg is still reconciled, since Cognito
    //          AdminEnableUser is idempotent).
    //  step 3: cognito.adminEnableUser. The port contract (mirrors
    //          adminDeleteUser): an IdP account that does NOT exist (an invitee
    //          who never logged in has no Cognito user) is a no-op success —
    //          the membership re-enable IS the complete safe outcome. Any OTHER
    //          IdP failure is COMPENSATED (the membership is disabled again, so
    //          identity never reports an enabled user the IdP refuses) and
    //          surfaced as 502 COGNITO_PROVISION_FAILED — never a false
    //          end-to-end success.
    const user = await this.identitySvc.findUserById(args.user_id);
    if (user === null) {
      throw new AramoError('NOT_FOUND', 'user not found', 404, {
        requestId: args.request_id,
        details: { user_id: args.user_id },
      });
    }
    const tenantState = await this.identitySvc.getTenantAccessState(args.tenant_id);
    if (tenantState === null || tenantState.is_active === false || tenantState.status === 'CLOSED') {
      throw new AramoError('TENANT_CLOSED', 'Tenant is closed or disabled; users cannot be re-enabled', 403, {
        requestId: args.request_id,
        details: { tenant_id: args.tenant_id, reason: 'tenant_not_active' },
      });
    }
    if (tenantState.status === 'SUSPENDED') {
      throw new AramoError('TENANT_SUSPENDED', 'Tenant is suspended; users cannot be re-enabled', 403, {
        requestId: args.request_id,
        details: { tenant_id: args.tenant_id, reason: 'tenant_suspended' },
      });
    }

    const wasActive = await this.identitySvc.findMembership({
      user_id: args.user_id,
      tenant_id: args.tenant_id,
    });
    // ROLES-1 PR-2 (§4.2) — re-enabling a DISABLED membership that holds tenant_owner
    // grants owner authority back: only a tenant_owner caller may do it (403
    // owner_role_requires_owner), before any write.
    await this.assertOwnerTargetAuthority({ ...args, action: 'enable' });
    // Sign per-seat pricing (§3.2.4) — re-enabling a disabled member who holds Sign send access needs a
    // free seat (409 seat_limit_reached); re-enabling an active member is the idempotent no-op.
    const takesSeat =
      this.seatLimit !== undefined &&
      wasActive !== null &&
      wasActive.is_active !== true &&
      holdsSignSendAccess(await this.identitySvc.findRoleKeysForMembership(wasActive.id));
    const result = await this.identitySvc.reEnableMembership({
      user_id: args.user_id,
      tenant_id: args.tenant_id,
      ...this.seatGuardArg(args.tenant_id, takesSeat),
      ...(takesSeat ? { request_id: args.request_id } : {}),
    });
    if (result === null) {
      throw new AramoError(
        'NOT_FOUND',
        'membership not found for user in this tenant',
        404,
        {
          requestId: args.request_id,
          details: { user_id: args.user_id, tenant_id: args.tenant_id },
        },
      );
    }
    const changed = wasActive?.is_active !== true;

    try {
      await this.cognito.adminEnableUser({ email: user.email });
    } catch (err) {
      if (changed) {
        await this.identitySvc
          .disableMembership({ user_id: args.user_id, tenant_id: args.tenant_id })
          .catch((compErr: unknown) => {
            this.logger.error(
              `tenant enable — compensation re-disable FAILED: ${(compErr as Error).message}. ` +
                `Membership is_active=true but Cognito is still disabled. Manual reconciliation required.`,
            );
          });
      }
      throw new AramoError(
        'COGNITO_PROVISION_FAILED',
        'Cognito AdminEnableUser failed; membership left disabled',
        502,
        {
          requestId: args.request_id,
          details: {
            user_id: args.user_id,
            email: user.email,
            pool: 'tenant',
            error_message: (err as Error).message,
            compensation: changed ? 're_disabled' : 'none_required',
          },
        },
      );
    }
    return { membership_id: result.membership_id, changed, cognito: 'enabled' };
  }

  // §4.2 REVOKE — cancel a still-pending invite. Two writes, both identity-
  // only (a pending/accepted invitee has NO Cognito sub to disable, so there
  // is NO Cognito leg and NO saga): (1) stamp the active invitation's
  // revoked_at (existing primitive; idempotent — a no-op for an already-
  // accepted invite); (2) soft-disable the membership so it projects to
  // INACTIVE (is_active=false OVERRIDES the lifecycle axis per §0). The revoked
  // invite thus leaves the pending set, renders greyed, and is non-actionable
  // for invites — reversible via Enable (restores the prior lifecycle) + Resend
  // (rotates a fresh token). Permitted ONLY when the displayed status is
  // pending (INVITED/ACCEPTED/FAILED); ACTIVE/INACTIVE → 4xx (nothing to
  // revoke). 404 when no membership exists in this tenant.
  async revokeTenantInvite(args: {
    tenant_id: string;
    user_id: string;
    // ROLES-1 PR-1 (§4.2) — the caller (revoking a pending tenant_owner invite needs an
    // owner caller).
    actor_user_id: string;
    request_id: string;
  }): Promise<{ revoked: boolean; displayed_status: 'INACTIVE' }> {
    // Asserts a pending displayed state (INVITED/ACCEPTED/FAILED); ACTIVE /
    // INACTIVE → 4xx no_pending_invite.
    await this.requirePendingMembership({ ...args, action: 'revoke' });
    await this.assertOwnerTargetAuthority({ ...args, action: 'revoke' });
    const invitation = await this.identitySvc.findActiveInvitation({
      user_id: args.user_id,
      tenant_id: args.tenant_id,
    });
    let revoked = false;
    if (invitation !== null) {
      const res = await this.identitySvc.revokeInvitation({
        invitation_id: invitation.id,
      });
      revoked = res.changed;
    }
    // Identity-only soft-disable (NO Cognito leg). disableMembership is the
    // bare repo flip used as the disable-saga's first leg; calling it directly
    // (not disableTenantUser) skips the Cognito AdminDisableUser the pending
    // invitee has no user for. is_active=false → the row now projects to the
    // deterministic post-revoke displayed state: INACTIVE (§0).
    await this.identitySvc.disableMembership({
      user_id: args.user_id,
      tenant_id: args.tenant_id,
      request_id: args.request_id,
    });
    return { revoked, displayed_status: 'INACTIVE' };
  }

  // §4.3 RESEND — state-dependent (3 behaviors per §3):
  //   INVITED | FAILED → token-ROTATE (fresh token + reset TTL) + invitation
  //                      email (the accept link carries the new raw token).
  //   ACCEPTED         → confirmation email only (a first-login reminder; NO
  //                      token change — acceptance is already done).
  //   ACTIVE | INACTIVE → 4xx (no pending invite to resend).
  // The email send is BEST-EFFORT (mirrors invite): the state change (rotate)
  // already committed, so a transient send failure logs LOUD and the admin can
  // resend again rather than failing the request.
  async resendInvitation(args: {
    tenant_id: string;
    user_id: string;
    request_id: string;
  }): Promise<{ sent: 'invitation' | 'confirmation' }> {
    const membership = await this.findMembershipOr404(args);
    const displayed = deriveDisplayedStatus(
      membership.is_active,
      membership.invite_status,
    );

    if (displayed === 'INVITED' || displayed === 'FAILED') {
      const invitation = await this.resolvePendingInvitationOr404({
        ...args,
        action: 'resend',
      });
      const { raw_token } = await this.identitySvc.rotateInvitationToken({
        invitation_id: invitation.id,
      });
      await this.sendInvitationEmail({
        tenant_id: args.tenant_id,
        raw_token,
        user_id: args.user_id,
      });
      return { sent: 'invitation' };
    }

    if (displayed === 'ACCEPTED') {
      await this.sendConfirmationEmail({
        tenant_id: args.tenant_id,
        user_id: args.user_id,
      });
      return { sent: 'confirmation' };
    }

    // ACTIVE | INACTIVE — no pending invite.
    throw new AramoError(
      'VALIDATION_ERROR',
      'no pending invitation to resend',
      400,
      {
        requestId: args.request_id,
        details: { reason: 'no_pending_invite', displayed_status: displayed },
      },
    );
  }

  // §4.4 EDIT EMAIL — FAILED-only. Mutates User.email (write-once until a
  // bounce makes the invite FAILED), handling the @unique collision, then
  // re-issues a fresh token + invitation email (Resend-after-edit). Permitted
  // ONLY when the displayed status is FAILED; every other status → 4xx (the
  // email is the reconcile identity and is locked once the user is real). In
  // S3 NO status is FAILED yet (S4 writes it), so this rejects EVERY current
  // row — the guard is live now; the mutate path is ready for S4.
  async editInvitedUserEmail(args: {
    tenant_id: string;
    user_id: string;
    new_email: string;
    request_id: string;
  }): Promise<{ sent: 'invitation' }> {
    const membership = await this.findMembershipOr404(args);
    const displayed = deriveDisplayedStatus(
      membership.is_active,
      membership.invite_status,
    );
    if (displayed !== 'FAILED') {
      throw new AramoError(
        'VALIDATION_ERROR',
        'email can only be edited while an invitation has failed',
        400,
        {
          requestId: args.request_id,
          details: { reason: 'email_locked', displayed_status: displayed },
        },
      );
    }

    // ── S4-ready mutate path (unreachable in S3 — no FAILED writer yet) ──
    try {
      await this.identitySvc.updateUserEmail({
        user_id: args.user_id,
        email: args.new_email,
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        throw new AramoError(
          'VALIDATION_ERROR',
          'that email is already in use',
          400,
          {
            requestId: args.request_id,
            details: { reason: 'email_in_use' },
          },
        );
      }
      throw err;
    }

    const invitation = await this.resolvePendingInvitationOr404({
      ...args,
      action: 'edit-email',
    });
    const { raw_token } = await this.identitySvc.rotateInvitationToken({
      invitation_id: invitation.id,
    });
    await this.sendInvitationEmail({
      tenant_id: args.tenant_id,
      to: args.new_email,
      raw_token,
      user_id: args.user_id,
    });
    return { sent: 'invitation' };
  }

  // ── shared helpers ────────────────────────────────────────────────────

  // ROLES-1 PR-1 (§4.2) — disable / revoke of a target whose ACTIVE membership holds
  // tenant_owner removes an owner, so the caller must hold tenant_owner. A target that is
  // not an active owner (or has no membership: the caller's own 404 handles it) passes.
  // ROLES-1 PR-2 — enable is the mirror: re-enabling a DISABLED membership that holds
  // tenant_owner restores an owner, so it is gated the same way (an already-active
  // target is an idempotent no-op and passes).
  private async assertOwnerTargetAuthority(args: {
    tenant_id: string;
    user_id: string;
    actor_user_id: string;
    request_id: string;
    action: 'disable' | 'revoke' | 'enable';
  }): Promise<void> {
    const target = await this.identitySvc.findMembership({
      user_id: args.user_id,
      tenant_id: args.tenant_id,
    });
    if (target === null) return;
    if (args.action === 'enable' ? target.is_active : !target.is_active) return;
    const keys = await this.identitySvc.findRoleKeysForMembership(target.id);
    if (!keys.includes(TENANT_OWNER_ROLE_KEY)) return;
    await this.identitySvc.assertOwnerRoleAuthority({
      tenant_id: args.tenant_id,
      owner_role_authority: { actor_user_id: args.actor_user_id },
      request_id: args.request_id,
      action: args.action,
    });
  }

  private async findMembershipOr404(args: {
    tenant_id: string;
    user_id: string;
    request_id: string;
  }) {
    const membership = await this.identitySvc.findMembership({
      user_id: args.user_id,
      tenant_id: args.tenant_id,
    });
    if (membership === null) {
      throw new AramoError(
        'NOT_FOUND',
        'membership not found for user in this tenant',
        404,
        {
          requestId: args.request_id,
          details: { user_id: args.user_id, tenant_id: args.tenant_id },
        },
      );
    }
    return membership;
  }

  // Resolve a membership AND assert it is in a pending displayed state
  // (INVITED/ACCEPTED/FAILED) — the precondition shared by revoke.
  private async requirePendingMembership(args: {
    tenant_id: string;
    user_id: string;
    request_id: string;
    action: string;
  }) {
    const membership = await this.findMembershipOr404(args);
    const displayed = deriveDisplayedStatus(
      membership.is_active,
      membership.invite_status,
    );
    if (
      displayed !== 'INVITED' &&
      displayed !== 'ACCEPTED' &&
      displayed !== 'FAILED'
    ) {
      throw new AramoError(
        'VALIDATION_ERROR',
        `no pending invitation to ${args.action}`,
        400,
        {
          requestId: args.request_id,
          details: { reason: 'no_pending_invite', displayed_status: displayed },
        },
      );
    }
    return membership;
  }

  private async resolvePendingInvitationOr404(args: {
    tenant_id: string;
    user_id: string;
    request_id: string;
    action: string;
  }) {
    const invitation = await this.identitySvc.findActiveInvitation({
      user_id: args.user_id,
      tenant_id: args.tenant_id,
    });
    if (invitation === null) {
      throw new AramoError(
        'VALIDATION_ERROR',
        `no pending invitation to ${args.action}`,
        400,
        {
          requestId: args.request_id,
          details: { reason: 'no_pending_invite' },
        },
      );
    }
    return invitation;
  }

  // Invitation (accept-link) email — best-effort (mirrors invite). Resolves the
  // recipient from the User row so the caller need not thread the email.
  private async sendInvitationEmail(args: {
    tenant_id: string;
    user_id: string;
    raw_token: string;
    to?: string;
  }): Promise<void> {
    try {
      const recipient =
        args.to ?? (await this.identitySvc.findUserById(args.user_id))?.email;
      if (recipient === undefined || recipient.length === 0) return;
      const tenantLabel = await this.identitySvc.getTenantLabel(args.tenant_id);
      const { acceptBaseUrl } = loadInviteLinkConfig();
      const acceptUrl = buildAcceptUrl(onTenantHost(acceptBaseUrl, await this.identitySvc.getTenantSlug(args.tenant_id)), args.raw_token);
      const email = renderInviteEmail({ tenantLabel, acceptUrl });
      await this.mailer.send({
        to: recipient,
        subject: email.subject,
        html: email.html,
        text: email.text,
      });
    } catch (err) {
      this.logger.warn(
        `invite resend — invitation email send failed (token rotated; resend available): ${(err as Error).message}`,
      );
    }
  }

  // Confirmation (sign-in reminder) email — best-effort. No token.
  private async sendConfirmationEmail(args: {
    tenant_id: string;
    user_id: string;
  }): Promise<void> {
    try {
      const recipient = (await this.identitySvc.findUserById(args.user_id))
        ?.email;
      if (recipient === undefined || recipient.length === 0) return;
      const tenantLabel = await this.identitySvc.getTenantLabel(args.tenant_id);
      const { signInUrl } = loadInviteLinkConfig();
      const email = renderAcceptanceEmail({ tenantLabel, signInUrl: onTenantHost(signInUrl, await this.identitySvc.getTenantSlug(args.tenant_id)) });
      await this.mailer.send({
        to: recipient,
        subject: email.subject,
        html: email.html,
        text: email.text,
      });
    } catch (err) {
      this.logger.warn(
        `invite resend — confirmation email send failed: ${(err as Error).message}`,
      );
    }
  }
}
