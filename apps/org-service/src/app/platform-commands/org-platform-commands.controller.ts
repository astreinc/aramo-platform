import { Body, Controller, Header, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import {
  ORG_S2S_BODY_DIGEST_PARAM,
  orgCommercialRoleChangeApplyRequestProblem,
  orgDomainCommandRequestProblem,
  orgInvitationRejectCrossTenantRequestProblem,
  orgOwnerInviteRecordedRequestProblem,
  orgPlatformOwnerBootstrapRequestProblem,
  orgS2sBodyDigest,
  orgTenantDeactivateRequestProblem,
  orgTenantLifecycleRequestProblem,
  orgTenantProvisionRequestProblem,
  orgTenantSubdomainRequestProblem,
  orgUserCreateRequestProblem,
  type OrgCommercialRoleChangeApplyRequestV1,
  type OrgCommercialRoleChangeApplyResultV1,
  type OrgDomainClaimOperatorViewV1,
  type OrgDomainClaimPromoteRequestV1,
  type OrgDomainClaimReleaseRequestV1,
  type OrgDomainExceptionGrantRequestV1,
  type OrgDomainExceptionRevokeRequestV1,
  type OrgInvitationRejectCrossTenantRequestV1,
  type OrgOwnerInviteRecordedRequestV1,
  type OrgOwnerInviteRecordedV1,
  type OrgPlatformOwnerBootstrapRequestV1,
  type OrgPlatformOwnerBootstrapResultV1,
  type OrgTenantDeactivatedV1,
  type OrgTenantDeactivateRequestV1,
  type OrgTenantLifecycleRequestV1,
  type OrgTenantLifecycleResultV1,
  type OrgTenantProvisionRequestV1,
  type OrgTenantProvisionResultV1,
  type OrgTenantSubdomainRequestV1,
  type OrgTenantSubdomainV1,
  type OrgUserCreatedV1,
  type OrgUserCreateRequestV1,
} from '@aramo/org-connections';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { OrgPlatformCommandsService } from './org-platform-commands.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) — the organization commands of the
// operator console (caller platform) and the CCP bootstrap CLI. Private network only, never proxied by nginx;
// authenticated by `aramo-org-s2s-v2` (OrgS2sRequestGuard: the route's caller list from @aramo/org-connections
// ORG_S2S_ROUTE_CALLERS — `platform` only — method, exact path, query and timestamp signed); every body is bound by
// the signed body_sha256 and shape-checked. The literal paths equal the ORG_*_PATH constants of
// platform-commands-contract.ts (contract parity needs literals). The work is OrgPlatformCommandsService's.
// A missing digest or a malformed body is 400 VALIDATION_ERROR; a body that does not match its digest 401; the
// owner services' own refusals (400 / 403 / 404 / 409 / 422) unchanged.

/** The signed body: digest present, the body matches it, then the shape check. */
function signedBody<T>(body: unknown, digest: string | undefined, problem: (v: unknown) => string | null, requestId: string): T {
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new AramoError('VALIDATION_ERROR', `${ORG_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: ORG_S2S_BODY_DIGEST_PARAM } });
  }
  if (orgS2sBodyDigest(body ?? {}) !== digest) throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
  const p = problem(body);
  if (p !== null) throw new AramoError('VALIDATION_ERROR', `${p} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${p}`, field: p } });
  return body as T;
}

@Controller('internal/org')
@UseGuards(OrgS2sRequestGuard)
export class OrgPlatformCommandsController {
  constructor(private readonly commands: OrgPlatformCommandsService) {}

  @Post('commercial/role-change/apply')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  applyRoleChange(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgCommercialRoleChangeApplyResultV1> {
    return this.commands.applyCommercialRoleChange(signedBody<OrgCommercialRoleChangeApplyRequestV1>(body, digest, orgCommercialRoleChangeApplyRequestProblem, requestId));
  }

  @Post('commercial/platform-owner-bootstrap')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  bootstrap(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformOwnerBootstrapResultV1> {
    return this.commands.bootstrapPlatformOwner(signedBody<OrgPlatformOwnerBootstrapRequestV1>(body, digest, orgPlatformOwnerBootstrapRequestProblem, requestId));
  }

  @Post('tenants/provision')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  provision(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgTenantProvisionResultV1> {
    return this.commands.provisionTenant(signedBody<OrgTenantProvisionRequestV1>(body, digest, orgTenantProvisionRequestProblem, requestId));
  }

  @Post('tenants/deactivate')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  deactivate(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgTenantDeactivatedV1> {
    return this.commands.deactivateTenant(signedBody<OrgTenantDeactivateRequestV1>(body, digest, orgTenantDeactivateRequestProblem, requestId));
  }

  @Post('tenants/lifecycle')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  lifecycle(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgTenantLifecycleResultV1> {
    return this.commands.transitionTenantLifecycle(signedBody<OrgTenantLifecycleRequestV1>(body, digest, orgTenantLifecycleRequestProblem, requestId));
  }

  @Post('tenants/subdomain')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  subdomain(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgTenantSubdomainV1> {
    return this.commands.setTenantSubdomain(signedBody<OrgTenantSubdomainRequestV1>(body, digest, orgTenantSubdomainRequestProblem, requestId));
  }

  @Post('tenants/owner-invite-recorded')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  ownerInviteRecorded(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgOwnerInviteRecordedV1> {
    return this.commands.recordOwnerInviteSent(signedBody<OrgOwnerInviteRecordedRequestV1>(body, digest, orgOwnerInviteRecordedRequestProblem, requestId));
  }

  @Post('users/create')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  createUser(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgUserCreatedV1> {
    return this.commands.createUser(signedBody<OrgUserCreateRequestV1>(body, digest, orgUserCreateRequestProblem, requestId));
  }

  @Post('invitations/reject-cross-tenant')
  @HttpCode(HttpStatus.CONFLICT)
  @Header('Cache-Control', 'no-store')
  rejectCrossTenant(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<never> {
    return this.commands.rejectCrossTenantInvitation(signedBody<OrgInvitationRejectCrossTenantRequestV1>(body, digest, orgInvitationRejectCrossTenantRequestProblem, requestId));
  }

  @Post('domain-claims/release')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  release(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgDomainClaimOperatorViewV1> {
    return this.commands.releaseDomainClaim(signedBody<OrgDomainClaimReleaseRequestV1>(body, digest, (v) => orgDomainCommandRequestProblem('release', v), requestId));
  }

  @Post('domain-claims/promote')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  promote(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgDomainClaimOperatorViewV1> {
    return this.commands.promoteDomainClaim(signedBody<OrgDomainClaimPromoteRequestV1>(body, digest, (v) => orgDomainCommandRequestProblem('promote', v), requestId));
  }

  @Post('domain-claims/exception/grant')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  grantException(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgDomainClaimOperatorViewV1> {
    return this.commands.grantDomainException(signedBody<OrgDomainExceptionGrantRequestV1>(body, digest, (v) => orgDomainCommandRequestProblem('grant', v), requestId));
  }

  @Post('domain-claims/exception/revoke')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  revokeException(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgDomainClaimOperatorViewV1> {
    return this.commands.revokeDomainException(signedBody<OrgDomainExceptionRevokeRequestV1>(body, digest, (v) => orgDomainCommandRequestProblem('revoke', v), requestId));
  }
}
