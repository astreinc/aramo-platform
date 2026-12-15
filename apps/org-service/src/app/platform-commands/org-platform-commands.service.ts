import { Inject, Injectable, Optional } from '@nestjs/common';
import { PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
import { OrgPlatformIdentityCommandsService, PLATFORM_USER_SIGN_IN_LINKS, SEAT_LIMIT_PORT, type PlatformUserSignInLinks, type SeatLimitPort } from '@aramo/identity';
import type {
  OrgCommercialRoleChangeApplyRequestV1,
  OrgCommercialRoleChangeApplyResultV1,
  OrgDomainClaimOperatorViewV1,
  OrgDomainClaimPromoteRequestV1,
  OrgDomainClaimReleaseRequestV1,
  OrgDomainExceptionGrantRequestV1,
  OrgDomainExceptionRevokeRequestV1,
  OrgInvitationRejectCrossTenantRequestV1,
  OrgOwnerInviteRecordedRequestV1,
  OrgOwnerInviteRecordedV1,
  OrgPlatformCommandHandler,
  OrgPlatformOwnerBootstrapRequestV1,
  OrgPlatformOwnerBootstrapResultV1,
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
import {
  CommercialChangeRequestService,
  COMMERCIAL_ORG_DIRECTORY,
  PlatformOwnerBootstrapRefusedError,
  SubscriptionPrismaService,
  runPlatformOwnerBootstrap,
  type CommercialOrgDirectory,
} from '@aramo/subscription';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) — org-service's handler of the
// commands platform-admin (caller `platform`) changes organization data through. Each command runs the
// unchanged owner service that platform-admin ran in-process before (TenantService, IdentityService,
// DomainClaimService, TenantSubdomainService, the CCP role-change apply), here inside the owner:
//
//   commercial role change   PO ruling H2 — CommercialChangeRequestService.applyRoleChange: the WHOLE governed
//                            apply in ONE transaction of org-service's database login (aramo_org_rw reaches both
//                            `subscription` and `identity`): lock + integrity, NC-5 re-check, state change, the
//                            UserTenantMembershipRole insert / delete, the AuthorizationVersion bump, the D9
//                            attestation, the last-effective-platform_owner trigger, the audit event. A refusal
//                            rolls everything back and is answered `applied: false` with its typed reason.
//   platform-owner bootstrap the one-time D7 command (runPlatformOwnerBootstrap), same single transaction.
//   the organization commands the identity owner's handler (libs/identity OrgPlatformIdentityCommandsService —
//                            also the in-process binding of platform-admin's gated specs), with org-service's
//                            seat-limit port for users/create.

@Injectable()
export class OrgPlatformCommandsService implements OrgPlatformCommandHandler {
  constructor(
    private readonly identityCommands: OrgPlatformIdentityCommandsService,
    private readonly changeRequests: CommercialChangeRequestService,
    private readonly subscriptionPrisma: SubscriptionPrismaService,
    @Optional() @Inject(SEAT_LIMIT_PORT) private readonly seatLimit?: SeatLimitPort,
    // D-7(b) S4b part 2 — the new user's Cognito link is auth-service's (caller org).
    @Optional() @Inject(PLATFORM_USER_SIGN_IN_LINKS) private readonly signInLinks?: PlatformUserSignInLinks,
    // D-7(b) R-6 — the bootstrap's identity side: org-service's in-process platform-role port (OrgCommercialDirectoryModule).
    @Optional() @Inject(COMMERCIAL_ORG_DIRECTORY) private readonly org?: CommercialOrgDirectory,
  ) {}

  // ── CCP (PO ruling H2) ──

  async applyCommercialRoleChange(req: OrgCommercialRoleChangeApplyRequestV1): Promise<OrgCommercialRoleChangeApplyResultV1> {
    // The actor's scopes are not part of the apply's authority: the recorded approvals are re-checked against
    // the LIVE roster inside the transaction (NC-5); the actor is only who the audit events name.
    const out = await this.changeRequests.applyRoleChange(
      { user_id: req.actor.user_id, actor_kind: req.actor.actor_kind, scopes: [] },
      req.change_request_id,
      { platform_tenant_id: PLATFORM_TENANT_SENTINEL_ID, correlation_id: req.correlation_id },
    );
    return { change_request_id: req.change_request_id, applied: out.applied, state: out.request.state, reason: out.reason, detail: out.detail };
  }

  async bootstrapPlatformOwner(req: OrgPlatformOwnerBootstrapRequestV1): Promise<OrgPlatformOwnerBootstrapResultV1> {
    try {
      return await runPlatformOwnerBootstrap(this.subscriptionPrisma, this.org?.platformRoles, {
        po_authorization_ref: req.po_authorization_ref,
        human_ref_hash: req.human_ref_hash,
        executed_by: req.executed_by,
        correlation_id: req.correlation_id,
      });
    } catch (err) {
      if (err instanceof PlatformOwnerBootstrapRefusedError) return { outcome: 'REFUSED', refusal: err.refusal, detail: err.detail };
      throw err;
    }
  }

  // ── the organization commands: the identity owner's handler (libs/identity), unchanged rules ──

  provisionTenant(req: OrgTenantProvisionRequestV1): Promise<OrgTenantProvisionResultV1> {
    return this.identityCommands.provisionTenant(req, this.signInLinks);
  }

  deactivateTenant(req: OrgTenantDeactivateRequestV1): Promise<OrgTenantDeactivatedV1> {
    return this.identityCommands.deactivateTenant(req);
  }

  transitionTenantLifecycle(req: OrgTenantLifecycleRequestV1): Promise<OrgTenantLifecycleResultV1> {
    return this.identityCommands.transitionTenantLifecycle(req);
  }

  setTenantSubdomain(req: OrgTenantSubdomainRequestV1): Promise<OrgTenantSubdomainV1> {
    return this.identityCommands.setTenantSubdomain(req);
  }

  recordOwnerInviteSent(req: OrgOwnerInviteRecordedRequestV1): Promise<OrgOwnerInviteRecordedV1> {
    return this.identityCommands.recordOwnerInviteSent(req);
  }

  /** Sign per-seat pricing (§3.2.4) — org-service's seat-limit port (SignSeatLimitAdapter) guards the write. */
  createUser(req: OrgUserCreateRequestV1): Promise<OrgUserCreatedV1> {
    return this.identityCommands.createUser(req, this.seatLimit, this.signInLinks);
  }

  rejectCrossTenantInvitation(req: OrgInvitationRejectCrossTenantRequestV1): Promise<never> {
    return this.identityCommands.rejectCrossTenantInvitation(req);
  }

  releaseDomainClaim(req: OrgDomainClaimReleaseRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    return this.identityCommands.releaseDomainClaim(req);
  }

  promoteDomainClaim(req: OrgDomainClaimPromoteRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    return this.identityCommands.promoteDomainClaim(req);
  }

  grantDomainException(req: OrgDomainExceptionGrantRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    return this.identityCommands.grantDomainException(req);
  }

  revokeDomainException(req: OrgDomainExceptionRevokeRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    return this.identityCommands.revokeDomainException(req);
  }
}
