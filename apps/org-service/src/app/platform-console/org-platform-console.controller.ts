import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { OrgPlatformConsoleReadsService } from '@aramo/identity';
import {
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_UUID_RE,
  orgPlatformInvitePrecheckRequestProblem,
  orgPlatformOperatorsRequestProblem,
  orgPlatformPersonalInviteIssueRequestProblem,
  orgPlatformPersonalReviewEvidenceRequestProblem,
  orgPlatformProvisionPrecheckRequestProblem,
  orgPlatformTenantsBatchRequestProblem,
  orgPlatformUsersBatchRequestProblem,
  orgS2sBodyDigest,
  type OrgDomainClaimOperatorViewV1,
  type OrgPlatformDashboardV1,
  type OrgPlatformInvitePrecheckRequestV1,
  type OrgPlatformInvitePrecheckV1,
  type OrgPlatformMeV1,
  type OrgPlatformOperatorsRequestV1,
  type OrgPlatformOperatorsV1,
  type OrgPlatformOwnerInviteV1,
  type OrgPlatformPersonalInviteIssueRequestV1,
  type OrgPlatformPersonalInviteV1,
  type OrgPlatformPersonalReviewEvidenceRequestV1,
  type OrgPlatformPersonalReviewEvidenceV1,
  type OrgPlatformProvisionPrecheckRequestV1,
  type OrgPlatformProvisionPrecheckV1,
  type OrgPlatformTenantAuditV1,
  type OrgPlatformTenantDetailV1,
  type OrgPlatformTenantListV1,
  type OrgPlatformTenantsBatchRequestV1,
  type OrgPlatformTenantsBatchV1,
  type OrgPlatformUsersBatchRequestV1,
  type OrgPlatformUsersBatchV1,
} from '@aramo/org-connections';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-4 + D-7 (a) — the operator console's reads of
// organization data (and the Personal pilot invite command). Private network only, never proxied by nginx;
// authenticated by `aramo-org-s2s-v2` (OrgS2sRequestGuard: the route's caller list from @aramo/org-connections
// ORG_S2S_ROUTE_CALLERS — `platform` ONLY — method, exact path, query and timestamp signed); every POST body is bound by
// the signed body_sha256 and shape-checked (exact keys). The literal paths equal the ORG_PLATFORM_*_PATH constants of
// platform-console-contract.ts (contract parity needs literals). The answers are OrgPlatformConsoleReadsService's
// (libs/identity). A missing digest or a malformed parameter / body is 400 VALIDATION_ERROR; a body that does not match
// its digest 401; nothing on record 404 NOT_FOUND; the owner services' own refusals (400 / 404 / 409 / 422) unchanged.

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

/** The signed body: digest present, the body matches it, then the exact-key shape check. */
function signedBody<T>(body: unknown, digest: string | undefined, problem: (v: unknown) => string | null, requestId: string): T {
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new AramoError('VALIDATION_ERROR', `${ORG_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: ORG_S2S_BODY_DIGEST_PARAM } });
  }
  if (orgS2sBodyDigest(body ?? {}) !== digest) throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
  const p = problem(body);
  if (p !== null) throw invalid(p, requestId);
  return body as T;
}

@Controller('internal/org/platform')
@UseGuards(OrgS2sRequestGuard)
export class OrgPlatformConsoleController {
  constructor(private readonly reads: OrgPlatformConsoleReadsService) {}

  @Get('me')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async me(@Query('tenant_id') tenantId: string | undefined, @Query('user_id') userId: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformMeV1> {
    const r = await this.reads.me({ tenant_id: uuid(tenantId, 'tenant_id', requestId), user_id: uuid(userId, 'user_id', requestId) });
    if (r === null) throw notFound('membership_not_found', 'Membership not found', requestId);
    return r;
  }

  @Get('tenants')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async tenants(@Query('status') status: string | undefined, @Query('q') q: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformTenantListV1> {
    if (status !== undefined && (typeof status !== 'string' || status.length > 200)) throw invalid('status', requestId);
    if (q !== undefined && (typeof q !== 'string' || q.length > 200)) throw invalid('q', requestId);
    return this.reads.tenants({ status, q });
  }

  @Get('dashboard')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  dashboard(): Promise<OrgPlatformDashboardV1> {
    return this.reads.dashboard();
  }

  @Get('tenants/detail')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async tenantDetail(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformTenantDetailV1> {
    const r = await this.reads.tenantDetail({ tenant_id: uuid(tenantId, 'tenant_id', requestId) });
    if (r === null) throw notFound('tenant_not_found', 'Tenant not found', requestId);
    return r;
  }

  @Get('tenants/audit')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async tenantAudit(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformTenantAuditV1> {
    const r = await this.reads.tenantAudit({ tenant_id: uuid(tenantId, 'tenant_id', requestId) });
    if (r === null) throw notFound('tenant_not_found', 'Tenant not found', requestId);
    return r;
  }

  @Get('tenants/domain')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async tenantDomain(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgDomainClaimOperatorViewV1> {
    const r = await this.reads.tenantDomain({ tenant_id: uuid(tenantId, 'tenant_id', requestId) });
    if (r === null) throw notFound('tenant_not_found', 'Tenant not found', requestId);
    return r;
  }

  @Get('tenants/owner-invite')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async ownerInvite(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformOwnerInviteV1> {
    const r = await this.reads.ownerInvite({ tenant_id: uuid(tenantId, 'tenant_id', requestId) });
    if (r === null) throw notFound('tenant_not_found', 'Tenant not found', requestId);
    return r;
  }

  @Post('tenants/batch')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async tenantsBatch(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformTenantsBatchV1> {
    return this.reads.tenantsBatch(signedBody<OrgPlatformTenantsBatchRequestV1>(body, digest, orgPlatformTenantsBatchRequestProblem, requestId));
  }

  @Post('users/batch')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async usersBatch(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformUsersBatchV1> {
    return this.reads.usersBatch(signedBody<OrgPlatformUsersBatchRequestV1>(body, digest, orgPlatformUsersBatchRequestProblem, requestId));
  }

  @Post('operators')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async operators(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformOperatorsV1> {
    return this.reads.operators(signedBody<OrgPlatformOperatorsRequestV1>(body, digest, orgPlatformOperatorsRequestProblem, requestId));
  }

  @Post('provision-precheck')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async provisionPrecheck(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformProvisionPrecheckV1> {
    return this.reads.provisionPrecheck(signedBody<OrgPlatformProvisionPrecheckRequestV1>(body, digest, orgPlatformProvisionPrecheckRequestProblem, requestId));
  }

  @Post('invite-precheck')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async invitePrecheck(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformInvitePrecheckV1> {
    return this.reads.invitePrecheck(signedBody<OrgPlatformInvitePrecheckRequestV1>(body, digest, orgPlatformInvitePrecheckRequestProblem, requestId));
  }

  @Post('personal/review-evidence')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async personalReviewEvidence(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformPersonalReviewEvidenceV1> {
    return this.reads.personalReviewEvidence(signedBody<OrgPlatformPersonalReviewEvidenceRequestV1>(body, digest, orgPlatformPersonalReviewEvidenceRequestProblem, requestId));
  }

  @Post('personal/invites/issue')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async issuePersonalInvite(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgPlatformPersonalInviteV1> {
    return this.reads.issuePersonalInvite(signedBody<OrgPlatformPersonalInviteIssueRequestV1>(body, digest, orgPlatformPersonalInviteIssueRequestProblem, requestId));
  }
}
