import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { OrgIdentityReadsService, isRosterCursor } from '@aramo/identity';
import {
  ORG_ACCOUNT_HOLDERS_PAGE_MAX,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_TENANT_USERS_PAGE_MAX,
  ORG_UUID_RE,
  ORG_VISIBILITY_MAX_DEPTH,
  orgS2sBodyDigest,
  orgUsersBatchRequestProblem,
  type OrgAccountHoldersPageV1,
  type OrgMembershipV1,
  type OrgMeV1,
  type OrgTeamsV1,
  type OrgTenantSeatsV1,
  type OrgTenantIdpPolicyV1,
  type OrgTenantUsersPageV1,
  type OrgTenantV1,
  type OrgUsersBatchRequestV1,
  type OrgUserByEmailV1,
  type OrgUsersBatchV1,
  type OrgUserV1,
  type OrgVisibilityV1,
} from '@aramo/org-connections';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — the read contracts. Private network
// only, never proxied by nginx; authenticated by `aramo-org-s2s-v2` (OrgS2sRequestGuard: the route's caller
// list from @aramo/org-connections ORG_S2S_ROUTE_CALLERS, method, exact path, the query — which carries the
// requested tenant — and the timestamp are signed; the batch read's body is bound by the signed
// body_sha256). The literal paths equal the @aramo/org-connections ORG_*_PATH constants (contract parity
// needs literals). Answers come from OrgIdentityReadsService (libs/identity), tenant-scoped:
//   GET  /internal/org/users/by-id          callers ats, sign
//   POST /internal/org/users/batch          callers ats, sign
//   GET  /internal/org/users/by-email       caller sign (DV-4 narrowed per PO ruling 2026-12-15: { user_id, is_active })
//   GET  /internal/org/tenants/by-id        callers ats, sign
//   GET  /internal/org/tenants/by-slug      caller ats
//   GET  /internal/org/memberships          callers ats, sign, documents
//   GET  /internal/org/tenants/users        callers ats, sign
//   GET  /internal/org/tenants/seats        caller sign
//   GET  /internal/org/tenants/idp-policy   caller sign (D-7(b) S3b: the tenant's provider pin)
//   GET  /internal/org/visibility           caller ats
//   GET  /internal/org/teams                caller ats
//   GET  /internal/org/me                   caller ats
//   GET  /internal/org/account-holders      caller commerce (COMMERCE-OWNER-1 S6: the legal-change-notice CLI moved)
// A missing or malformed parameter is 400 VALIDATION_ERROR; nothing on record is 404 NOT_FOUND.

const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL_MAX = 320;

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

function intIn(v: string | undefined, field: string, min: number, max: number, fallback: number, requestId: string): number {
  if (v === undefined) return fallback;
  if (!/^\d{1,6}$/.test(v)) throw invalid(field, requestId);
  const n = Number(v);
  if (n < min || n > max) throw invalid(field, requestId);
  return n;
}

@Controller('internal/org/users/by-id')
@UseGuards(OrgS2sRequestGuard)
export class OrgUserByIdController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @Query('user_id') userId: string | undefined, @RequestId() requestId: string): Promise<OrgUserV1> {
    const r = await this.reads.user({ tenant_id: uuid(tenantId, 'tenant_id', requestId), user_id: uuid(userId, 'user_id', requestId) });
    if (r === null) throw notFound('user_not_found', 'No user of this tenant is on record', requestId);
    return r;
  }
}

@Controller('internal/org/users/batch')
@UseGuards(OrgS2sRequestGuard)
export class OrgUsersBatchController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgUsersBatchV1> {
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new AramoError('VALIDATION_ERROR', `${ORG_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: ORG_S2S_BODY_DIGEST_PARAM } });
    }
    if (orgS2sBodyDigest(body ?? {}) !== digest) {
      throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
    }
    const problem = orgUsersBatchRequestProblem(body);
    if (problem !== null) throw invalid(problem, requestId);
    const req = body as OrgUsersBatchRequestV1;
    return { tenant_id: req.tenant_id, users: await this.reads.users(req) };
  }
}

@Controller('internal/org/users/by-email')
@UseGuards(OrgS2sRequestGuard)
export class OrgUserByEmailController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @Query('email') email: string | undefined, @RequestId() requestId: string): Promise<OrgUserByEmailV1> {
    const tenant_id = uuid(tenantId, 'tenant_id', requestId);
    if (typeof email !== 'string' || email.trim().length === 0 || email.length > EMAIL_MAX || !email.includes('@')) throw invalid('email', requestId);
    const r = await this.reads.userByEmail({ tenant_id, email });
    if (r === null) throw notFound('user_not_found', 'No user is on record for this email', requestId);
    return r;
  }
}

@Controller('internal/org/tenants/by-id')
@UseGuards(OrgS2sRequestGuard)
export class OrgTenantByIdController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgTenantV1> {
    const r = await this.reads.tenant({ tenant_id: uuid(tenantId, 'tenant_id', requestId) });
    if (r === null) throw notFound('tenant_not_found', 'No organization is on record for this tenant', requestId);
    return r;
  }
}

@Controller('internal/org/tenants/by-slug')
@UseGuards(OrgS2sRequestGuard)
export class OrgTenantBySlugController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('slug') slug: string | undefined, @RequestId() requestId: string): Promise<OrgTenantV1> {
    if (typeof slug !== 'string' || !SLUG_RE.test(slug)) throw invalid('slug', requestId);
    const r = await this.reads.tenantBySlug({ slug });
    if (r === null) throw notFound('tenant_not_found', 'No active organization is on record for this address', requestId);
    return r;
  }
}

@Controller('internal/org/memberships')
@UseGuards(OrgS2sRequestGuard)
export class OrgMembershipController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @Query('user_id') userId: string | undefined, @RequestId() requestId: string): Promise<OrgMembershipV1> {
    const r = await this.reads.membership({ tenant_id: uuid(tenantId, 'tenant_id', requestId), user_id: uuid(userId, 'user_id', requestId) });
    if (r === null) throw notFound('membership_not_found', 'The user has no membership in this tenant', requestId);
    return r;
  }
}

@Controller('internal/org/tenants/users')
@UseGuards(OrgS2sRequestGuard)
export class OrgTenantUsersController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(
    @Query('tenant_id') tenantId: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @Query('limit') limit: string | undefined,
    @RequestId() requestId: string,
  ): Promise<OrgTenantUsersPageV1> {
    const tenant_id = uuid(tenantId, 'tenant_id', requestId);
    if (cursor !== undefined && (cursor.length > 64 || !isRosterCursor(cursor))) throw invalid('cursor', requestId);
    return this.reads.tenantUsers({ tenant_id, cursor: cursor ?? null, limit: intIn(limit, 'limit', 1, ORG_TENANT_USERS_PAGE_MAX, ORG_TENANT_USERS_PAGE_MAX, requestId) });
  }
}

@Controller('internal/org/tenants/seats')
@UseGuards(OrgS2sRequestGuard)
export class OrgTenantSeatsController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @Query('product') product: string | undefined, @RequestId() requestId: string): Promise<OrgTenantSeatsV1> {
    const tenant_id = uuid(tenantId, 'tenant_id', requestId);
    if (product !== 'sign') throw invalid('product', requestId);
    return this.reads.seats({ tenant_id, product });
  }
}

@Controller('internal/org/tenants/idp-policy')
@UseGuards(OrgS2sRequestGuard)
export class OrgTenantIdpPolicyController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgTenantIdpPolicyV1> {
    return this.reads.idpPolicy({ tenant_id: uuid(tenantId, 'tenant_id', requestId) });
  }
}

@Controller('internal/org/visibility')
@UseGuards(OrgS2sRequestGuard)
export class OrgVisibilityController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(
    @Query('tenant_id') tenantId: string | undefined,
    @Query('principal_id') principalId: string | undefined,
    @Query('max_depth') maxDepth: string | undefined,
    @RequestId() requestId: string,
  ): Promise<OrgVisibilityV1> {
    return this.reads.visibility({
      tenant_id: uuid(tenantId, 'tenant_id', requestId),
      principal_id: uuid(principalId, 'principal_id', requestId),
      max_depth: intIn(maxDepth, 'max_depth', 1, ORG_VISIBILITY_MAX_DEPTH, 3, requestId),
    });
  }
}

@Controller('internal/org/teams')
@UseGuards(OrgS2sRequestGuard)
export class OrgTeamsController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgTeamsV1> {
    return this.reads.teams({ tenant_id: uuid(tenantId, 'tenant_id', requestId) });
  }
}

@Controller('internal/org/me')
@UseGuards(OrgS2sRequestGuard)
export class OrgMeController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @Query('principal_id') principalId: string | undefined, @RequestId() requestId: string): Promise<OrgMeV1> {
    return this.reads.me({ tenant_id: uuid(tenantId, 'tenant_id', requestId), principal_id: uuid(principalId, 'principal_id', requestId) });
  }
}

@Controller('internal/org/account-holders')
@UseGuards(OrgS2sRequestGuard)
export class OrgAccountHoldersController {
  constructor(private readonly reads: OrgIdentityReadsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(
    @Query('audience') audience: string | undefined,
    @Query('after_user_id') afterUserId: string | undefined,
    @Query('limit') limit: string | undefined,
    @RequestId() requestId: string,
  ): Promise<OrgAccountHoldersPageV1> {
    if (audience !== 'ALL' && audience !== 'PERSONAL') throw invalid('audience', requestId);
    const after = afterUserId === undefined ? null : uuid(afterUserId, 'after_user_id', requestId);
    return this.reads.accountHolders({ audience, after_user_id: after, limit: intIn(limit, 'limit', 1, ORG_ACCOUNT_HOLDERS_PAGE_MAX, ORG_ACCOUNT_HOLDERS_PAGE_MAX, requestId) });
  }
}

export const ORG_IDENTITY_READ_CONTROLLERS = [
  OrgUserByIdController,
  OrgUsersBatchController,
  OrgUserByEmailController,
  OrgTenantByIdController,
  OrgTenantBySlugController,
  OrgMembershipController,
  OrgTenantUsersController,
  OrgTenantSeatsController,
  OrgTenantIdpPolicyController,
  OrgVisibilityController,
  OrgTeamsController,
  OrgMeController,
  OrgAccountHoldersController,
];
