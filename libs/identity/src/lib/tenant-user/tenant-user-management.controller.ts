import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';

import { IdentityAuditService } from '../audit/identity-audit.service.js';
import { IdentityService } from '../identity.service.js';
import type {
  DirectoryUserView,
  TenantUserView,
} from '../identity.repository.js';

import {
  TenantUserLifecycleService,
  type RemoveProductAccessResult,
} from './tenant-user-lifecycle.service.js';

// Settings S3a — TenantUserManagementController.
//
// Tenant-tier user lifecycle endpoints: invite + disable. The seeded
// `tenant:admin:user-manage` scope's first consumers. Audited via the
// S2 app-layer two-call seam (the controller injects both the lifecycle
// service AND IdentityAuditService; on the relevant success it calls
// the lifecycle method and then the audit emitter — keeping audit at
// the app boundary rather than buried in a service).
//
// Lives in libs/identity (parallel to D4aController) per the Settings
// charter §4.2 "user-management home = libs/identity". The Cognito
// cross-store calls reach AWS via TenantCognitoPort — a TS interface
// declared in libs/identity, with the AWS-SDK adapter wired by apps/ats-service
// (apps/ats-service owns the @aws-sdk/* dependency; libs/identity does not).
// At CI / unit-test the port is mocked (the AUTHZ-2 posture); the live
// adapter is a readiness carry.
//
// Guard chain (the A2 pattern, verbatim — matches D4aController +
// TenantSettingsController):
//   @UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
//   @RequireCapability('core')                       — class-level (tenant axis)
//   @RequireScopes('tenant:admin:user-manage')       — route-level (scope axis)
//
// IMPLICIT-TENANT PATTERN: every route derives tenant_id from
// `authContext.tenant_id`. There is NO URL `{tenantId}` parameter or
// body field that the caller could override — per-tenant isolation is
// baked into the controller, NOT trusted to the body. A tenant_admin
// in tenant A cannot disable or invite into tenant B.
//
// D5 INTEGRITY BOUNDARY (load-bearing) at INVITE: a multi-role invite
// runs through the shared RoleBundleValidator BEFORE the Cognito leg.
// An invertible role-union returns 400 VALIDATION_ERROR with
// details.reason='invertible_role_union' and never produces a Cognito
// side effect.
@Controller('v1/tenant/users')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class TenantUserManagementController {
  constructor(
    private readonly lifecycle: TenantUserLifecycleService,
    private readonly audit: IdentityAuditService,
    private readonly identity: IdentityService,
  ) {}

  // Settings S5-BE1 — GET /v1/tenant/users.
  //
  // Tenant-users list (the S5b admin user-management view's roster). Each
  // row carries identity (email + display_name) + MEMBERSHIP-level state
  // (is_active + deactivated_at — the S3a soft-disable columns; NOT
  // User.is_active which is the global flag) + site_id (PR-A1a Ruling 4,
  // nullable) + role_keys (sorted asc; only active roles). Both active
  // AND disabled users surface so the admin view can render the full
  // roster (the (c) proof — a disabled user appears with is_active=false).
  //
  // SCOPING (the locked Gate-5 §2): the user-roster is TENANT-WIDE within
  // the tenant:admin:user-manage scope — NOT D4b work-visibility-scoped.
  // The user-roster is an ADMIN function (who's in the tenant); the D4b
  // resolver scopes record-level WORK visibility (which clients/reqs you
  // see — that's S5-BE2's surface, not this one). A user-manager needs
  // the whole roster to do the admin job, and the mutate side of THIS
  // controller is already tenant-wide — a narrowed read would be
  // incoherent (a user-manager who can disable a user must also see that
  // user in the list).
  //
  // PER-TENANT ISOLATION (load-bearing): the repo scopes the WHERE clause
  // on tenant_id; tenant_id derives from authContext (NEVER from a query
  // param or body). A tenant_admin in tenant A reads ONLY tenant A's
  // roster.
  //
  // PAGINATION: none for S5-BE1 (matches the requisition list precedent).
  // Tenant user-count is bounded; add pagination only if a real volume
  // concern emerges.
  @Get()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:user-manage')
  async list(
    @AuthContext() authContext: AuthContextType,
  ): Promise<{ items: TenantUserView[] }> {
    const items = await this.identity.listTenantUsers(authContext.tenant_id);
    return { items };
  }

  // §5 Auth-Hardening D4 — the recruiter-scoped ASSIGNABLE roster lives at
  // apps/ats-service (AssignableUsersController, GET /v1/tenant/assignable-users). It
  // is a CROSS-SCHEMA composition (identity active+role ∩ company client-
  // mapping) and so cannot live on this libs/identity controller, which must
  // not import the company schema (Architecture §7.3 / Nx boundary). The
  // identity half is exposed via IdentityService.listAssignableTenantUsers
  // (broad) + listAssignableTenantUsersByIdsAndRoles (client-filtered).

  // §5 Auth-Hardening D4b — GET /v1/tenant/users/directory (the name-resolver).
  //
  // The "whose-name-is-this" half of the two-jobs split: resolve user_id →
  // display_name for ANY tenant user, INCLUDING inactive/departed ones, so the
  // 7 list/detail views (+ the 5 assignment views) render authorship/ownership/
  // assignee names from history — a user who created a record last quarter and
  // has since left STILL renders their name (historical integrity). The
  // active-only assignable picker cannot serve this by design.
  //
  // PURE-IDENTITY (identity.User only; NO company schema) → unlike the
  // assignable picker, this lives cleanly here, no apps/ats-service compose.
  //
  // DATA: { items: DirectoryUserView[] } — {user_id, display_name} ONLY. A name
  // lookup, NOT a roster, NOT the admin view (no email/status/roles/audit). The
  // projection stays minimal even for inactive users: "this id is Jane Smith",
  // never "Jane Smith, deactivated 2026-03" (deactivation detail is admin data).
  //
  // BATCH: ?user_ids=a,b,c resolves just those ids in one call (the list-view
  // pattern — N rows, one request); absent → the whole tenant directory.
  //
  // SCOPE: tenant:user:read:directory — seeded to the 10 list-view viewers (the
  // 9 work-assigning roles + finance, who reads the requisition/talent lists).
  // Low-sensitivity reference data; distinct from the assignable picker scope.
  //
  // SCOPING: tenant_id from authContext (never a param) — cross-tenant
  // impossible. ROUTE ORDER: declared BEFORE @Get(':user_id') so the literal
  // "directory" segment is not captured as a :user_id param.
  @Get('directory')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:user:read:directory')
  async directory(
    @AuthContext() authContext: AuthContextType,
    @Query('user_ids') userIds?: string,
  ): Promise<{ items: DirectoryUserView[] }> {
    const parsed =
      userIds === undefined
        ? undefined
        : userIds
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
    const items = await this.identity.listTenantUserDirectory({
      tenant_id: authContext.tenant_id,
      ...(parsed !== undefined ? { user_ids: parsed } : {}),
    });
    return { items };
  }

  // Settings S5-BE1 — GET /v1/tenant/users/:user_id.
  //
  // Tenant-user detail (same row shape as the list, single object). 404
  // when no membership exists for (user_id, tenant_id) — this is the
  // per-tenant isolation 404 (the (f) proof): a `:user_id` belonging to a
  // user in tenant B → 404 NOT 403 (don't leak existence cross-tenant).
  // Reuses the existing NOT_FOUND code (ERROR_CODES +0).
  @Get(':user_id')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:user-manage')
  async detail(
    @AuthContext() authContext: AuthContextType,
    @Param('user_id') userId: string,
    @RequestId() requestId: string,
  ): Promise<TenantUserView> {
    const row = await this.identity.getTenantUser({
      user_id: userId,
      tenant_id: authContext.tenant_id,
    });
    if (row === null) {
      throw new AramoError(
        'NOT_FOUND',
        'membership not found for user in this tenant',
        404,
        {
          requestId,
          details: { user_id: userId, tenant_id: authContext.tenant_id },
        },
      );
    }
    return row;
  }

  // POST /v1/tenant/users/invitations — invite a new tenant user (Pattern-2).
  //
  // Request: { email, display_name?, role_keys: string[] (>=1) }
  // Response (201): { user_id, membership_id, invite_status, invitation_id }
  //
  // Invite-S2: the no-sub flow. No Cognito user is minted at invite time —
  // the response no longer carries cognito_sub. The membership is created in
  // invite_status INVITED, an invite token is issued (invitation_id), and the
  // invite email (S1 mailer) carries the accept link. The federated sub links
  // at first login (reconcile spine), which flips the membership to ACTIVE.
  //
  // Errors:
  //   400 VALIDATION_ERROR (empty role_keys; unknown role_key; invertible
  //                         role-union)
  //
  // The audit events for invite are emitted INSIDE createInvitedUserNoSub
  // (identity.user.created + identity.membership.created +
  // identity.invitation.created). NO identity.external_identity.linked (no
  // sub) and no additional audit emission at this controller for invite.
  @Post('invitations')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('tenant:admin:user-manage')
  async invite(
    @AuthContext() authContext: AuthContextType,
    @Body() body: unknown,
    @RequestId() requestId: string,
  ): Promise<{
    user_id: string;
    membership_id: string;
    invite_status: string;
    invitation_id: string;
  }> {
    const parsed = parseInviteBody(body, requestId);
    const result = await this.lifecycle.inviteTenantUser({
      tenant_id: authContext.tenant_id,
      email: parsed.email,
      display_name: parsed.display_name,
      role_keys: parsed.role_keys,
      actor_user_id: authContext.sub,
      request_id: requestId,
    });
    return {
      user_id: result.user.id,
      membership_id: result.membership_id,
      invite_status: result.invite_status,
      invitation_id: result.invitation_id,
    };
  }

  // POST /v1/tenant/users/:user_id/disable — soft-disable a tenant user.
  //
  // Request (optional): { reason?: string }
  // Response (200): { membership_id, changed, already_disabled }
  //
  // Errors:
  //   404 NOT_FOUND (user does not exist; or has no membership in
  //                  authContext.tenant_id — per-tenant isolation)
  //   502 COGNITO_PROVISION_FAILED (AdminDisableUser failed; the
  //                                 identity flip is rolled back via
  //                                 reEnableMembership compensation)
  //
  // Emits identity.tenant_user.disabled (tenant-scoped) ONLY when the
  // saga performed a true→false transition AND the Cognito leg
  // succeeded. An idempotent re-disable (already inactive) suppresses
  // emission per the S2 no-op-no-audit precedent.
  @Post(':user_id/disable')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:user-manage')
  async disable(
    @AuthContext() authContext: AuthContextType,
    @Param('user_id') userId: string,
    @Body() body: unknown,
    @RequestId() requestId: string,
  ): Promise<{
    membership_id: string;
    changed: boolean;
    already_disabled: boolean;
  }> {
    const reason = parseOptionalReason(body, requestId);
    // ORG-UX-1 (Directive v1.0 LOCKED §4.4, G15) — an administrator cannot disable their
    // own access (the server-side guard behind the Org UI's "skip yourself"). Reported
    // like this module's other lifecycle refusals (400 VALIDATION_ERROR + reason).
    if (userId === authContext.sub) {
      throw new AramoError('VALIDATION_ERROR', 'You cannot disable your own access', 400, {
        requestId,
        details: { reason: 'self_disable_forbidden' },
      });
    }
    const result = await this.lifecycle.disableTenantUser({
      tenant_id: authContext.tenant_id,
      user_id: userId,
      actor_user_id: authContext.sub,
      reason,
      request_id: requestId,
    });

    if (result.changed === true) {
      // App-layer two-call audit seam (the S2 PRECEDENT). Best-effort —
      // the IdentityAuditService wrapper swallows failures + warns; a
      // failed audit MUST NOT roll back the disable (the disable
      // already committed in identity + Cognito, both confirmed). The
      // S2 no-op-no-audit precedent: if changed=false (idempotent
      // re-disable) we do NOT emit.
      await this.audit.writeEvent({
        event_type: 'identity.tenant_user.disabled',
        actor_type: 'user',
        actor_id: authContext.sub,
        tenant_id: authContext.tenant_id,
        subject_id: userId,
        payload: {
          membership_id: result.membership_id,
          reason,
        },
      });
    }

    return result;
  }

  // PATCH /v1/tenant/users/:user_id/roles — role-assign (Settings S3b).
  //
  // Request: { role_keys: string[] (>=1) } — the DESIRED role-set
  //   (the reconciliation computes adds/removes against the current set).
  // Response (200): {
  //   membership_id,
  //   before_role_keys, after_role_keys,
  //   added_role_keys, removed_role_keys
  // }
  //
  // Errors:
  //   400 VALIDATION_ERROR (empty role_keys; unknown role_key; INVERTIBLE
  //                         role-union — the load-bearing D5 rejection)
  //   404 NOT_FOUND        (no membership for user_id in this tenant —
  //                         per-tenant isolation)
  //
  // THE D5 INTEGRITY GATE (load-bearing) — the merged RoleBundleValidator
  // asserts the UNION of the requested role-set's scopes is non-invertible
  // BEFORE the reconcile commits. An invertible union NEVER persists. See
  // TenantUserLifecycleService.assignTenantUserRoles step 1.
  //
  // AUDIT (two-call seam — S2 precedent):
  //   - added_role_keys.length > 0 → emit identity.tenant_user.role_assigned
  //   - removed_role_keys.length > 0 → emit identity.tenant_user.role_removed
  //   - both empty (no-op PATCH; role-set unchanged) → NEITHER event emitted
  //     (the S2 no-op-no-audit precedent extended to two-event reconciles).
  // Each event's payload carries the full before/after sets so the audit
  // row reads as a coherent change-log entry on its own.
  @Patch(':user_id/roles')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:user-manage')
  async assignRoles(
    @AuthContext() authContext: AuthContextType,
    @Param('user_id') userId: string,
    @Body() body: unknown,
    @RequestId() requestId: string,
  ): Promise<{
    membership_id: string;
    before_role_keys: string[];
    after_role_keys: string[];
    added_role_keys: string[];
    removed_role_keys: string[];
  }> {
    const role_keys = parseAssignRolesBody(body, requestId);
    const result = await this.lifecycle.assignTenantUserRoles({
      tenant_id: authContext.tenant_id,
      user_id: userId,
      role_keys,
      actor_user_id: authContext.sub,
      request_id: requestId,
    });

    // App-layer two-call audit seam — per-delta gating. The S2 precedent
    // says no-op writes emit no audit; here that generalizes to per-event
    // (an assignment with only adds emits ONLY role_assigned; with only
    // removes, ONLY role_removed; with both deltas, BOTH events; with
    // neither, NEITHER).
    if (result.added_role_keys.length > 0) {
      await this.audit.writeEvent({
        event_type: 'identity.tenant_user.role_assigned',
        actor_type: 'user',
        actor_id: authContext.sub,
        tenant_id: authContext.tenant_id,
        subject_id: userId,
        payload: {
          membership_id: result.membership_id,
          added_role_keys: result.added_role_keys,
          before_role_keys: result.before_role_keys,
          after_role_keys: result.after_role_keys,
        },
      });
    }
    if (result.removed_role_keys.length > 0) {
      await this.audit.writeEvent({
        event_type: 'identity.tenant_user.role_removed',
        actor_type: 'user',
        actor_id: authContext.sub,
        tenant_id: authContext.tenant_id,
        subject_id: userId,
        payload: {
          membership_id: result.membership_id,
          removed_role_keys: result.removed_role_keys,
          before_role_keys: result.before_role_keys,
          after_role_keys: result.after_role_keys,
        },
      });
    }

    return result;
  }

  // Aramo-Sign-Mobile-Amendment-M-A8 §2.3 — DELETE /v1/tenant/users/:user_id/products/sign.
  //
  // An organization administrator removes a member's Aramo Sign access: only the Sign
  // role keys are removed (allowed when no role remains; the membership stays), and in
  // the same transaction the member's Sign refresh tokens and native device sessions in
  // this tenant are revoked, principal_version is bumped and the audit row
  // identity.tenant_user.product_access_removed { product: 'sign' } is written (inside
  // the repository transaction — not the two-call seam). No Cognito call.
  //
  // Response (200): { membership_id, product, removed_role_keys, after_role_keys,
  //   refresh_tokens_revoked, device_sessions_revoked, changed } — counts only.
  // Errors:
  //   400 VALIDATION_ERROR (details.reason sign_access_via_organization_role — the
  //       member holds tenant_owner / tenant_admin, which carry Sign authority and are
  //       never touched here)
  //   403 INSUFFICIENT_PERMISSIONS (no tenant:admin:user-manage)
  //   404 NOT_FOUND (no membership for user_id in the caller's tenant — isolation)
  @Delete(':user_id/products/sign')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:user-manage')
  async removeSignAccess(
    @AuthContext() authContext: AuthContextType,
    @Param('user_id') userId: string,
    @RequestId() requestId: string,
  ): Promise<RemoveProductAccessResult> {
    return this.lifecycle.removeSignAccess({
      tenant_id: authContext.tenant_id,
      user_id: userId,
      actor_user_id: authContext.sub,
      request_id: requestId,
    });
  }

  // Invite-S3 (§4.1) — POST /v1/tenant/users/:user_id/enable.
  //
  // Re-enable a soft-disabled (INACTIVE) membership → restores is_active=true,
  // invite_status untouched (the prior lifecycle state is recovered). Route
  // over the existing identity-only reEnableMembership; idempotent. 404 when
  // the user has no membership in this tenant (per-tenant isolation).
  @Post(':user_id/enable')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:user-manage')
  async enable(
    @AuthContext() authContext: AuthContextType,
    @Param('user_id') userId: string,
    @RequestId() requestId: string,
  ): Promise<{ membership_id: string }> {
    const result = await this.lifecycle.enableTenantUser({
      tenant_id: authContext.tenant_id,
      user_id: userId,
      // ROLES-1 PR-2 (§4.2) — re-enabling a disabled tenant_owner needs an owner caller.
      actor_user_id: authContext.sub,
      request_id: requestId,
    });
    if (result.changed === true) {
      // IC-3 PR-7 — best-effort audit of the confirmed end-to-end re-enable
      // (identity + IdP); mirrors the disable seam (no emit on an idempotent
      // no-op; an audit failure never rolls back the enable).
      await this.audit.writeEvent({
        event_type: 'identity.tenant_user.enabled',
        actor_type: 'user',
        actor_id: authContext.sub,
        tenant_id: authContext.tenant_id,
        subject_id: userId,
        payload: { membership_id: result.membership_id, cognito: result.cognito },
      });
    }
    return { membership_id: result.membership_id };
  }

  // Invite-S3 (§4.2) — POST /v1/tenant/users/:user_id/revoke.
  //
  // Cancel a still-pending invite (INVITED/ACCEPTED/FAILED): stamps the active
  // invitation revoked + identity-only soft-disables the membership so it
  // projects to INACTIVE (non-actionable for invites, reversible via Enable +
  // Resend). 4xx when there is nothing pending to revoke (ACTIVE/INACTIVE);
  // 404 when no membership in this tenant.
  @Post(':user_id/revoke')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:user-manage')
  async revoke(
    @AuthContext() authContext: AuthContextType,
    @Param('user_id') userId: string,
    @RequestId() requestId: string,
  ): Promise<{ revoked: boolean; displayed_status: string }> {
    const result = await this.lifecycle.revokeTenantInvite({
      tenant_id: authContext.tenant_id,
      user_id: userId,
      // ROLES-1 PR-1 (§4.2) — revoking a pending tenant_owner needs an owner caller.
      actor_user_id: authContext.sub,
      request_id: requestId,
    });
    // ORG-UX-1 §8.3 (G9) — audited (best-effort seam, the disable precedent).
    await this.audit.writeEvent({
      event_type: 'identity.tenant_user.invitation_revoked',
      actor_type: 'user',
      actor_id: authContext.sub,
      tenant_id: authContext.tenant_id,
      subject_id: userId,
      payload: { invitation_revoked: result.revoked },
    });
    return result;
  }

  // Invite-S3 (§4.3) — POST /v1/tenant/users/:user_id/resend.
  //
  // State-dependent (§3): INVITED/FAILED → token-rotate + invitation email;
  // ACCEPTED → confirmation email (no token change); ACTIVE/INACTIVE → 4xx.
  // 404 when no membership in this tenant.
  @Post(':user_id/resend')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:user-manage')
  async resend(
    @AuthContext() authContext: AuthContextType,
    @Param('user_id') userId: string,
    @RequestId() requestId: string,
  ): Promise<{ sent: 'invitation' | 'confirmation' }> {
    const result = await this.lifecycle.resendInvitation({
      tenant_id: authContext.tenant_id,
      user_id: userId,
      request_id: requestId,
    });
    // ORG-UX-1 §8.3 (G9) — audited (best-effort seam, the disable precedent).
    await this.audit.writeEvent({
      event_type: 'identity.tenant_user.invitation_resent',
      actor_type: 'user',
      actor_id: authContext.sub,
      tenant_id: authContext.tenant_id,
      subject_id: userId,
      payload: { sent: result.sent },
    });
    return result;
  }

  // Invite-S3 (§4.4) — PATCH /v1/tenant/users/:user_id/email.
  //
  // FAILED-only: change a failed invite's email (handling the @unique
  // collision) then re-issue a fresh token + invitation email. Every non-FAILED
  // status → 4xx (the email is locked once the user is real). In S3 NO status
  // is FAILED yet, so this rejects every current row; the path is built + ready
  // for S4's bounce writer.
  //
  // Request: { email: string }
  @Patch(':user_id/email')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:user-manage')
  async editEmail(
    @AuthContext() authContext: AuthContextType,
    @Param('user_id') userId: string,
    @Body() body: unknown,
    @RequestId() requestId: string,
  ): Promise<{ sent: 'invitation' }> {
    const email = parseEmailBody(body, requestId);
    const result = await this.lifecycle.editInvitedUserEmail({
      tenant_id: authContext.tenant_id,
      user_id: userId,
      new_email: email,
      request_id: requestId,
    });
    // ORG-UX-1 §8.3 (G9) — audited; the new address is not echoed into the payload.
    await this.audit.writeEvent({
      event_type: 'identity.tenant_user.email_changed',
      actor_type: 'user',
      actor_id: authContext.sub,
      tenant_id: authContext.tenant_id,
      subject_id: userId,
      payload: {},
    });
    return result;
  }
}

// --- helpers --------------------------------------------------------------

interface ParsedInviteBody {
  email: string;
  display_name: string | null;
  role_keys: readonly string[];
}

function parseInviteBody(body: unknown, requestId: string): ParsedInviteBody {
  if (typeof body !== 'object' || body === null) {
    throw new AramoError('VALIDATION_ERROR', 'request body required', 400, {
      requestId,
      details: { reason: 'missing_body' },
    });
  }
  const obj = body as Record<string, unknown>;
  const email = obj['email'];
  if (typeof email !== 'string' || email.length === 0) {
    throw new AramoError('VALIDATION_ERROR', 'email is required', 400, {
      requestId,
      details: { reason: 'invalid_email' },
    });
  }
  const display_name_raw = obj['display_name'];
  const display_name =
    display_name_raw === undefined || display_name_raw === null
      ? null
      : typeof display_name_raw === 'string'
        ? display_name_raw
        : null;
  const role_keys_raw = obj['role_keys'];
  if (!Array.isArray(role_keys_raw) || role_keys_raw.length === 0) {
    throw new AramoError(
      'VALIDATION_ERROR',
      'role_keys must be a non-empty array of strings',
      400,
      { requestId, details: { reason: 'empty_role_keys' } },
    );
  }
  const role_keys: string[] = [];
  for (const rk of role_keys_raw) {
    if (typeof rk !== 'string' || rk.length === 0) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'role_keys must be non-empty strings',
        400,
        { requestId, details: { reason: 'invalid_role_key_item' } },
      );
    }
    role_keys.push(rk);
  }
  return { email, display_name, role_keys };
}

// Settings S3b — parse PATCH role-assign body. Shape mirrors invite's
// role_keys validation (the §3 union check fires later — this just
// enforces the array shape). Empty array rejected at the controller as a
// belt-and-suspenders check; the lifecycle service also rejects empty.
function parseAssignRolesBody(
  body: unknown,
  requestId: string,
): string[] {
  if (typeof body !== 'object' || body === null) {
    throw new AramoError('VALIDATION_ERROR', 'request body required', 400, {
      requestId,
      details: { reason: 'missing_body' },
    });
  }
  const obj = body as Record<string, unknown>;
  const role_keys_raw = obj['role_keys'];
  if (!Array.isArray(role_keys_raw) || role_keys_raw.length === 0) {
    throw new AramoError(
      'VALIDATION_ERROR',
      'role_keys must be a non-empty array of strings',
      400,
      { requestId, details: { reason: 'empty_role_keys' } },
    );
  }
  const role_keys: string[] = [];
  for (const rk of role_keys_raw) {
    if (typeof rk !== 'string' || rk.length === 0) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'role_keys must be non-empty strings',
        400,
        { requestId, details: { reason: 'invalid_role_key_item' } },
      );
    }
    role_keys.push(rk);
  }
  return role_keys;
}

// Invite-S3 (§4.4) — parse the edit-email body. A non-empty string `email`.
// The deeper validation (FAILED-only gate, @unique collision) lives in the
// lifecycle service; this enforces the wire shape.
function parseEmailBody(body: unknown, requestId: string): string {
  if (typeof body !== 'object' || body === null) {
    throw new AramoError('VALIDATION_ERROR', 'request body required', 400, {
      requestId,
      details: { reason: 'missing_body' },
    });
  }
  const email = (body as Record<string, unknown>)['email'];
  if (typeof email !== 'string' || email.trim().length === 0) {
    throw new AramoError('VALIDATION_ERROR', 'email is required', 400, {
      requestId,
      details: { reason: 'invalid_email' },
    });
  }
  return email.trim();
}

function parseOptionalReason(body: unknown, requestId: string): string | null {
  if (body === undefined || body === null) return null;
  if (typeof body !== 'object') {
    throw new AramoError('VALIDATION_ERROR', 'request body must be an object', 400, {
      requestId,
      details: { reason: 'invalid_body' },
    });
  }
  const obj = body as Record<string, unknown>;
  if (!('reason' in obj) || obj['reason'] === undefined || obj['reason'] === null) {
    return null;
  }
  if (typeof obj['reason'] !== 'string') {
    throw new AramoError('VALIDATION_ERROR', 'reason must be a string', 400, {
      requestId,
      details: { reason: 'invalid_reason' },
    });
  }
  return obj['reason'];
}
