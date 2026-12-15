import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { OrgSignRetentionReadsService } from '@aramo/identity';
import {
  ORG_S2S_BODY_DIGEST_PARAM,
  orgS2sBodyDigest,
  orgUsersLifecycleRequestProblem,
  type OrgTenantLegalHoldsV1,
  type OrgUsersLifecycleRequestV1,
  type OrgUsersLifecycleV1,
} from '@aramo/org-connections';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — the set-based reads Sign's batch
// jobs make (retention purge, convenience-data retention, talent-erasure hold check). Private network only,
// never proxied by nginx; authenticated by `aramo-org-s2s-v2` (OrgS2sRequestGuard: the route's caller list
// from @aramo/org-connections ORG_S2S_ROUTE_CALLERS — sign; the legal-hold read also ats — method, exact path, query and timestamp
// signed; the lifecycle body is bound by the signed body_sha256). The literal paths equal the
// @aramo/org-connections ORG_*_PATH constants (contract parity needs literals). Answers come from
// OrgSignRetentionReadsService (libs/identity):
//   GET  /internal/org/tenants/legal-holds   callers sign, ats (talent-erasure hold guard, PO ruling 2026-12-15) → { tenant_ids }
//   POST /internal/org/users/lifecycle       caller sign → { as_of, items[{ tenant_id, user_id, tenant_closed, membership_inactive, user_inactive }] }
// A malformed body is 400 VALIDATION_ERROR; a body that does not match its signed digest is 401.

@Controller('internal/org/tenants/legal-holds')
@UseGuards(OrgS2sRequestGuard)
export class OrgTenantLegalHoldsController {
  constructor(private readonly reads: OrgSignRetentionReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(): Promise<OrgTenantLegalHoldsV1> {
    return { tenant_ids: await this.reads.tenantsUnderLegalHold() };
  }
}

@Controller('internal/org/users/lifecycle')
@UseGuards(OrgS2sRequestGuard)
export class OrgUsersLifecycleController {
  constructor(private readonly reads: OrgSignRetentionReadsService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgUsersLifecycleV1> {
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new AramoError('VALIDATION_ERROR', `${ORG_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: ORG_S2S_BODY_DIGEST_PARAM } });
    }
    if (orgS2sBodyDigest(body ?? {}) !== digest) {
      throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
    }
    const problem = orgUsersLifecycleRequestProblem(body);
    if (problem !== null) {
      throw new AramoError('VALIDATION_ERROR', `${problem} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${problem}`, field: problem } });
    }
    const req = body as OrgUsersLifecycleRequestV1;
    return { as_of: req.as_of, items: await this.reads.usersLifecycle({ as_of: new Date(req.as_of), pairs: req.pairs }) };
  }
}

export const ORG_SIGN_RETENTION_READ_CONTROLLERS = [OrgTenantLegalHoldsController, OrgUsersLifecycleController] as const;
