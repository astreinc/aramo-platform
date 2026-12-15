import { Injectable, Logger, Optional } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import { PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
import { AramoError } from '@aramo/common';
import { normalizeEmail } from '@aramo/identity-contracts';
import type {
  OrgDomainClaimOperatorViewV1,
  OrgDomainClaimPromoteRequestV1,
  OrgDomainClaimReleaseRequestV1,
  OrgDomainExceptionGrantRequestV1,
  OrgDomainExceptionRevokeRequestV1,
  OrgInvitationRejectCrossTenantRequestV1,
  OrgOwnerInviteRecordedRequestV1,
  OrgOwnerInviteRecordedV1,
  OrgTenantDeactivatedV1,
  OrgTenantDeactivateRequestV1,
  OrgTenantLifecycleRequestV1,
  OrgTenantLifecycleResultV1,
  OrgTenantProvisionRequestV1,
  OrgTenantProvisionResultV1,
  OrgTenantSubdomainRequestV1,
  OrgTenantSubdomainV1,
  OrgUserCreatedV1,
  OrgUserCreateRequestV1,
} from '@aramo/org-connections';

import { DomainClaimService } from '../domain-claim/domain-claim.service.js';
import { IdentityService } from '../identity.service.js';
import { TenantService } from '../tenant.service.js';
import { TenantSubdomainService } from '../tenant-subdomain/tenant-subdomain.service.js';
import { holdsSignSendAccess, seatGuardOf, type SeatLimitPort } from '../tenant-user/seat-limit.port.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) — the organization commands of the
// operator console (caller `platform`): org-service's command controllers call THIS (the commercial role change
// and the platform-owner bootstrap stay in org-service's own handler, they need libs/subscription). Each command
// runs the unchanged owner service platform-admin ran in-process before (TenantService, IdentityService,
// DomainClaimService, TenantSubdomainService), with the same rules and audit events:
//   tenant provisioning  TenantService.provisionTenant + IdentityService.createUserFromInvitation for the owner
//                        (tenant_owner + tenant_admin, platform owner authority). A failure after the tenant row
//                        exists lapses its domain claim (P3 §3) before the refusal is answered.
//   users/create         platform owner authority; platform-tier roles only for the platform pool (sentinel
//                        tenant); the Sign per-seat guard of a tenant-pool invite with Sign send access (the
//                        seat-limit port the caller passes; unbound = no limit).
//   the rest             one owner call each.
//
// D-7(b) R-2 / R-5 (S4b part 2) — the new user's Cognito link (provider `cognito`, the subject platform-admin's
// AdminCreateUser returned) is auth-service's sign-in link data now, no longer written in the identity
// transaction. Order (typed divergence S4B2-DV-2, the atomicity change): the user id is chosen first; auth-service
// links the subject to it (POST /internal/auth/sign-in-links/link, caller org); then the identity transaction
// creates the user under that id. A refusal or failure after the link removes it again (best effort,
// POST /internal/auth/sign-in-links/remove). auth-service unreachable before the link ⇒ nothing is written and
// the command fails (503), so platform-admin compensates its Cognito user as for any other failure. A subject
// already linked to ANOTHER user is refused (formerly the identity transaction's unique-key failure).

/** The sign-in link operations the account-creating commands need from auth-service (caller org). */
export const PLATFORM_USER_SIGN_IN_LINKS = 'PLATFORM_USER_SIGN_IN_LINKS';
export interface PlatformUserSignInLinks {
  createLink(req: { user_id: string; provider: string; provider_subject: string; email_snapshot: string | null; request_id: string }): Promise<{ user_id: string; outcome: 'linked' | 'already_linked' | 'subject_linked_to_other_user' }>;
  removeForUser(req: { user_id: string; request_id: string }): Promise<unknown>;
}

const OWNER_ROLE_KEYS = ['tenant_owner', 'tenant_admin'] as const;

function tenantNotFound(tenant_id: string, requestId: string): AramoError {
  return new AramoError('NOT_FOUND', 'Tenant not found', 404, { requestId, details: { tenant_id } });
}

@Injectable()
export class OrgPlatformIdentityCommandsService {
  private readonly log = new Logger('OrgPlatformCommands');

  constructor(
    private readonly tenants: TenantService,
    private readonly identity: IdentityService,
    private readonly domainClaims: DomainClaimService,
    @Optional() private readonly subdomains?: TenantSubdomainService,
  ) {}

  // ── tenants ──

  /**
   * Link the Cognito subject to a fresh user id (auth-service), run `create` under that id, and remove the link
   * again when `create` fails (S4B2-DV-2).
   */
  private async withCognitoLink<T>(
    links: PlatformUserSignInLinks | undefined,
    args: { email: string; provider_subject: string; request_id: string },
    create: (user_id: string) => Promise<T>,
  ): Promise<T> {
    if (links === undefined) throw new AramoError('INTERNAL_ERROR', 'Sign-in links unavailable', 500, { requestId: args.request_id });
    const user_id = uuidv7();
    const linked = await links.createLink({ user_id, provider: 'cognito', provider_subject: args.provider_subject, email_snapshot: normalizeEmail(args.email), request_id: args.request_id });
    if (linked.outcome === 'subject_linked_to_other_user') {
      throw new AramoError('INTERNAL_ERROR', 'This sign-in identity already belongs to another account', 500, { requestId: args.request_id, details: { reason: 'identity_already_linked' } });
    }
    try {
      return await create(user_id);
    } catch (err) {
      await links.removeForUser({ user_id, request_id: args.request_id }).catch((rmErr: unknown) => {
        this.log.warn(`sign-in link compensation failed for ${user_id} (request ${args.request_id}): ${(rmErr as Error).message}`);
      });
      throw err;
    }
  }

  async provisionTenant(req: OrgTenantProvisionRequestV1, links?: PlatformUserSignInLinks): Promise<OrgTenantProvisionResultV1> {
    const role_ids = await this.identity.resolveRoleIdsByKeys([...OWNER_ROLE_KEYS]);
    let createdTenantId: string | undefined;
    try {
      const tenant = await this.tenants.provisionTenant({
        name: req.name,
        owner_email: req.owner_email,
        actor_user_id: req.actor_user_id,
        invitation_sent: req.invitation_sent,
        ...(req.slug === null ? {} : { slug: req.slug }),
        kind: req.kind,
      });
      createdTenantId = tenant.id;
      const created = await this.withCognitoLink(links, { email: req.owner_email, provider_subject: req.provider_subject, request_id: req.request_id }, (user_id) => this.identity.createUserFromInvitation({
        user_id,
        // ROLES-1 PR-1 (§4.2) — the platform tier may grant tenant_owner.
        owner_role_authority: 'platform',
        email: req.owner_email,
        display_name: req.owner_display_name,
        provider: 'cognito',
        provider_subject: req.provider_subject,
        tenant_id: tenant.id,
        role_keys: [...OWNER_ROLE_KEYS],
        role_ids,
        actor_user_id: req.actor_user_id,
        request_id: req.request_id,
        // D-ORG (§3.F) — the product gate evaluates against the set the saga is about to grant.
        provisioning_capabilities: req.capabilities,
      }));
      return { tenant_id: tenant.id, kind: req.kind, owner_user_id: created.user.id, membership_id: created.membership_id };
    } catch (err) {
      // Domain-Enforcement P3 §3 — a tenant row that never got its owner does not keep holding the domain.
      if (createdTenantId !== undefined) {
        const orphan = createdTenantId;
        await this.domainClaims.lapse(orphan, 'provisioning_failed').catch((lapseErr: unknown) => {
          this.log.warn(`domain claim lapse failed for ${orphan}: ${(lapseErr as Error).message}`);
        });
      }
      throw err;
    }
  }

  async deactivateTenant(req: OrgTenantDeactivateRequestV1): Promise<OrgTenantDeactivatedV1> {
    await this.tenants.deactivateTenant({ tenant_id: req.tenant_id, actor_user_id: req.actor_user_id, reason: req.reason });
    return { tenant_id: req.tenant_id, deactivated: true };
  }

  async transitionTenantLifecycle(req: OrgTenantLifecycleRequestV1): Promise<OrgTenantLifecycleResultV1> {
    const r = await this.tenants.transitionTenantStatus({
      tenant_id: req.tenant_id,
      to: req.to,
      actor_id: req.actor_user_id,
      actor_type: 'user',
      source: 'platform_console',
      ...(req.reason_code === null ? {} : { reason_code: req.reason_code }),
      ...(req.reason_text === null ? {} : { reason_text: req.reason_text }),
      ...(req.retention_policy_code === null ? {} : { retention_policy_code: req.retention_policy_code }),
      ...(req.close_at === null ? {} : { close_at: new Date(req.close_at) }),
      request_id: req.request_id,
    });
    return { tenant_id: req.tenant_id, from: r.from, to: r.to, changed: r.changed };
  }

  async setTenantSubdomain(req: OrgTenantSubdomainRequestV1): Promise<OrgTenantSubdomainV1> {
    await this.assertTenantExists(req.tenant_id, req.request_id);
    if (this.subdomains === undefined) throw new AramoError('INTERNAL_ERROR', 'Subdomain service unavailable', 500, { requestId: req.request_id });
    const s = await this.subdomains.setOnce({ tenant_id: req.tenant_id, subdomain: req.subdomain, actor_id: req.actor_user_id, actor_type: 'user', source: 'platform', request_id: req.request_id });
    return { subdomain: s.subdomain, host: s.host, suggestion: s.suggestion, can_set: s.can_set };
  }

  async recordOwnerInviteSent(req: OrgOwnerInviteRecordedRequestV1): Promise<OrgOwnerInviteRecordedV1> {
    await this.assertTenantExists(req.tenant_id, req.request_id);
    await this.tenants.recordOwnerInviteSent({ tenant_id: req.tenant_id, owner_user_id: req.owner_user_id, actor_id: req.actor_user_id, reason: req.reason });
    return { tenant_id: req.tenant_id, recorded: true };
  }

  // ── users / invitations ──

  async createUser(req: OrgUserCreateRequestV1, seatLimit?: SeatLimitPort, links?: PlatformUserSignInLinks): Promise<OrgUserCreatedV1> {
    // The platform pool is the platform sentinel tenant's, and only there may platform-tier roles be granted.
    if ((req.pool === 'platform') !== (req.tenant_id === PLATFORM_TENANT_SENTINEL_ID)) {
      throw new AramoError('VALIDATION_ERROR', 'The user pool does not match the tenant', 400, { requestId: req.request_id, details: { reason: 'pool_tenant_mismatch', field: 'pool' } });
    }
    const role_ids = await this.identity.resolveRoleIdsByKeys(req.role_keys);
    // Sign per-seat pricing (§3.2.4) — a tenant-pool invite with Sign send access needs a free seat.
    const seat_guard = req.pool === 'tenant' && holdsSignSendAccess(req.role_keys) ? seatGuardOf(seatLimit, req.tenant_id) : undefined;
    const created = await this.withCognitoLink(links, { email: req.email, provider_subject: req.provider_subject, request_id: req.request_id }, (user_id) => this.identity.createUserFromInvitation({
      user_id,
      // ROLES-1 PR-1 (§4.2) — the platform tier (platform:tenant:provision) may grant tenant_owner.
      owner_role_authority: 'platform',
      email: req.email,
      display_name: req.display_name,
      provider: 'cognito',
      provider_subject: req.provider_subject,
      tenant_id: req.tenant_id,
      role_keys: req.role_keys,
      role_ids,
      actor_user_id: req.actor_user_id,
      request_id: req.request_id,
      allow_platform_roles: req.pool === 'platform',
      ...(seat_guard === undefined ? {} : { seat_guard }),
    }));
    return { tenant_id: req.tenant_id, user_id: created.user.id, membership_id: created.membership_id };
  }

  async rejectCrossTenantInvitation(req: OrgInvitationRejectCrossTenantRequestV1): Promise<never> {
    // The ownership is classified HERE (never taken from the caller); the audited refusal is written only for
    // an email another tenant owns. Any other state is the same public 409 (details {}), unaudited.
    const ownership = await this.identity.classifyInviteEmailOwnership({ email: req.email, tenant_id: req.tenant_id });
    if (ownership.kind !== 'other_tenant') {
      this.log.warn(`cross-tenant refusal requested but the email is ${ownership.kind} (request ${req.request_id})`);
      throw new AramoError('EMAIL_UNAVAILABLE', 'This email address is not available for invitation', 409, { requestId: req.request_id, details: {} });
    }
    return this.identity.rejectCrossTenantInvitation({
      tenant_id: req.tenant_id,
      actor_user_id: req.actor_user_id,
      request_id: req.request_id,
      tier: 'platform',
      existing: ownership,
      reason: ownership.membership_tenant_ids.length === 0 ? 'existing_user_without_membership' : 'existing_user_owned_by_other_tenant',
    });
  }

  // ── domain claims (Domain-Enforcement P3 §6) ──

  async releaseDomainClaim(req: OrgDomainClaimReleaseRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    await this.assertTenantExists(req.tenant_id, req.request_id);
    await this.domainClaims.release(req.tenant_id, req.actor_user_id, req.reason);
    return this.domainView(req.tenant_id);
  }

  async promoteDomainClaim(req: OrgDomainClaimPromoteRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    await this.assertTenantExists(req.tenant_id, req.request_id);
    await this.domainClaims.promoteWithEvidence(req.tenant_id, req.actor_user_id, req.evidence_ref);
    return this.domainView(req.tenant_id);
  }

  async grantDomainException(req: OrgDomainExceptionGrantRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    await this.assertTenantExists(req.tenant_id, req.request_id);
    await this.domainClaims.grantException(req.tenant_id, req.actor_user_id, req.justification, req.evidence_ref);
    return this.domainView(req.tenant_id);
  }

  async revokeDomainException(req: OrgDomainExceptionRevokeRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    await this.assertTenantExists(req.tenant_id, req.request_id);
    await this.domainClaims.revokeException(req.tenant_id, req.actor_user_id);
    return this.domainView(req.tenant_id);
  }

  private async assertTenantExists(tenant_id: string, requestId: string): Promise<void> {
    if ((await this.tenants.getTenantById(tenant_id)) === null) throw tenantNotFound(tenant_id, requestId);
  }

  private async domainView(tenant_id: string): Promise<OrgDomainClaimOperatorViewV1> {
    const v = await this.domainClaims.operatorView(tenant_id);
    return {
      tenant_id,
      domain_claim:
        v.claim === null
          ? null
          : { domain: v.claim.domain, claim: v.claim.claim, expires_at: v.claim.expires_at === null ? null : v.claim.expires_at.toISOString(), reason: v.claim.reason, exception: v.claim.exception },
      exceptions: v.exceptions.map((e) => ({
        id: e.id,
        domain: e.domain,
        justification: e.justification,
        evidence_ref: e.evidence_ref,
        granted_by_user_id: e.granted_by_user_id,
        granted_at: e.granted_at.toISOString(),
        revoked_by_user_id: e.revoked_by_user_id,
        revoked_at: e.revoked_at === null ? null : e.revoked_at.toISOString(),
      })),
    };
  }
}
