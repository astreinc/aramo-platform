import { Body, Controller, Header, HttpCode, HttpStatus, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import {
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  orgEffectiveAuthorizationRequestProblem,
  orgS2sBodyDigest,
  type OrgEffectiveAuthorizationRequestV1,
  type OrgEffectiveAuthorizationResponseV1,
} from '@aramo/org-connections';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { OrgEffectiveAuthorizationService } from './org-effective-authorization.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — the one authorization endpoint.
//   POST /internal/org/authorization/effective?body_sha256=   callers: ats-service, auth-service,
//        documents-service, platform-admin, sign-service (every JwtAuthGuard resolution, auth-service
//        /session, sign-service token exchanges)
// Private network only, never proxied by nginx; authenticated by `aramo-org-s2s-v2`
// (OrgS2sRequestGuard: caller list, method, exact path, query and timestamp signed; the body is bound by
// the signed body_sha256). The literal path equals @aramo/org-connections ORG_EFFECTIVE_AUTHORIZATION_PATH
// (contract parity needs literals). 200 carries the resolver's answer — ok / stale / unresolvable; a
// request that is not the V1 shape is 400 (the caller treats any non-2xx as unresolvable).
@Controller('internal/org/authorization/effective')
@UseGuards(OrgS2sRequestGuard)
export class OrgEffectiveAuthorizationController {
  constructor(private readonly authorization: OrgEffectiveAuthorizationService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async resolve(
    @Body() body: unknown,
    @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined,
    @Req() req: Request,
    @RequestId() requestId: string,
  ): Promise<OrgEffectiveAuthorizationResponseV1> {
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new AramoError('VALIDATION_ERROR', `${ORG_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: ORG_S2S_BODY_DIGEST_PARAM } });
    }
    if (orgS2sBodyDigest(body ?? {}) !== digest) {
      throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
    }
    const problem = orgEffectiveAuthorizationRequestProblem(body);
    if (problem !== null) {
      throw new AramoError('VALIDATION_ERROR', 'The authorization request is not valid', 400, { requestId, details: { reason: 'invalid_authorization_request', field: problem } });
    }
    const request = body as OrgEffectiveAuthorizationRequestV1;
    // D7B-S1-DV-1 — "resolve at the current version" is sign-service's delegated-grant refresh only.
    // The guard has already verified the declared caller's signature.
    if (request.token_authz_version === null && req.headers[ORG_S2S_CALLER_HEADER] !== 'sign') {
      throw new AramoError('VALIDATION_ERROR', 'The authorization request is not valid', 400, {
        requestId,
        details: { reason: 'invalid_authorization_request', field: 'token_authz_version' },
      });
    }
    return this.authorization.resolve(request);
  }
}
