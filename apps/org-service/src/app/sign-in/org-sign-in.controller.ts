import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import { OrgSignInService } from '@aramo/identity';
import {
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_SIGN_IN_CONSUMER_RE,
  ORG_UUID_RE,
  orgActivateAcceptedRequestProblem,
  orgS2sBodyDigest,
  orgSignInEmailProblem,
  orgSignInIdpPolicyRequestProblem,
  orgSignInLinkAttachPolicyRequestProblem,
  orgTenantStatusTransitionRequestProblem,
  type OrgActivateAcceptedRequestV1,
  type OrgActivateAcceptedResultV1,
  type OrgSignInHostV1,
  type OrgSignInIdpDecisionV1,
  type OrgSignInIdpPolicyRequestV1,
  type OrgSignInLinkAttachPolicyRequestV1,
  type OrgSignInLinkAttachPolicyV1,
  type OrgSignInMintV1,
  type OrgSignInTenantsV1,
  type OrgSignInUserV1,
  type OrgTenantStatusTransitionRequestV1,
  type OrgTenantStatusTransitionResultV1,
} from '@aramo/org-connections';

import { OrgS2sRequestGuard, verifiedOrgS2sCaller } from '../microsoft/org-service-request.guard.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 — the sign-in contracts auth-service (the
// compact-token minter) resolves a sign-in through. Private network only, never proxied by nginx;
// authenticated by `aramo-org-s2s-v2` (OrgS2sRequestGuard: every route takes caller `auth` only — the
// @aramo/org-connections ORG_S2S_ROUTE_CALLERS — with method, exact path, query and timestamp signed; each
// command body is bound by the signed body_sha256). The literal paths equal the @aramo/org-connections
// ORG_*_PATH constants (contract parity needs literals). The work is OrgSignInService's (libs/identity):
//   GET  /internal/org/sign-in/users/by-id              { user_id, email, is_active } (404 user_not_found)
//   GET  /internal/org/sign-in/users/by-email           same (404 user_not_found)
//   GET  /internal/org/sign-in/tenants                  the user's active tenants
//   GET  /internal/org/sign-in/mint                     entitlement, then scopes + current authz_version (404 membership_not_found)
//   GET  /internal/org/sign-in/host                     an active tenant's id + pinned provider (404 tenant_not_found)
//   POST /internal/org/sign-in/idp-policy               the provider decision (403 tenant_not_member)
//   POST /internal/org/sign-in/link-attach-policy       proven linking's organization facts (D-7(b) S4b part 2)
//   POST /internal/org/invitations/activate-accepted    accepted memberships → active
//   POST /internal/org/tenants/status/transition        per-caller policy; owner check here (403 / 404)
// A missing digest or malformed parameter / body is 400 VALIDATION_ERROR; a body that does not match its
// digest 401.

const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

function invalid(field: string, requestId: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `${field} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${field}`, field } });
}

function notFound(reason: string, message: string, requestId: string): AramoError {
  return new AramoError('NOT_FOUND', message, 404, { requestId, details: { reason } });
}

function uuid(v: string | undefined, field: string, requestId: string): string {
  if (typeof v !== 'string' || !ORG_UUID_RE.test(v)) throw invalid(field, requestId);
  return v;
}

function signedBody<T>(body: unknown, digest: string | undefined, problem: (v: unknown) => string | null, requestId: string): T {
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new AramoError('VALIDATION_ERROR', `${ORG_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: ORG_S2S_BODY_DIGEST_PARAM } });
  }
  if (orgS2sBodyDigest(body ?? {}) !== digest) throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
  const p = problem(body);
  if (p !== null) throw invalid(p, requestId);
  return body as T;
}

@Controller('internal/org/sign-in/users/by-id')
@UseGuards(OrgS2sRequestGuard)
export class OrgSignInUserByIdController {
  constructor(private readonly signIn: OrgSignInService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('user_id') userId: string | undefined, @RequestId() requestId: string): Promise<OrgSignInUserV1> {
    const r = await this.signIn.userById(uuid(userId, 'user_id', requestId));
    if (r === null) throw notFound('user_not_found', 'No user is on record', requestId);
    return r;
  }
}

@Controller('internal/org/sign-in/users/by-email')
@UseGuards(OrgS2sRequestGuard)
export class OrgSignInUserByEmailController {
  constructor(private readonly signIn: OrgSignInService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('email') email: string | undefined, @RequestId() requestId: string): Promise<OrgSignInUserV1> {
    if (orgSignInEmailProblem(email)) throw invalid('email', requestId);
    const r = await this.signIn.userByEmail(email as string);
    if (r === null) throw notFound('user_not_found', 'No user is on record', requestId);
    return r;
  }
}

@Controller('internal/org/sign-in/tenants')
@UseGuards(OrgS2sRequestGuard)
export class OrgSignInTenantsController {
  constructor(private readonly signIn: OrgSignInService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('user_id') userId: string | undefined, @RequestId() requestId: string): Promise<OrgSignInTenantsV1> {
    return this.signIn.tenantsOfUser(uuid(userId, 'user_id', requestId));
  }
}

@Controller('internal/org/sign-in/mint')
@UseGuards(OrgS2sRequestGuard)
export class OrgSignInMintController {
  constructor(private readonly signIn: OrgSignInService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(
    @Query('tenant_id') tenantId: string | undefined,
    @Query('user_id') userId: string | undefined,
    @Query('consumer') consumer: string | undefined,
    @RequestId() requestId: string,
  ): Promise<OrgSignInMintV1> {
    const tenant_id = uuid(tenantId, 'tenant_id', requestId);
    const user_id = uuid(userId, 'user_id', requestId);
    if (typeof consumer !== 'string' || !ORG_SIGN_IN_CONSUMER_RE.test(consumer)) throw invalid('consumer', requestId);
    const r = await this.signIn.mint({ tenant_id, user_id, consumer });
    if (r === null) throw notFound('membership_not_found', 'No membership of this user in this tenant is on record', requestId);
    return r;
  }
}

@Controller('internal/org/sign-in/host')
@UseGuards(OrgS2sRequestGuard)
export class OrgSignInHostController {
  constructor(private readonly signIn: OrgSignInService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('slug') slug: string | undefined, @RequestId() requestId: string): Promise<OrgSignInHostV1> {
    if (typeof slug !== 'string' || !SLUG_RE.test(slug)) throw invalid('slug', requestId);
    const r = await this.signIn.hostBySlug(slug);
    if (r === null) throw notFound('tenant_not_found', 'No active organization has this address', requestId);
    return r;
  }
}

@Controller('internal/org/sign-in/idp-policy')
@UseGuards(OrgS2sRequestGuard)
export class OrgSignInIdpPolicyController {
  constructor(private readonly signIn: OrgSignInService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async decide(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgSignInIdpDecisionV1> {
    return this.signIn.idpDecision(signedBody<OrgSignInIdpPolicyRequestV1>(body, digest, orgSignInIdpPolicyRequestProblem, requestId), requestId);
  }
}

@Controller('internal/org/sign-in/link-attach-policy')
@UseGuards(OrgS2sRequestGuard)
export class OrgSignInLinkAttachPolicyController {
  constructor(private readonly signIn: OrgSignInService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async facts(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgSignInLinkAttachPolicyV1> {
    return this.signIn.linkAttachPolicy(signedBody<OrgSignInLinkAttachPolicyRequestV1>(body, digest, orgSignInLinkAttachPolicyRequestProblem, requestId));
  }
}

@Controller('internal/org/invitations/activate-accepted')
@UseGuards(OrgS2sRequestGuard)
export class OrgActivateAcceptedController {
  constructor(private readonly signIn: OrgSignInService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async activate(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgActivateAcceptedResultV1> {
    return this.signIn.activateAccepted(signedBody<OrgActivateAcceptedRequestV1>(body, digest, orgActivateAcceptedRequestProblem, requestId));
  }
}

@Controller('internal/org/tenants/status/transition')
@UseGuards(OrgS2sRequestGuard)
export class OrgTenantStatusTransitionController {
  constructor(private readonly signIn: OrgSignInService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async transition(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @Req() req: Request, @RequestId() requestId: string): Promise<OrgTenantStatusTransitionResultV1> {
    const r = signedBody<OrgTenantStatusTransitionRequestV1>(body, digest, orgTenantStatusTransitionRequestProblem, requestId);
    return this.signIn.transitionTenantStatus(verifiedOrgS2sCaller(req), r, requestId);
  }
}

export const ORG_SIGN_IN_CONTROLLERS = [
  OrgSignInUserByIdController,
  OrgSignInUserByEmailController,
  OrgSignInTenantsController,
  OrgSignInMintController,
  OrgSignInHostController,
  OrgSignInIdpPolicyController,
  OrgSignInLinkAttachPolicyController,
  OrgActivateAcceptedController,
  OrgTenantStatusTransitionController,
];
