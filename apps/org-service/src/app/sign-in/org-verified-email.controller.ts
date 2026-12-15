import { Body, Controller, Header, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { OrgVerifiedEmailService } from '@aramo/identity';
import {
  ORG_S2S_BODY_DIGEST_PARAM,
  orgS2sBodyDigest,
  orgVerifiedByEmailRequestProblem,
  type OrgVerifiedByEmailRequestV1,
  type OrgVerifiedByEmailV1,
} from '@aramo/org-connections';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 / R-6, S4b part 2 — PO ruling 2026-12-15 (the
// verified-email lookup). Private network only, never proxied by nginx; `aramo-org-s2s-v2`, caller `sign` ONLY
// (ORG_S2S_ROUTE_CALLERS), the body bound by the signed body_sha256 with exact keys { email, request_id }. The
// literal path equals @aramo/org-connections ORG_USERS_VERIFIED_BY_EMAIL_PATH (contract parity needs literals):
//   POST /internal/org/users/verified-by-email   → { match: { user_id, tenant_id } | null }
// A missing digest or a malformed body is 400 VALIDATION_ERROR; a body that does not match its digest 401;
// auth-service unreachable 503 AUTH_SERVICE_UNAVAILABLE.

@Controller('internal/org/users/verified-by-email')
@UseGuards(OrgS2sRequestGuard)
export class OrgVerifiedEmailController {
  constructor(private readonly verified: OrgVerifiedEmailService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async lookup(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgVerifiedByEmailV1> {
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new AramoError('VALIDATION_ERROR', `${ORG_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: ORG_S2S_BODY_DIGEST_PARAM } });
    }
    if (orgS2sBodyDigest(body ?? {}) !== digest) throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
    const p = orgVerifiedByEmailRequestProblem(body);
    if (p !== null) throw new AramoError('VALIDATION_ERROR', `${p} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${p}`, field: p } });
    const r = body as OrgVerifiedByEmailRequestV1;
    return this.verified.verifiedUserByEmail(r.email, r.request_id);
  }
}
