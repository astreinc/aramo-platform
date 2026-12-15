import { Injectable } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { v7 as uuidv7 } from 'uuid';

import { PrismaService } from '../prisma/prisma.service.js';

// Closed sets per directive §6. Unknown value at write time → halt-and-surface
// (AramoError INTERNAL_ERROR). Used by both seed and integration tests.
export const ACTOR_TYPES = ['system', 'service_account', 'user', 'provider'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

export const EVENT_TYPES = [
  'identity.user.created',
  'identity.tenant.created',
  'identity.membership.created',
  'identity.role.created',
  'identity.scope.created',
  'identity.service_account.created',
  'identity.external_identity.linked',
  // PR-8.0a-Reground §6 amendment: 4 session-lifecycle event_types added.
  // All tenant-scoped; emitted by auth-service /callback, /refresh, /logout.
  'identity.session.issued',
  'identity.session.refreshed',
  'identity.session.revoked',
  'identity.session.reuse_detected',
  // AUTHZ-2 — invitation lifecycle. Both tenant-scoped (carry the
  // invited-into tenant_id). `created` is emitted when provisionTenant
  // /invite mirrors the new (User + ExternalIdentity + Membership +
  // MembershipRole) after AdminCreateUser returns the Cognito sub.
  // `accepted` is emitted by apps/auth-service on the invitee's first
  // successful /callback (the existing resolve seam now finds them).
  'identity.invitation.created',
  'identity.invitation.accepted',
  // IC-1 PR-1 (D-AUTHZ-PLATFORM-INVITE-1 Amendment A1 §4) — an invitation
  // (either tier) was REFUSED because the normalized email already belongs
  // to an identity.User owned by a different tenant. Tenant-scoped on the
  // ATTEMPTED TARGET tenant; subject_id is the attempted tenant_id (NOT the
  // foreign user — the tenant audit read surfaces subject_id raw); payload
  // carries ONLY { reason, tier, attempted_tenant_id, request_id } (the
  // caller is actor_id). NO email, NO foreign user id, NO foreign tenant ids
  // anywhere in the row (Gate-5 G5-08). The public HTTP 409 EMAIL_UNAVAILABLE
  // carries `details: {}`; the cross-tenant correlation lives only in the
  // structured server log keyed by request_id.
  'identity.invitation.rejected_cross_tenant',
  // AUTHZ-D4a — 9 team-model substrate event_types (all tenant-scoped;
  // emitted by the assign-to-client / set-management-edge / manage-pod
  // mechanisms). D4a is WRITE-SIDE only — these events record substrate
  // writes; D4b's predicate (read-side) emits no events.
  'identity.management_edge.set',
  'identity.management_edge.cleared',
  'identity.team.created',
  'identity.team.membership.added',
  'identity.team.membership.removed',
  'identity.team.client_ownership.added',
  'identity.team.client_ownership.removed',
  'identity.user_client_assignment.created',
  'identity.user_client_assignment.removed',
  // Settings S2 — tenant-config write event. Emitted by the app-layer
  // two-call seam in apps/ats-service's TenantSettingsController (the controller
  // is the seam; libs/settings stays a LEAF — NO @aramo/identity import
  // there). Tenant-scoped (the writing tenant). subject_id is the
  // tenant_id (the @db.Uuid column cannot carry the string setting key;
  // the key lives in the payload). Payload shape:
  //   { key: KnownSettingKey, value: SettingValueOf<K>,
  //     previous_value: SettingValueOf<K> | null }
  // First-set (no prior row) sends `previous_value: null`. The event is
  // BEST-EFFORT — an audit failure logs at warn level but never blocks
  // the setting write (the program-wide identity-audit posture).
  'identity.tenant_setting.updated',
  // Settings S3a — tenant-user lifecycle (DISABLE leg). Emitted by
  // TenantUserManagementController.disable after the identity-first
  // soft-disable (UserTenantMembership.is_active=false + deactivated_at)
  // commits AND the Cognito AdminDisableUser leg succeeds (per the
  // saga; a Cognito failure rolls back the membership flip and the
  // event is NOT emitted). Tenant-scoped (the membership's tenant).
  // subject_id is the disabled user_id; payload carries membership_id
  // + reason (optional). The INVITE leg reuses the existing
  // identity.user.created + identity.external_identity.linked +
  // identity.membership.created + identity.invitation.created events
  // emitted by createUserFromInvitation (no new event_type for invite).
  'identity.tenant_user.disabled',
  // IC-3 PR-7 — tenant-user lifecycle (ENABLE leg): identity re-enable +
  // Cognito AdminEnableUser confirmed. Emitted by the controller on a true
  // INACTIVE→ACTIVE flip only (idempotent re-enable does not emit).
  'identity.tenant_user.enabled',
  // ORG-UX-1 (Directive v1.0 LOCKED §8.3, G9) — Users & invitations actions that wrote no
  // audit before: resend (state-dependent invitation / confirmation email), revoke of a
  // pending invite, and a FAILED invite's email change. subject_id = the user.
  'identity.tenant_user.invitation_resent',
  'identity.tenant_user.invitation_revoked',
  'identity.tenant_user.email_changed',
  // Aramo-Sign-Mobile-Amendment-M-A8 §2.3 — an organization administrator removed one
  // product's access (DELETE /v1/tenant/users/:user_id/products/sign): the product's
  // role keys removed and its sessions revoked, in the same transaction as the audit row.
  // subject_id = the user; payload { product, membership_id, removed/before/after
  // role keys, refresh_tokens_revoked, device_sessions_revoked } (counts only).
  'identity.tenant_user.product_access_removed',
  // Settings S3b — tenant-user role-assign. Emitted by
  // TenantUserManagementController.assignRoles (PATCH /v1/tenant/users/
  // :user_id/roles) AFTER the merged replaceMembershipRoles reconcile
  // commits. TWO events because reconcile can produce both adds AND
  // removes in a single PATCH (the role-set diff); the controller
  // emits each only when its delta is non-empty (the S2 no-op-no-audit
  // precedent — an unchanged role-set emits NEITHER event). Both
  // tenant-scoped (the membership's tenant). subject_id is the
  // affected user_id; payload carries
  //   { membership_id,
  //     added_role_keys / removed_role_keys,  -- per event
  //     before_role_keys, after_role_keys }
  // The D5 union-non-invertibility check (the merged
  // RoleBundleValidator) fires BEFORE the reconcile commits, so an
  // invertible union never reaches the audit path.
  'identity.tenant_user.role_assigned',
  'identity.tenant_user.role_removed',
  // Settings Rebuild D3 — tenant-profile update. Emitted by the
  // TenantProfileController after a PATCH actually changes ≥1 field (no-op-no-
  // audit). Tenant-scoped; subject_id is the tenant_id; payload carries the
  // CHANGED FIELD NAMES only (not values — a profile value like tax_id stays
  // out of the audit detail). The audit READ surface (Directive 2) now reads it.
  'identity.tenant_profile.updated',
  // Settings Rebuild D4 — sites/branches CRUD. Emitted by the SitesController
  // after a create / a PATCH that actually changes ≥1 field / a deactivate
  // that actually flips is_active (no-op-no-audit, the S2/S3a precedent).
  // Tenant-scoped; subject_id is the site_id; payload carries the CHANGED
  // FIELD NAMES (and the site's own name/parent ids), never sensitive values.
  // The audit READ surface (Directive 2) now reads them.
  'identity.site.created',
  'identity.site.updated',
  'identity.site.deactivated',
  // Domain-Enforcement P2b — DNS-TXT ownership verification lifecycle. Emitted
  // by the DomainVerificationController two-call seam. `requested` on a token
  // (re)issue (→ PENDING); `verified` ONLY on the transition to VERIFIED (no-op-
  // no-audit — a re-check that stays PENDING emits nothing). Both tenant-scoped;
  // subject_id is the tenant_id; payload carries the domain (no token — the token
  // is public but irrelevant to the audit trail).
  'identity.domain.verification.requested',
  'identity.domain.verified',
  // SUBDOMAIN-1 (LOCKED) S-2 — an organization's Aramo address set (set-once, by the
  // owner or a platform operator). Tenant-scoped; subject_id = the tenant id;
  // payload { subdomain, source: 'owner' | 'platform' | 'signup' }.
  'identity.tenant.subdomain.set',
  // D-7(b) (LOCKED) R-4 — the tenant's organization profile held to a billing region by org-service's
  // tenants/billing-region/lock command (caller sign: the Sign checkout). Tenant-scoped; subject_id = the
  // tenant id; payload { region, source, request_id }. Written only when the hold is created.
  'identity.tenant.billing_region_locked',
  // Platform-Console Increment-2 PR-1 — tenant lifecycle state machine. All
  // tenant-scoped (carry the tenant_id). `activated` is emitted by the inline
  // activation hook with actor_type='system'; the operator transitions
  // (suspended/reactivated/offboarding_started/closed) with actor_type='user';
  // `lifecycle_transition_rejected` records an illegal transition attempt.
  // Retention events (retention_scheduled/executed) are deferred with the
  // counsel-gated retention policy.
  'tenant.provisioned',
  'tenant.owner_invite.sent',
  'tenant.owner_invite.accepted',
  'tenant.activated',
  'tenant.suspended',
  'tenant.reactivated',
  'tenant.offboarding_started',
  'tenant.closed',
  'tenant.lifecycle_transition_rejected',
  // DOC-TEMPLATE-ADMIN-RTR-1 Amendment A1 §1 — Discard draft MUST write a template audit
  // event (actor, version, time). subject_id = the discarded TemplateVersion id.
  'identity.document_template.draft_discarded',
  // ROLES-1 PR-2 (Directive v1.0 LOCKED §5.3) — the role-model reconciliation migration
  // (20261021130000_roles1_role_model) writes one row per membership role it grants or
  // removes (actor_type 'system', reason D1 | F4 | SIGN_OWNER). Tenant-scoped; subject_id
  // is the user. Written ONLY by that migration (names follow the directive verbatim).
  'ROLES1_RECONCILE_GRANT',
  'ROLES1_RECONCILE_REVOKE',
  // DOC-TEMPLATE-LIB-1 T-6 (§9; ADR-0034 D10) — an Aramo (PLATFORM) default template
  // withdrawal was published / cancelled by a platform operator. GLOBAL (tenant_id NULL):
  // a PLATFORM template belongs to no tenant. subject_id = the DocumentTemplate id;
  // payload { document_type_id, withdraw_notice_at, withdraw_effective_at, notice_days?,
  // reason? }. Written through the non-swallowing repository BEFORE the state change.
  'identity.document_template.withdrawal_published',
  'identity.document_template.withdrawal_cancelled',
  // TEMPLATE-PRODUCT-1 (Implementation Directive v1.0 LOCKED) §3.3 — a platform operator
  // discarded the DRAFT version of an Aramo (PLATFORM) default / deleted a never-published
  // Aramo default. GLOBAL (tenant_id NULL), like the withdrawal events. subject_id = the
  // discarded TemplateVersion / the deleted DocumentTemplate; payload { template_id,
  // document_type_id, name, version_id?, version_number? }. Written through the
  // non-swallowing repository BEFORE the delete.
  'identity.document_template.platform_draft_discarded',
  'identity.document_template.platform_template_deleted',
  // TEMPLATE-IMPORT-1 (Directive v1.1 LOCKED) W-8 — a Word file was imported as the DRAFT of
  // an Aramo (PLATFORM) default. GLOBAL (tenant_id NULL). subject_id = the new TemplateVersion;
  // payload { template_id, document_type_id, source_filename, source_sha256, source_bytes,
  // content_bytes, counts } — never the document text. Written AFTER the draft is created.
  'identity.document_template.platform_imported',
  // TEMPLATE-SYNC-1 (Directive v1.0 LOCKED) S-13 — a version of an Aramo (PLATFORM) default was
  // published. GLOBAL (tenant_id NULL). subject_id = the published TemplateVersion; payload
  // { template_id, document_type_id, version_id, version_number }. Written AFTER the publish.
  'identity.document_template.platform_published',
  // TEMPLATE-PRODUCT-1 §4.3 — Platform Admin created / updated / retired / deleted a SYSTEM
  // document type. GLOBAL (tenant_id NULL). subject_id = the DocumentType id; payload
  // { key, name, changed_fields? } (field names only). Written BEFORE the change.
  'identity.document_type.created',
  'identity.document_type.updated',
  'identity.document_type.retired',
  'identity.document_type.deleted',
  // ORG-UX-1 (Directive v1.0 LOCKED §5.4) — Org template governance. Tenant-scoped.
  //   adopted          subject = the new tenant template; payload { adopted_from_template_id, adopted_from_version_id, document_type_id }
  //   created          subject = the new tenant template ("Create your own")
  //   version_activated subject = the approved version; payload { template_id, version_number }
  //   selection_set / selection_cleared subject = the template (set) / document type (cleared)
  'identity.document_template.adopted',
  'identity.document_template.created',
  'identity.document_template.version_activated',
  'identity.document_template.selection_set',
  'identity.document_template.selection_cleared',
  // TEMPLATE-PRODUCT-1 §7.3 — a tenant hid / showed an Aramo fixed form (Hide / Show,
  // document_template:manage). Tenant-scoped; subject = the fixed form (DocumentTemplate);
  // payload { document_type_id }.
  'identity.document_template.fixed_form_hidden',
  'identity.document_template.fixed_form_shown',
  // TEMPLATE-SYNC-1 S-13 — a company started a draft from the newer Aramo version of a template
  // it adopted, or kept its version for that master version. Tenant-scoped; subject = the
  // tenant template; payload { template_id, version_id?, version_number?, master_template_id,
  // master_version_id, master_version_number }.
  'identity.document_template.draft_from_master',
  'identity.document_template.master_version_kept',
  // Domain-Enforcement P3 (LOCKED) §6 — the domain-claim lifecycle. Every one of these
  // is inserted IN THE SAME database transaction as the claim / exception write
  // (DomainClaimService), never through the best-effort audit service. All tenant-scoped
  // (the claiming tenant); subject_id is the tenant_id; payload carries the domain plus
  // the reason / evidence reference.
  'identity.domain.claim.provisional',
  'identity.domain.claim.authoritative',
  'identity.domain.claim.lapsed',
  'identity.domain.claim.released',
  'identity.domain.exception.granted',
  'identity.domain.exception.revoked',
  // Domain-Enforcement P3 §5 — delegated domain verification (issue / use / revoke).
  // Tenant-scoped (the delegating tenant); subject_id is the delegation id.
  'identity.domain.verification.delegation.issued',
  'identity.domain.verification.delegation.used',
  'identity.domain.verification.delegation.revoked',
  // Sign Personal (Free) Launch v1.1 (LOCKED) §6.2–§6.5 / §10 — the Personal signup and
  // risk-state lifecycle. Inserted IN THE SAME transaction as the signup write
  // (PersonalSignupRepository); the risk events (identity.personal.risk.*) by Sign's
  // PersonalRiskService through org-service's audit-events command (caller sign, D-7(b) S4b),
  // before its risk-state transaction commits. Tenant-scoped (subject_id = the
  // tenant), except the pilot invite issue, which is GLOBAL (no tenant exists yet;
  // subject_id = the invite id; the payload never carries the code).
  'identity.personal.signup.provisioned',
  'identity.personal.signup.lapsed',
  'identity.personal.risk.review_flagged',
  'identity.personal.risk.step_up_required',
  'identity.personal.risk.phone_verified',
  'identity.personal.risk.restricted',
  'identity.personal.risk.review_cleared',
  'identity.personal.risk.reinstated',
  'identity.personal.risk.closed',
  'identity.personal.risk.send_location_signal',
  'identity.personal.invite.issued',
  // Personal signup attempts deleted by the cleanup run (PO decision 2026-10-22;
  // Lead ruling 2026-10-22): abandoned attempts 3 days after they expired, refused
  // attempts after 180 days. GLOBAL (no tenant exists); subject_id = the run id;
  // the payload carries counts and cutoffs only (no email, phone or address).
  'identity.personal.signup.attempts_purged',
  // Aramo Sign Feature-Parity §1.21 — custom Sign roles. Inserted IN THE SAME transaction
  // as the role / assignment write (SignCustomRoleService). Tenant-scoped.
  //   created / updated / deleted  subject = the custom role; payload { name, scope_keys[, before] }
  //   assigned / unassigned        subject = the member's user id; payload { custom_role_id, membership_id, scope_keys }
  'identity.sign_custom_role.created',
  'identity.sign_custom_role.updated',
  'identity.sign_custom_role.deleted',
  'identity.sign_custom_role.assigned',
  'identity.sign_custom_role.unassigned',
  // CONTACTS-1 §5 SD-11 — ATS contact soft delete / restore, written through the
  // CONTACT_AUDIT_SINK port bound in apps/ats-service. Tenant-scoped; subject_id = the
  // contact id; payload { company_id } (no name, email or phone).
  'identity.contact.deleted',
  'identity.contact.restored',
  // Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-3 — the organization Microsoft 365
  // connection (org-service). Tenant-scoped; subject_id = the tenant id (connection events) or the
  // Graph site id (site events). payload carries ids and names only — never a token or a code.
  //   connected          { ms_tenant_id, app }
  //   disconnected       { ms_tenant_id }
  //   products_updated   { sign_enabled, changed: ['sign_enabled'] }
  //   site_granted       { site_id, site_url, display_name, role: 'write' }
  //   site_revoked       { site_id, site_url, removed_in_microsoft: boolean }
  'identity.org_microsoft.connected',
  'identity.org_microsoft.disconnected',
  'identity.org_microsoft.products_updated',
  'identity.org_microsoft.site_granted',
  'identity.org_microsoft.site_revoked',
  // Apple Go-Live Amendment A1 L-5 — a sign-in method removed by its user
  // (DELETE /auth/me/sign-in-methods/{idp}). GLOBAL like
  // identity.external_identity.linked; subject_id = the user; payload
  // { provider, provider_subject, idp, reason } (no email).
  'identity.external_identity.unlinked',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

// event_type → index-category mapping (directive §6, locked). Each event_type
// targets exactly one index; mapping is exhaustive and disjoint. The seed (and
// any future writer) uses this to decide whether tenant_id is set or null.
export const TENANT_SCOPED_EVENT_TYPES: ReadonlySet<EventType> = new Set([
  'identity.tenant.created',
  'identity.membership.created',
  // PR-8.0a-Reground §6 amendment: 4 session-lifecycle event_types are
  // tenant-scoped (carry tenant_id; written to (tenant_id, subject_id, …) index).
  'identity.session.issued',
  'identity.session.refreshed',
  'identity.session.revoked',
  'identity.session.reuse_detected',
  // AUTHZ-2: both invitation events are tenant-scoped (the invited-into
  // tenant).
  'identity.invitation.created',
  'identity.invitation.accepted',
  // IC-1 PR-1: the cross-tenant refusal is scoped to the attempted target tenant.
  'identity.invitation.rejected_cross_tenant',
  // AUTHZ-D4a: all 9 team-model events are tenant-scoped (carry the
  // tenant_id the substrate write happened in).
  'identity.management_edge.set',
  'identity.management_edge.cleared',
  'identity.team.created',
  'identity.team.membership.added',
  'identity.team.membership.removed',
  'identity.team.client_ownership.added',
  'identity.team.client_ownership.removed',
  'identity.user_client_assignment.created',
  'identity.user_client_assignment.removed',
  // Settings S2 — tenant-config writes carry the writing-tenant's id.
  'identity.tenant_setting.updated',
  // Settings S3a — tenant-user lifecycle DISABLE is per-tenant (the
  // membership lives in one tenant; a user with memberships in N tenants
  // disables once per tenant). subject_id is the user_id; tenant_id is
  // the membership's tenant.
  'identity.tenant_user.disabled',
  // IC-3 PR-7 — tenant-user lifecycle (ENABLE leg): identity re-enable +
  // Cognito AdminEnableUser confirmed. Emitted by the controller on a true
  // INACTIVE→ACTIVE flip only (idempotent re-enable does not emit).
  'identity.tenant_user.enabled',
  // ORG-UX-1 (Directive v1.0 LOCKED §8.3, G9) — Users & invitations actions that wrote no
  // audit before: resend (state-dependent invitation / confirmation email), revoke of a
  // pending invite, and a FAILED invite's email change. subject_id = the user.
  'identity.tenant_user.invitation_resent',
  'identity.tenant_user.invitation_revoked',
  'identity.tenant_user.email_changed',
  // M-A8 §2.3 — product access removal is per-tenant (the membership's tenant).
  'identity.tenant_user.product_access_removed',
  // Settings S3b — tenant-user role-assign is per-tenant (the
  // membership's roles live in one tenant). Same subject_id +
  // tenant_id discipline as disable.
  'identity.tenant_user.role_assigned',
  'identity.tenant_user.role_removed',
  // Settings Rebuild D3 — tenant-profile update carries the writing tenant's id.
  'identity.tenant_profile.updated',
  // Settings Rebuild D4 — sites/branches CRUD all carry the writing tenant's id.
  'identity.site.created',
  'identity.site.updated',
  'identity.site.deactivated',
  // Domain-Enforcement P2b — both verification events carry the writing tenant's id.
  'identity.domain.verification.requested',
  'identity.domain.verified',
  // SUBDOMAIN-1 (LOCKED) S-2 — an organization's Aramo address set (set-once, by the
  // owner or a platform operator). Tenant-scoped; subject_id = the tenant id;
  // payload { subdomain, source: 'owner' | 'platform' | 'signup' }.
  'identity.tenant.subdomain.set',
  // D-7(b) (LOCKED) R-4 — the tenant's organization profile held to a billing region by org-service's
  // tenants/billing-region/lock command (caller sign: the Sign checkout). Tenant-scoped; subject_id = the
  // tenant id; payload { region, source, request_id }. Written only when the hold is created.
  'identity.tenant.billing_region_locked',
  // Platform-Console Increment-2 PR-1 — all tenant-lifecycle events carry the
  // subject tenant's id (tenant-scoped).
  'tenant.provisioned',
  'tenant.owner_invite.sent',
  'tenant.owner_invite.accepted',
  'tenant.activated',
  'tenant.suspended',
  'tenant.reactivated',
  'tenant.offboarding_started',
  'tenant.closed',
  'tenant.lifecycle_transition_rejected',
  // A1 §1 — template draft discard carries the writing tenant's id.
  'identity.document_template.draft_discarded',
  // ORG-UX-1 §5.4 — template governance rows carry the writing tenant's id.
  'identity.document_template.adopted',
  'identity.document_template.created',
  'identity.document_template.version_activated',
  'identity.document_template.selection_set',
  'identity.document_template.selection_cleared',
  // TEMPLATE-PRODUCT-1 §7.3 — fixed-form Hide / Show rows carry the tenant id.
  'identity.document_template.fixed_form_hidden',
  'identity.document_template.fixed_form_shown',
  // TEMPLATE-SYNC-1 S-13 — draft from master / keep my version rows carry the tenant id.
  'identity.document_template.draft_from_master',
  'identity.document_template.master_version_kept',
  // ROLES-1 PR-2 — the reconciliation rows carry the membership's tenant id.
  'ROLES1_RECONCILE_GRANT',
  'ROLES1_RECONCILE_REVOKE',
  // Domain-Enforcement P3 — claim / exception / delegation rows carry the tenant id.
  'identity.domain.claim.provisional',
  'identity.domain.claim.authoritative',
  'identity.domain.claim.lapsed',
  'identity.domain.claim.released',
  'identity.domain.exception.granted',
  'identity.domain.exception.revoked',
  'identity.domain.verification.delegation.issued',
  'identity.domain.verification.delegation.used',
  'identity.domain.verification.delegation.revoked',
  // Sign Personal (Free) Launch v1.1 — signup / risk-state rows carry the tenant id
  // (identity.personal.invite.issued is global).
  'identity.personal.signup.provisioned',
  'identity.personal.signup.lapsed',
  'identity.personal.risk.review_flagged',
  'identity.personal.risk.step_up_required',
  'identity.personal.risk.phone_verified',
  'identity.personal.risk.restricted',
  'identity.personal.risk.review_cleared',
  'identity.personal.risk.reinstated',
  'identity.personal.risk.closed',
  'identity.personal.risk.send_location_signal',
  // Sign Feature-Parity §1.21 — custom Sign role rows carry the organization's tenant id.
  'identity.sign_custom_role.created',
  'identity.sign_custom_role.updated',
  'identity.sign_custom_role.deleted',
  'identity.sign_custom_role.assigned',
  'identity.sign_custom_role.unassigned',
  // CONTACTS-1 SD-11 — contact soft delete / restore carry the tenant id.
  'identity.contact.deleted',
  'identity.contact.restored',
  // Phase 3 R-3 — the organization Microsoft 365 connection rows carry the tenant id.
  'identity.org_microsoft.connected',
  'identity.org_microsoft.disconnected',
  'identity.org_microsoft.products_updated',
  'identity.org_microsoft.site_granted',
  'identity.org_microsoft.site_revoked',
]);

export interface WriteAuditEventInput {
  tenant_id: string | null;
  actor_id: string | null;
  actor_type: ActorType;
  event_type: EventType;
  subject_id: string;
  event_payload: Record<string, unknown>;
  // Optional explicit id (seed uses fixed IDs for determinism). When absent,
  // a UUID v7 is generated app-side.
  id?: string;
  // Request correlation for halt-and-report errors. When absent (e.g., seed/
  // bootstrap path), a system sentinel is used.
  requestId?: string;
}

const SYSTEM_REQUEST_ID = 'system-internal';

@Injectable()
export class IdentityAuditRepository {
  constructor(private readonly prisma: PrismaService) {}

  async writeEvent(input: WriteAuditEventInput): Promise<{ id: string }> {
    const requestId = input.requestId ?? SYSTEM_REQUEST_ID;
    assertActorType(input.actor_type, requestId);
    assertEventType(input.event_type, requestId);
    assertMappingObeyed(input.event_type, input.tenant_id, requestId);

    const id = input.id ?? uuidv7();
    await this.prisma.identityAuditEvent.create({
      data: {
        id,
        tenant_id: input.tenant_id,
        actor_id: input.actor_id,
        actor_type: input.actor_type,
        event_type: input.event_type,
        subject_id: input.subject_id,
        event_payload: input.event_payload as never,
      },
    });
    return { id };
  }

  // Settings Rebuild Directive 2 — the audit READ surface.
  //
  // Tenant-scoped keyset read over IdentityAuditEvent, most-recent-first
  // ((created_at DESC, id DESC) — the composite key on the tenant index).
  // tenant_id is ALWAYS pinned by the caller from the JWT (never the request
  // body/URL) — cross-tenant reads are structurally impossible. Filters
  // (actor / event_type / date-range / subject) compose with AND. Returns
  // `limit + 1` rows so the service can detect a next page without a count.
  async findByTenant(params: FindByTenantParams): Promise<AuditEventRow[]> {
    const { tenant_id, limit, cursor, filters } = params;
    const where: Record<string, unknown> = { tenant_id };
    if (filters?.actor_id !== undefined) where['actor_id'] = filters.actor_id;
    if (filters?.event_type !== undefined) where['event_type'] = filters.event_type;
    if (filters?.subject_id !== undefined) where['subject_id'] = filters.subject_id;
    if (filters?.from !== undefined || filters?.to !== undefined) {
      where['created_at'] = {
        ...(filters?.from !== undefined ? { gte: filters.from } : {}),
        ...(filters?.to !== undefined ? { lte: filters.to } : {}),
      };
    }
    if (cursor !== undefined) {
      // Keyset: strictly "older than" the cursor in (created_at DESC, id DESC).
      where['OR'] = [
        { created_at: { lt: cursor.created_at } },
        {
          AND: [
            { created_at: cursor.created_at },
            { id: { lt: cursor.event_id } },
          ],
        },
      ];
    }
    const rows = await this.prisma.identityAuditEvent.findMany({
      where,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    return rows as AuditEventRow[];
  }

  // Platform-Console Increment-2 PR-2 (G1) — the tenant lifecycle audit read for
  // the platform operator's detail screen. Returns this tenant's tenant.* events
  // (the 9 lifecycle event_types), newest-first. Distinct from findByTenant: no
  // cursor/pagination (a tenant's lifecycle history is short by construction) and
  // it filters to the lifecycle family via an `event_type IN [...]` set — the
  // `event_type` column is a closed union with no prefix-filter, so the set is
  // derived from EVENT_TYPES (any future tenant.* event is included automatically).
  // The caller is the platform controller (platform:tenant:read + consumer=platform
  // assert); tenant_id comes from the URL, unlike the tenant-self audit surface.
  async findTenantLifecycleAudit(tenant_id: string): Promise<AuditEventRow[]> {
    const rows = await this.prisma.identityAuditEvent.findMany({
      where: {
        tenant_id,
        event_type: { in: TENANT_LIFECYCLE_EVENT_TYPES as unknown as string[] },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });
    return rows as AuditEventRow[];
  }

  // Inc-3 PR-3.8 (A) — the platform dashboard's recent-activity feed: the most
  // recent tenant.* lifecycle events ACROSS ALL tenants (no tenant_id pin — the
  // operator's cross-estate view, the deliberate inverse of the tenant-scoped
  // findByTenant/findTenantLifecycleAudit). Rides the global (created_at DESC,
  // id DESC) index; capped by the caller (this is an operator page, not a hot
  // path — no keyset, no count).
  async findRecentTenantLifecycleActivity(
    limit: number,
  ): Promise<AuditEventRow[]> {
    const rows = await this.prisma.identityAuditEvent.findMany({
      where: {
        event_type: { in: TENANT_LIFECYCLE_EVENT_TYPES as unknown as string[] },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    return rows as AuditEventRow[];
  }
}

// The tenant lifecycle event_type family (the `tenant.*` events), derived from
// the closed EVENT_TYPES set so a newly-registered tenant.* event is picked up
// with no edit here.
export const TENANT_LIFECYCLE_EVENT_TYPES: readonly EventType[] = EVENT_TYPES.filter(
  (e) => e.startsWith('tenant.'),
);

export interface FindByTenantParams {
  readonly tenant_id: string;
  readonly limit: number;
  readonly cursor?: { readonly created_at: Date; readonly event_id: string };
  readonly filters?: {
    readonly actor_id?: string;
    readonly event_type?: EventType;
    readonly subject_id?: string;
    readonly from?: Date;
    readonly to?: Date;
  };
}

export interface AuditEventRow {
  readonly id: string;
  readonly tenant_id: string | null;
  readonly actor_id: string | null;
  readonly actor_type: ActorType;
  readonly event_type: EventType;
  readonly subject_id: string;
  readonly event_payload: Record<string, unknown>;
  readonly created_at: Date;
}

function assertActorType(value: string, requestId: string): asserts value is ActorType {
  if (!(ACTOR_TYPES as readonly string[]).includes(value)) {
    throw new AramoError(
      'INTERNAL_ERROR',
      `IdentityAuditEvent.actor_type outside closed set: ${value}`,
      500,
      { requestId, details: { received_actor_type: value, allowed: [...ACTOR_TYPES] } },
    );
  }
}

function assertEventType(value: string, requestId: string): asserts value is EventType {
  if (!(EVENT_TYPES as readonly string[]).includes(value)) {
    throw new AramoError(
      'INTERNAL_ERROR',
      `IdentityAuditEvent.event_type outside closed set: ${value}`,
      500,
      { requestId, details: { received_event_type: value, allowed: [...EVENT_TYPES] } },
    );
  }
}

// Enforces directive §6 event_type → index-category mapping.
// tenant-scoped events require tenant_id set; global events require tenant_id null.
function assertMappingObeyed(
  event_type: EventType,
  tenant_id: string | null,
  requestId: string,
): void {
  const requiresTenant = TENANT_SCOPED_EVENT_TYPES.has(event_type);
  if (requiresTenant && tenant_id === null) {
    throw new AramoError(
      'INTERNAL_ERROR',
      `event_type ${event_type} is tenant-scoped per directive §6 mapping but tenant_id is null`,
      500,
      { requestId, details: { event_type, expected: 'tenant_id set' } },
    );
  }
  if (!requiresTenant && tenant_id !== null) {
    throw new AramoError(
      'INTERNAL_ERROR',
      `event_type ${event_type} is global per directive §6 mapping but tenant_id was set`,
      500,
      { requestId, details: { event_type, expected: 'tenant_id null' } },
    );
  }
}
