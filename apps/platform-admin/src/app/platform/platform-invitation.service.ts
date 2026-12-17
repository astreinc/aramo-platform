import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
import {
  DEFAULT_TENANT_CAPABILITIES,
  type Capability,
  isCapability,
  COMMERCE_PLAN_ACCESS,
  type CommercePlanAccess,
  COMMERCIAL_ROLE_CHANGE_ROLE_KEYS,
  PLATFORM_OWNER_ROLE_KEY,
} from '@aramo/commerce-contracts';
import {
  ORG_IDENTITY_COMMANDS,
  ORG_PLATFORM_COMMANDS,
  ORG_PLATFORM_CONSOLE,
  type OrgIdentityCommands,
  type OrgPlatformCommands,
  type OrgPlatformConsole,
} from '@aramo/org-connections';
import {
  PLATFORM_ROLE_KEYS,
  DEFAULT_TENANT_KIND,
  isTenantKind,
  PERSONAL_TENANT_CAPABILITIES,
  extractEmailDomain,
  normalizeEmail,
} from '@aramo/identity-contracts';
import { type CcpOperatorsPort } from '@aramo/commerce-contracts';

import { CCP_OPERATORS } from './commerce-ccp.module.js';
import { CognitoAdminService } from './cognito/cognito-admin.service.js';
import { TenantPolicyProvisioningService } from './tenant-policy-provisioning.service.js';

// PLATFORM-UX-1 B-1c (directive R-8) — the email domains a platform-admin
// invitation may target. PLATFORM_ADMIN_EMAIL_DOMAINS is a comma list; entries
// are trimmed, lowercased and stripped of a leading '@'; empty entries dropped. Unset or empty → the
// default ['aramo.ai'].
export const DEFAULT_PLATFORM_ADMIN_EMAIL_DOMAINS: readonly string[] = ['aramo.ai'];

export function platformAdminEmailDomains(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const parsed = (env['PLATFORM_ADMIN_EMAIL_DOMAINS'] ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter((d) => d.length > 0);
  return parsed.length > 0 ? parsed : DEFAULT_PLATFORM_ADMIN_EMAIL_DOMAINS;
}

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) — every IDENTITY write of this saga
// is an org-service command (ORG_PLATFORM_COMMANDS / ORG_IDENTITY_COMMANDS, signed as `platform`): tenant
// provisioning with its owner (and the orphan domain-claim lapse), the compensating deactivation, user creation,
// the same-tenant role reconcile (roles/replace, policy `platform`: the seat check runs there), the audited
// cross-tenant refusal and the owner-invite record. Cognito, the entitlement grant and the policy package stay
// here (platform-admin's own stores and principal). The reads before the Cognito side effect are org contract
// reads (ORG_PLATFORM_CONSOLE, signed as `platform`): the provisioning pre-check runs the former in-process
// sequence (name → owner domain → slug → owner email → domain claim) inside org-service and answers its first
// refusal; the invite pre-check answers who holds the email relative to the tenant; the owner-invite context
// answers the tenant's status, its owner and the invite history.
//
// PlatformInvitationService — orchestrates the cross-schema saga (Lead
// ruling 7):
//   1. Cognito (TENANT or PLATFORM pool) — AdminCreateUser (Pattern A,
//      Lead ruling 1; Cognito owns credential + temp-password email).
//   2. Identity tx (libs/identity) — Tenant (provisioning case only) +
//      User + ExternalIdentity + Membership + MembershipRole, atomic.
//   3. Entitlement tx (libs/entitlement) — grant {core, ats, portal}
//      rows for the new tenant (provisioning case only).
//   4. Policy (ADR-0024 PR-4a-2) — copy the platform TEMPLATE
//      requisition-lifecycle package into the new tenant. Non-atomic with
//      step 2 by design (the seams share no transaction — libs/identity is
//      scope:shared and cannot reach policy-store); the startup coverage
//      guard + PR-4a add-time fail-closed are the reconciling safety nets.
//
// Compensation:
//   - Identity-tx failure (after Cognito returned a sub) -> AdminDeleteUser
//     (cognito rollback).
//   - Entitlement-tx failure (after identity-tx committed) -> SOFT-DISABLE
//     the new tenant (Lead ruling 7; the Cognito + identity rows stay
//     durable, the tenant becomes inert via TenantService.deactivateTenant
//     -> is_active=false; the EntitlementGuard blocks all capability
//     routes; the SessionOrchestrator refuses to issue tokens for an
//     inactive tenant).
//
// Idempotency / re-invite (Lead ruling 8, as amended by IC-1 PR-1 —
// D-AUTHZ-PLATFORM-INVITE-1 Amendment A1 §2/§3/§4; one User, one tenant):
//   - existing User + existing membership in this tenant, same role set =>
//     409 INVITATION_ALREADY_EXISTS (no Cognito call at all).
//   - existing User + existing membership in this tenant, different role
//     set => reconcile UserTenantMembershipRole (roles_updated).
//   - existing User + NO membership in this tenant => the User is owned by
//     ANOTHER tenant: tenant-scoped audit identity.invitation.rejected_
//     cross_tenant + 409 EMAIL_UNAVAILABLE with `details: {}` — BEFORE any
//     Cognito call. The former `membership_added` outcome is RETIRED.
//   - drift (Cognito has user, identity does not) => recover by writing
//     identity rows against the existing Cognito sub (invitation_sent).
//   - greenfield (neither store) => Cognito-first AdminCreateUser, then the
//     identity mirror (invitation_sent).
// The identity probe is the FIRST probe and runs on the NORMALIZED email
// (trim + lowercase), so a Cognito-absent / identity-present state is
// resolved by the same-tenant / other-tenant branches without ever calling
// AdminCreateUser (and so without an AdminDeleteUser compensation).

export interface ProvisionResult {
  tenant_id: string;
  tenant_name: string;
  // IC-4 PR-9 — BUSINESS | PERSONAL.
  tenant_kind: string;
  owner_user_id: string;
  owner_email: string;
  membership_id: string;
  capabilities: Capability[];
  // Inc-3 PR-3.4 (B2) — whether the owner invitation email was sent at
  // provision (mirrors the request's invite_owner). Surfaced to the response.
  invitation_sent: boolean;
}

export interface InviteResult {
  tenant_id: string;
  user_id: string;
  membership_id: string;
  role_keys: string[];
  // IC-1 PR-1: `membership_added` RETIRED (Amendment A1 §2).
  status: 'invitation_sent' | 'roles_updated';
}

@Injectable()
export class PlatformInvitationService {
  private readonly logger = new Logger(PlatformInvitationService.name);

  constructor(
    private readonly cognito: CognitoAdminService,
    @Inject(COMMERCE_PLAN_ACCESS) private readonly entitlementRepo: CommercePlanAccess,
    private readonly policyProvisioning: TenantPolicyProvisioningService,
    // D-7(b) (LOCKED) R-4 — the organization commands (signed as `platform`).
    @Inject(ORG_PLATFORM_COMMANDS) private readonly org: OrgPlatformCommands,
    @Inject(ORG_IDENTITY_COMMANDS) private readonly orgRoles: OrgIdentityCommands,
    // D-7(b) (LOCKED) R-3 — the operator-console org reads (signed as `platform`).
    @Inject(ORG_PLATFORM_CONSOLE) private readonly console: OrgPlatformConsole,
    // CCP-A9 — the live inviter roster read and the D9 attestation store. PlatformModule
    // always provides it (CommerceCcpModule). Optional only so slim test modules that never
    // mint a commercial role keep compiling; without it a commercial-role invite is refused
    // (fail closed), never minted unattested.
    // COMMERCE-OWNER-1 S6 (R-13) — the D9 operator facts are commerce's (governance.operators, signed, fail closed).
    @Optional() @Inject(CCP_OPERATORS) private readonly operators?: CcpOperatorsPort,
  ) {}

  async provisionTenantAndInviteOwner(args: {
    name: string;
    owner_email: string;
    owner_display_name?: string | null;
    capabilities?: readonly string[];
    actor_user_id: string;
    request_id: string;
    // Inc-3 PR-3.4 (R16, B1) — send the owner invitation now (true, default =
    // the pre-3.4 behavior) or defer it (false = create-now-invite-later: the
    // Cognito owner is created SUPPRESSed, no email; the send happens later via
    // the resend-owner-invite endpoint). Either way the tenant lands PROVISIONED.
    invite_owner: boolean;
    // IC-2 PR-4 (F-4) — optional subdomain slug, forwarded verbatim to
    // TenantService.provisionTenant (deriveSlugOrThrow validates it there).
    slug?: string;
    // IC-4 PR-9 — BUSINESS (default) | PERSONAL. A PERSONAL tenant: the
    // personal-provider pre-check is skipped (P1-A1; TenantService still
    // requires a well-formed address and stores allowed_domain NULL), the
    // capability set is CLOSED to PERSONAL_TENANT_CAPABILITIES ([core, esign];
    // any other requested capability → 400 BEFORE Cognito), the owner receives
    // tenant_owner + tenant_admin (ROLES-1 PR-2 §6 — the organization roles, never
    // an ATS product role) and no ATS projection runs. Identity registration, tenant creation, product
    // entitlement and Sign sender eligibility stay separate steps.
    kind?: string;
    // Aramo Sign launch — the self-service signup runs this same saga as a
    // system actor with its own audit source (default: the operator path).
    audit_source?: string;
    actor_type?: 'user' | 'system';
  }): Promise<ProvisionResult> {
    const kind = args.kind ?? DEFAULT_TENANT_KIND;
    if (!isTenantKind(kind)) {
      throw new AramoError('VALIDATION_ERROR', 'Unknown tenant kind', 400, {
        requestId: args.request_id,
        details: { reason: 'invalid_tenant_kind', kind: args.kind },
      });
    }
    // 0. Validate capability set (default = core,ats,portal).
    // IC-3 PR-7 — product-neutral provisioning. `core` ("is an Aramo
    // organization") is ALWAYS held: the org routes are core-gated and the
    // owner must be able to administer the organization whatever products it
    // subscribes to. ATS is NOT a prerequisite: a Sign-only tenant is
    // [core, esign]; ATS+Sign is [core, ats, portal, esign]; the default bundle
    // (no capabilities supplied) is unchanged (HF2 DEFAULT_TENANT_CAPABILITIES).
    const requested: readonly Capability[] =
      args.capabilities === undefined || args.capabilities.length === 0
        ? DEFAULT_TENANT_CAPABILITIES
        : args.capabilities.filter(isCapability);
    const desiredRaw: readonly Capability[] = requested.includes('core')
      ? requested
      : ['core', ...requested];
    // IC-4 PR-9 (§4) — a PERSONAL tenant may hold ONLY the closed personal set.
    // Fail closed on anything else (an ATS/TIP entitlement for a personal
    // identity is a separately governed decision that does not exist). When no
    // capabilities are supplied the personal default is [core, esign], NOT the
    // business default bundle.
    const desired: readonly Capability[] =
      kind === 'PERSONAL'
        ? (() => {
            const personal =
              args.capabilities === undefined || args.capabilities.length === 0
                ? (PERSONAL_TENANT_CAPABILITIES as readonly Capability[])
                : desiredRaw;
            const disallowed = personal.filter((c) => !PERSONAL_TENANT_CAPABILITIES.includes(c));
            if (disallowed.length > 0) {
              throw new AramoError(
                'VALIDATION_ERROR',
                'A personal tenant may hold only the core and sign capabilities',
                400,
                {
                  requestId: args.request_id,
                  details: { reason: 'personal_tenant_capability_not_allowed', capabilities: disallowed },
                },
              );
            }
            return personal.includes('core') ? personal : ['core', ...personal];
          })()
        : desiredRaw;
    const atsEntitled = desired.includes('ats');
    // ROLES-1 PR-2 (Directive v1.0 LOCKED §6; ADR-0035 R4) — the first owner of EVERY
    // new tenant receives the organization roles tenant_owner + tenant_admin, whether
    // or not the tenant is ATS-entitled (formerly tenant_owner for ATS tenants and
    // the product-neutral org_admin otherwise). Both are organization roles
    // (ORG_ROLE_KEYS), assignable in any tenant; each product's rights are exercised
    // only through a consumer whose product the tenant holds. D-7(b): org-service's provisioning command
    // grants them (the operator console no longer writes identity).

    // 0a. The provisioning pre-checks, all BEFORE the Cognito side effect (a refused provisioning must not
    // email a temporary password; org-service's provisioning command re-checks every one authoritatively).
    // D-7(b) — org-service runs the former in-process sequence unchanged and answers its FIRST refusal, which is
    // re-raised here as the same error:
    //   - tenant name uniqueness (409 TENANT_ALREADY_EXISTS);
    //   - Domain-Enforcement P1 — a personal/disposable owner domain (BUSINESS only; IC-4 PR-9 P1-A1: a
    //     personal subscriber signs up with a personal-provider address by definition);
    //   - IC-2 PR-4 (F-4) + SUBDOMAIN-1 S-2/S-5 — a supplied slug's format (deriveSlugOrThrow) and availability
    //     (not taken, not another organization's domain name); never derived from the name;
    //   - IC-1 PR-1 (Amendment A1 §4) — one User, one tenant: ANY existing user for the normalized owner email is
    //     owned by another tenant (409 EMAIL_UNAVAILABLE, `details: {}`; no target tenant exists yet, so no
    //     tenant-scoped audit event — the refusal is logged at warn below);
    //   - Domain-Enforcement P3 (LOCKED) §3 — one organization per email domain (BUSINESS only).
    try {
      await this.console.provisionPrecheck({
        name: args.name,
        owner_email: args.owner_email,
        slug: args.slug ?? null,
        kind,
        request_id: args.request_id,
      });
    } catch (err) {
      if (err instanceof AramoError && err.code === 'EMAIL_UNAVAILABLE') {
        this.logger.warn(
          `provision refused (request ${args.request_id}): owner email already registered to an existing user`,
        );
      }
      throw err;
    }

    // 1. Cognito (TENANT pool) — AdminCreateUser. Pattern A: Cognito
    // owns the credential + invitation email; Aramo never holds a
    // password.
    let cognito_sub: string;
    try {
      const out = await this.cognito.adminCreateUser({
        pool: 'tenant',
        email: args.owner_email,
        display_name: args.owner_display_name ?? null,
        // invite_owner=false → SUPPRESS the invitation email at creation
        // (create-now-invite-later). The user is still created in
        // FORCE_CHANGE_PASSWORD; the resend endpoint (RESEND) sends later.
        suppress: !args.invite_owner,
      });
      cognito_sub = out.cognito_sub;
    } catch (err) {
      this.logger.warn(
        `cognito admin create user failed: ${(err as Error).message}`,
      );
      throw new AramoError(
        'COGNITO_PROVISION_FAILED',
        'Cognito AdminCreateUser failed',
        502,
        {
          requestId: 'platform.provision',
          details: {
            email: args.owner_email,
            pool: 'tenant',
            error_message: (err as Error).message,
          },
        },
      );
    }

    // 2. Identity — org-service's provisioning command (D-7(b) R-4): Tenant (+ domain claim) + owner User +
    // ExternalIdentity + Membership + MembershipRole (tenant_owner + tenant_admin, platform owner authority, the
    // provisioning capabilities as the product gate). A failure after the tenant row exists lapses its domain
    // claim inside org-service (P3 §3). On any failure -> compensate Cognito (AdminDeleteUser).
    let tenant_id: string;
    let owner_user_id: string;
    let membership_id: string;
    try {
      const provisioned = await this.org.provisionTenant({
        name: args.name,
        owner_email: args.owner_email,
        owner_display_name: args.owner_display_name ?? null,
        provider_subject: cognito_sub,
        kind,
        // IC-2 PR-4 (F-4) — only forwarded when supplied (slug NULL otherwise).
        slug: args.slug ?? null,
        // B2 — record on the provision event whether the invite went out.
        invitation_sent: args.invite_owner,
        capabilities: [...desired],
        actor_user_id: args.actor_user_id,
        request_id: args.request_id,
      });
      tenant_id = provisioned.tenant_id;
      owner_user_id = provisioned.owner_user_id;
      membership_id = provisioned.membership_id;
    } catch (err) {
      await this.compensateCognito({
        email: args.owner_email,
        pool: 'tenant',
        expected_sub: cognito_sub,
      }).catch(
        (compErr: unknown) => {
          this.logger.warn(
            `cognito rollback failed: ${(compErr as Error).message}`,
          );
        },
      );
      throw err;
    }

    // 3. Entitlement tx — soft-disable the tenant on failure (Lead
    // ruling 7).
    try {
      // CCP-A7 (D4): the provisioning grant is non-commercial provenance, and never clears a
      // governed revoke.
      await this.entitlementRepo.grantCapabilities({
        tenant_id,
        capabilities: desired,
        granted_source: 'PROVISIONING',
        granted_by: args.actor_user_id,
      });
    } catch (err) {
      this.logger.warn(
        `entitlement grant failed; soft-disabling tenant ${tenant_id}: ${
          (err as Error).message
        }`,
      );
      await this.org.deactivateTenant({
        tenant_id,
        actor_user_id: args.actor_user_id,
        reason: 'entitlement_grant_failed',
        request_id: args.request_id,
      });
      throw new AramoError(
        'INTERNAL_ERROR',
        'Entitlement seed failed; tenant soft-disabled',
        500,
        {
          requestId: 'platform.provision',
          details: { tenant_id, reason: 'entitlement_grant_failed' },
        },
      );
    }

    // 4. Policy (ADR-0024 PR-4a-2) — publish the tenant's requisition-lifecycle
    // package as a byte-identical copy of the platform template. Without it the
    // tenant's add-talent path fails closed (PR-4a: no package = DENY), so the
    // tenant would be live but non-functional. On failure -> SOFT-DISABLE (the
    // same compensation class as the entitlement step, Lead ruling 7): a tenant
    // that cannot add talent must be inert, not silently broken. The startup
    // coverage guard (apps/ats-service) and the add-time fail-closed are the reconciling
    // safety nets for the non-atomic gap.
    // IC-3 PR-7 — the ATS projection (the default lifecycle policy package) runs
    // ONLY for an ATS-entitled tenant. DOC-TEMPLATE-LIB-1 T-3 (§5.3) retired the
    // second projection (the RTR-TEMPLATE-1 default RTR template copy): a new
    // tenant resolves to the Aramo (PLATFORM) RTR default, with no tenant row. A Sign-only organization gets no ATS projection, no ATS
    // dependency and no ATS assignment; compensation semantics are unchanged.
    if (atsEntitled) {
      try {
        await this.policyProvisioning.publishDefaultLifecyclePackage(tenant_id);
      } catch (err) {
        this.logger.warn(
          `policy package publish failed; soft-disabling tenant ${tenant_id}: ${
            (err as Error).message
          }`,
        );
        await this.org.deactivateTenant({
          tenant_id,
          actor_user_id: args.actor_user_id,
          reason: 'policy_package_publish_failed',
          request_id: args.request_id,
        });
        throw new AramoError(
          'INTERNAL_ERROR',
          'Policy package publish failed; tenant soft-disabled',
          500,
          {
            requestId: 'platform.provision',
            details: { tenant_id, reason: 'policy_package_publish_failed' },
          },
        );
      }

      // B2 — emit tenant.owner_invite.sent ONLY when mail actually went (the
      // invite_owner=true path; the Cognito email was sent above without SUPPRESS).
      // reason=first_send: this is the owner's first invitation. On the deferred
      // path (invite_owner=false) nothing is emitted — the send happens later via
      // the resend-owner-invite endpoint, which emits its own first_send there.
    }

    if (args.invite_owner) {
      await this.org.recordOwnerInviteSent({
        tenant_id,
        owner_user_id,
        actor_user_id: args.actor_user_id,
        reason: 'first_send',
        request_id: args.request_id,
      });
    }

    return {
      tenant_id,
      tenant_name: args.name,
      tenant_kind: kind,
      owner_user_id,
      owner_email: args.owner_email,
      membership_id,
      capabilities: [...desired],
      invitation_sent: args.invite_owner,
    };
  }

  async inviteUserIntoTenant(args: {
    tenant_id: string;
    email: string;
    role_keys: readonly string[];
    display_name?: string | null;
    actor_user_id: string;
    pool: 'tenant' | 'platform';
    request_id: string;
  }): Promise<InviteResult> {
    // IC-2 PR-5 — platform-tier role keys (super_admin) are assignable ONLY
    // against the platform pool/sentinel. Refuse BEFORE any Cognito side effect
    // (the greenfield branch is Cognito-first) and before the DB; the in-service
    // guard inside the identity writes is the authoritative backstop.
    if (args.pool !== 'platform') {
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
    }
    // Sign Personal is single-user: a PERSONAL tenant that already has its owner takes no
    // further member. Refused BEFORE any Cognito side effect (this branch is Cognito-first);
    // the identity transaction re-checks under a row lock.
    // IC-1 PR-1 (Amendment A1 §4) — normalize ONCE (trim + lowercase) and use
    // the normalized form for the identity probe, the Cognito probe, the
    // Cognito create and the identity mirror (the raw email was previously
    // used for the probes while the tenant tier normalized — the
    // inconsistency this closes). Cognito's Username=email convention is
    // honored with the normalized form on every call below.
    const email = normalizeEmail(args.email);

    // Identity is the FIRST probe (one User, one tenant). An existing User is
    // resolved by its membership in THIS tenant (same-tenant contracts) or
    // refused (owned by another tenant) BEFORE any Cognito call — so the
    // Cognito-absent / identity-present state never reaches AdminCreateUser.
    // D-7(b) — org-service's invite pre-check runs the former in-process sequence: the Personal seat check
    // (refused as before), the role keys resolved (an unknown key refused as before), then the ownership
    // classification and, for a same-tenant member, whether the membership already holds the requested role set.
    const ownership = await this.console.invitePrecheck({
      tenant_id: args.tenant_id,
      email,
      role_keys: [...args.role_keys],
      request_id: args.request_id,
    });

    if (ownership.ownership === 'other_tenant') {
      // Cross-tenant collision (Amendment A1 §4): tenant-scoped audit with
      // the actual reason + 409 EMAIL_UNAVAILABLE, `details: {}`. The former
      // "new tenant for existing user" (membership_added) branch is RETIRED.
      // D-7(b) — org-service writes the audited refusal (it re-classifies the email itself) and answers the 409.
      await this.org.rejectCrossTenantInvitation({
        tenant_id: args.tenant_id,
        email,
        actor_user_id: args.actor_user_id,
        request_id: args.request_id,
      });
    }

    if (ownership.ownership === 'same_tenant' && args.pool === 'platform') {
      // CCP-A9 (Inc-1 Closure Amendment A1 A1-1, A1-5) — the platform-admin invite is an
      // ARRIVAL only. An existing platform member is refused whatever the role set: a role
      // grant to an existing admin is a governed role-change request (A1-3(a)), never an
      // invite variant (the former same-tenant role replacement here could also strip
      // platform_owner).
      throw new AramoError(
        'INVITATION_ALREADY_EXISTS',
        'The user is already a platform administrator; role changes go through a governed role-change request',
        409,
        {
          requestId: args.request_id,
          details: { reason: 'existing_platform_admin', existing_membership_id: ownership.membership_id },
        },
      );
    }

    if (ownership.ownership === 'same_tenant') {
      // Cases 1 (409) + 2 (reconcile) — the user already holds a membership
      // in THIS tenant. Branch on the role set (compared by role id in org-service). No Cognito call on either
      // branch (preserved same-tenant contracts, Amendment A1 §3).
      const membership_id = ownership.membership_id as string;
      const user_id = ownership.user_id as string;
      if (ownership.same_role_set === true) {
        throw new AramoError(
          'INVITATION_ALREADY_EXISTS',
          'User already holds a membership in this tenant with the same role set',
          409,
          {
            requestId: 'platform.invite',
            details: {
              email,
              tenant_id: args.tenant_id,
              existing_membership_id: membership_id,
            },
          },
        );
      }
      // Same-tenant role replacement (Lead ruling 8 case 2) — D-7(b): org-service's roles/replace with the
      // `platform` caller policy (any tenant role, platform owner authority, the membership as on record; the
      // in-service D5 union check and the platform-tier refusal; Sign per-seat pricing — granting Sign send
      // access takes a free seat — decided there). Only the tenant pool reaches here (a platform-pool member
      // was refused above).
      await this.orgRoles.replaceRoles({
        tenant_id: args.tenant_id,
        user_id,
        role_keys: [...args.role_keys],
        actor: { actor_type: 'user', actor_id: args.actor_user_id },
        request_id: args.request_id,
      });
      return {
        tenant_id: args.tenant_id,
        user_id,
        membership_id,
        role_keys: [...args.role_keys],
        status: 'roles_updated',
      };
    }

    // Identity has no User for this email. AdminGetUser is the existence
    // probe at the Cognito boundary (Lead ruling 8) — normalized email.
    const cognitoExisting = await this.cognito.adminGetUser({
      pool: args.pool,
      email,
    });

    if (cognitoExisting !== null) {
      // Drift recovery (Lead ruling 8 case 4). Reuse the existing
      // Cognito sub; write identity rows mirror-style. The in-service
      // guard re-checks ownership (and maps a lost email race) before
      // the write.
      // D-AUTHZ-PLATFORM-INVITE-1: role_keys + request_id threaded for
      // the in-service D5 union-non-invertibility check.
      // D-7(b) — org-service's users/create (platform owner authority; platform-tier keys only for the platform
      // pool; the seat check of a tenant-pool invite with Sign send access runs there).
      const created = await this.org.createUser({
        tenant_id: args.tenant_id,
        email,
        display_name: args.display_name ?? null,
        provider_subject: cognitoExisting.cognito_sub,
        role_keys: [...args.role_keys],
        pool: args.pool,
        actor_user_id: args.actor_user_id,
        request_id: args.request_id,
      });
      return {
        tenant_id: args.tenant_id,
        user_id: created.user_id,
        membership_id: created.membership_id,
        role_keys: [...args.role_keys],
        status: 'invitation_sent',
      };
    }

    // Greenfield: neither store has the user. Pattern A — Cognito-first.
    let cognito_sub: string;
    try {
      const out = await this.cognito.adminCreateUser({
        pool: args.pool,
        email,
        display_name: args.display_name ?? null,
      });
      cognito_sub = out.cognito_sub;
    } catch (err) {
      throw new AramoError(
        'COGNITO_PROVISION_FAILED',
        'Cognito AdminCreateUser failed',
        502,
        {
          requestId: 'platform.invite',
          details: {
            email,
            pool: args.pool,
            error_message: (err as Error).message,
          },
        },
      );
    }

    let created;
    try {
      // D-AUTHZ-PLATFORM-INVITE-1: role_keys + request_id threaded for
      // the in-service D5 union-non-invertibility check. An invertible
      // bundle throws VALIDATION_ERROR inside createUserFromInvitation —
      // the catch block below rolls back the Cognito user so neither
      // store retains the invertible state. IC-1 PR-1: a User.email race
      // lost between the probe above and the insert surfaces from inside
      // createUserFromInvitation as the governed 409 (EMAIL_UNAVAILABLE /
      // INVITATION_ALREADY_EXISTS) — the same rollback applies.
      // D-7(b) — org-service's users/create (see the drift branch above).
      created = await this.org.createUser({
        tenant_id: args.tenant_id,
        email,
        display_name: args.display_name ?? null,
        provider_subject: cognito_sub,
        role_keys: [...args.role_keys],
        pool: args.pool,
        actor_user_id: args.actor_user_id,
        request_id: args.request_id,
      });
    } catch (err) {
      await this.compensateCognito({
        email,
        pool: args.pool,
        expected_sub: cognito_sub,
      }).catch(
        (compErr: unknown) => {
          this.logger.warn(
            `cognito rollback failed: ${(compErr as Error).message}`,
          );
        },
      );
      throw err;
    }
    return {
      tenant_id: args.tenant_id,
      user_id: created.user_id,
      membership_id: created.membership_id,
      role_keys: [...args.role_keys],
      status: 'invitation_sent',
    };
  }

  // Platform-Console Increment-2 PR-1.5 (A2) — re-send the tenant owner's
  // invitation. The owner was invited during provisioning via Pattern A
  // (Cognito AdminCreateUser emails the temp password); this re-delivers that
  // email without recreating anything.
  //
  // REUSE-vs-REISSUE (the invite machinery's call, reported): re-issue REUSES
  // the existing Cognito user (same `sub`) and every identity row (User /
  // Membership / MembershipRole / ExternalIdentity) — nothing is recreated. The
  // owner invite is NOT a token-`Invitation` row (that model backs the Pattern-2
  // federated-invite flow, not the Cognito owner flow), so there is NO INVITED
  // row to reissue here; reuse is at the Cognito-user level, and the sole effect
  // is a fresh temp-password email via Cognito MessageAction=RESEND.
  //
  // GATE ↔ RESEND-ELIGIBILITY: the tenant must be PROVISIONED. This is both the
  // product rule (resending an owner invite to an already-activated tenant is a
  // mistake, not a feature) AND the Cognito precondition — a PROVISIONED tenant's
  // owner has not yet accepted (acceptance activates the tenant → ACTIVE, R9/R10),
  // so the Cognito user is still FORCE_CHANGE_PASSWORD and RESEND is valid. Once
  // ACTIVE, Cognito would reject RESEND anyway; the gate and Cognito agree.
  async resendOwnerInvite(args: {
    tenant_id: string;
    actor_user_id: string;
    request_id: string;
  }): Promise<{
    tenant_id: string;
    owner_user_id: string;
    owner_email: string;
    resent: true;
  }> {
    // D-7(b) — the tenant's status, its owner and its invite history are one org contract read.
    const context = await this.console.ownerInvite({ tenant_id: args.tenant_id }, args.request_id);
    if (context === null) {
      throw new AramoError('NOT_FOUND', 'Tenant not found', 404, {
        requestId: args.request_id,
        details: { tenant_id: args.tenant_id },
      });
    }
    if (context.status !== 'PROVISIONED') {
      throw new AramoError(
        'VALIDATION_ERROR',
        'Owner invite can only be resent while the tenant is PROVISIONED',
        422,
        {
          requestId: args.request_id,
          details: {
            reason: 'tenant_not_provisioned',
            tenant_id: args.tenant_id,
            status: context.status,
          },
        },
      );
    }
    const owner = context.owner;
    if (owner === null) {
      // A PROVISIONED tenant always has a tenant_owner membership (provisioning
      // creates it). Absence is a data-integrity fault, not a client error.
      throw new AramoError(
        'INTERNAL_ERROR',
        'PROVISIONED tenant has no tenant_owner membership',
        500,
        {
          requestId: args.request_id,
          details: { tenant_id: args.tenant_id },
        },
      );
    }
    // Inc-3 PR-3.4 (B3) — first_send vs resend, derived from invite history:
    // a tenant provisioned with invite_owner=false has no prior
    // tenant.owner_invite.sent, so THIS is the first send (first_send); a tenant
    // already invited (at provision or a prior resend) → resend. The Cognito
    // call is identical (RESEND re-delivers + resets the temp password whether
    // or not a message was sent at creation).
    const priorSent = context.owner_invite_sent;
    await this.cognito.adminResendInvite({ pool: 'tenant', email: owner.email });
    await this.org.recordOwnerInviteSent({
      tenant_id: args.tenant_id,
      owner_user_id: owner.user_id,
      actor_user_id: args.actor_user_id,
      reason: priorSent ? 'resend' : 'first_send',
      request_id: args.request_id,
    });
    return {
      tenant_id: args.tenant_id,
      owner_user_id: owner.user_id,
      owner_email: owner.email,
      resent: true,
    };
  }

  async invitePlatformAdmin(args: {
    email: string;
    display_name?: string | null;
    // CCP-A9 — PLATFORM_ROLE_KEYS for the new arrival; absent = ['super_admin'] (pre-A9).
    role_keys?: readonly string[];
    // CCP-A9 (D9) — required when role_keys carries a CCP role.
    human_ref_hash?: string | null;
    actor_user_id: string;
    request_id: string;
  }): Promise<InviteResult> {
    // PLATFORM-UX-1 B-1c (directive R-8) — platform administrators come only
    // from the allowed operator email domains (PLATFORM_ADMIN_EMAIL_DOMAINS,
    // default aramo.ai). Refused BEFORE any Cognito or identity side effect.
    const domain = extractEmailDomain(args.email);
    if (!platformAdminEmailDomains().includes(domain)) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'Platform administrators must use an allowed operator email domain',
        400,
        {
          requestId: args.request_id,
          details: { reason: 'platform_admin_domain_not_allowed' },
        },
      );
    }
    // CCP-A9 (PBD §5.1 row A9) — the invite accepts PLATFORM_ROLE_KEYS for a NEW arrival.
    const role_keys = args.role_keys === undefined || args.role_keys.length === 0 ? ['super_admin'] : [...args.role_keys];
    const notPlatform = role_keys.filter((k) => !(PLATFORM_ROLE_KEYS as readonly string[]).includes(k));
    if (notPlatform.length > 0) {
      throw new AramoError('VALIDATION_ERROR', 'Only platform-tier roles can be granted to a platform administrator', 400, {
        requestId: args.request_id,
        details: { reason: 'role_not_platform_tier', role_keys: notPlatform },
      });
    }
    // D9 (Charter §5.1: required for every holder of a commercial role) — a CCP role arrives
    // with its one-account-per-human attestation, attested by the inviter, who must be an
    // attested platform_owner (method PLATFORM_OWNER: a distinct platform_owner attests).
    const commercial = role_keys.filter((k) => (COMMERCIAL_ROLE_CHANGE_ROLE_KEYS as readonly string[]).includes(k));
    const human_ref_hash = args.human_ref_hash ?? null;
    if (commercial.length === 0 && human_ref_hash !== null) {
      throw new AramoError('VALIDATION_ERROR', 'human_ref_hash applies only to an invite carrying a commercial platform role', 400, {
        requestId: args.request_id,
        details: { reason: 'human_ref_not_applicable' },
      });
    }
    if (commercial.length > 0) {
      if (this.operators === undefined) {
        throw new AramoError('INTERNAL_ERROR', 'The commercial operator store is not available', 500, {
          requestId: args.request_id,
          details: { reason: 'commercial_operator_store_unavailable' },
        });
      }
      if (human_ref_hash === null) {
        throw new AramoError('VALIDATION_ERROR', 'A commercial platform role needs the D9 human reference (human_ref_hash)', 400, {
          requestId: args.request_id,
          details: { reason: 'human_ref_required', role_keys: commercial },
        });
      }
      const inviter = await this.operators.readOperatorNow(PLATFORM_TENANT_SENTINEL_ID, args.actor_user_id);
      if (!inviter.attested || !inviter.role_keys.includes(PLATFORM_OWNER_ROLE_KEY)) {
        throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Only an attested platform_owner can invite a commercial platform role', 403, {
          requestId: args.request_id,
          details: { reason: 'attester_not_platform_owner' },
        });
      }
      if (await this.operators.isHumanRefActive(human_ref_hash)) {
        throw new AramoError('VALIDATION_ERROR', 'The human reference is already attested for another account (D9)', 400, {
          requestId: args.request_id,
          details: { reason: 'human_ref_in_use' },
        });
      }
    }
    const result = await this.inviteUserIntoTenant({
      tenant_id: PLATFORM_TENANT_SENTINEL_ID,
      email: args.email,
      role_keys,
      display_name: args.display_name ?? null,
      actor_user_id: args.actor_user_id,
      pool: 'platform',
      request_id: args.request_id,
    });
    if (commercial.length > 0 && human_ref_hash !== null && this.operators !== undefined) {
      try {
        await this.operators.recordAttestation({
          user_id: result.user_id,
          human_ref_hash,
          method: 'PLATFORM_OWNER',
          attested_by: args.actor_user_id,
          attested_at: new Date(),
          correlation_id: args.request_id,
        });
      } catch (err) {
        // Lost a race on the human reference after the pre-check. The arrival exists without
        // an attestation, so it counts as NOT_HUMAN for every approval (fail closed).
        this.logger.error(`D9 attestation not recorded for ${result.user_id}: ${(err as Error).message}`);
        throw new AramoError('VALIDATION_ERROR', 'The administrator was invited but the D9 attestation was not recorded', 400, {
          requestId: args.request_id,
          details: { reason: 'attestation_not_recorded', user_id: result.user_id },
        });
      }
    }
    return result;
  }

  // Lead ruling 7 compensation, hardened at IC-1 PR-1 Gate-5 (FIX_NOW-2):
  // compensation may delete ONLY the Cognito identity THIS operation created.
  // Cognito's Username=email convention means AdminDeleteUser is addressed by
  // email, so before deleting we re-read the identity and require its `sub`
  // to equal the `sub` AdminCreateUser returned to us. A missing identity is
  // a no-op; a DIFFERENT sub (an established identity that was not ours) is
  // left untouched and logged. AdminCreateUser itself refuses an existing
  // username (UsernameExistsException → 502 COGNITO_PROVISION_FAILED before
  // any compensation), so a pre-existing Cognito identity never reaches this
  // path with a matching sub.
  private async compensateCognito(args: {
    email: string;
    pool: 'tenant' | 'platform';
    expected_sub: string;
  }): Promise<void> {
    const current = await this.cognito.adminGetUser({
      pool: args.pool,
      email: args.email,
    });
    if (current === null || current === undefined) {
      this.logger.warn(
        'cognito rollback skipped: no identity found for the created username',
      );
      return;
    }
    if (current.cognito_sub !== args.expected_sub) {
      this.logger.warn(
        'cognito rollback skipped: the identity at this username is not the one this operation created',
      );
      return;
    }
    await this.cognito.adminDeleteUser({ pool: args.pool, email: args.email });
  }
}
