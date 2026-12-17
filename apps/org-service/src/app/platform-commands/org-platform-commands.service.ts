import { Inject, Injectable, Optional } from '@nestjs/common';
import { OrgPlatformIdentityCommandsService, PLATFORM_USER_SIGN_IN_LINKS, SEAT_LIMIT_PORT, type PlatformUserSignInLinks, type SeatLimitPort } from '@aramo/identity';
import type {
  OrgDomainClaimOperatorViewV1,
  OrgDomainClaimPromoteRequestV1,
  OrgDomainClaimReleaseRequestV1,
  OrgDomainExceptionGrantRequestV1,
  OrgDomainExceptionRevokeRequestV1,
  OrgInvitationRejectCrossTenantRequestV1,
  OrgOwnerInviteRecordedRequestV1,
  OrgOwnerInviteRecordedV1,
  OrgPlatformCommandHandler,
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

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) — org-service's handler of the
// commands platform-admin (caller `platform`) changes organization data through. Each command runs the
// unchanged owner service that platform-admin ran in-process before (TenantService, IdentityService,
// DomainClaimService, TenantSubdomainService), here inside the owner:
//
//   (commercial role change  retired — COMMERCE-OWNER-1 (LOCKED bddec0fe) S4d, D-3: commerce-service commits the
//                            governed ROLE_GRANT / ROLE_REVOKE and calls roles/replace, governed platform mode.)
//   (platform-owner bootstrap retired — COMMERCE-OWNER-1 (LOCKED bddec0fe) S6 (R-13): org-service holds no commerce
//                            schema grant; the one-time D7 bootstrap already ran in production.)
//   the organization commands the identity owner's handler (libs/identity OrgPlatformIdentityCommandsService —
//                            also the in-process binding of platform-admin's gated specs), with org-service's
//                            seat-limit port for users/create.

@Injectable()
export class OrgPlatformCommandsService implements OrgPlatformCommandHandler {
  constructor(
    private readonly identityCommands: OrgPlatformIdentityCommandsService,
    @Optional() @Inject(SEAT_LIMIT_PORT) private readonly seatLimit?: SeatLimitPort,
    // D-7(b) S4b part 2 — the new user's Cognito link is auth-service's (caller org).
    @Optional() @Inject(PLATFORM_USER_SIGN_IN_LINKS) private readonly signInLinks?: PlatformUserSignInLinks,
  ) {}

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
