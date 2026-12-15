import { Body, Controller, Get, Header, HttpCode, HttpStatus, Inject, Optional, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import { OrgIdentityCommandsService, SEAT_LIMIT_PORT, type SeatLimitPort } from '@aramo/identity';
import {
  ORG_COMMAND_UUID_RE,
  ORG_S2S_BODY_DIGEST_PARAM,
  orgBillingRegionLockRequestProblem,
  orgRolesReplaceRequestProblem,
  orgS2sBodyDigest,
  orgSignCustomRoleRequestProblem,
  type OrgBillingRegionLockRequestV1,
  type OrgBillingRegionLockResultV1,
  type OrgRolesReplaceRequestV1,
  type OrgRolesReplaceResultV1,
  type OrgSignCustomRoleAssignedV1,
  type OrgSignCustomRoleCreateRequestV1,
  type OrgSignCustomRoleDeletedV1,
  type OrgSignCustomRoleDeleteRequestV1,
  type OrgSignCustomRoleMemberRequestV1,
  type OrgSignCustomRoleMembersV1,
  type OrgSignCustomRoleResultV1,
  type OrgSignCustomRolesV1,
  type OrgSignCustomRoleUnassignedV1,
  type OrgSignCustomRoleUpdateRequestV1,
} from '@aramo/org-connections';

import { OrgS2sRequestGuard, verifiedOrgS2sCaller } from '../microsoft/org-service-request.guard.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 — the organization command contracts.
// Private network only, never proxied by nginx; authenticated by `aramo-org-s2s-v2` (OrgS2sRequestGuard:
// the route's caller list from @aramo/org-connections ORG_S2S_ROUTE_CALLERS, method, exact path, query and
// timestamp signed; every command body is bound by the signed body_sha256 and carries the tenant). The
// literal paths equal the @aramo/org-connections ORG_*_PATH constants (contract parity needs literals).
// The work is OrgIdentityCommandsService's (libs/identity), with the VERIFIED caller passed in:
//   POST /internal/org/roles/replace                  callers sign, platform (per-caller change policy)
//   GET  /internal/org/sign-custom-roles              caller sign
//   GET  /internal/org/sign-custom-roles/members      caller sign
//   POST /internal/org/sign-custom-roles/create       caller sign
//   POST /internal/org/sign-custom-roles/update       caller sign
//   POST /internal/org/sign-custom-roles/delete       caller sign
//   POST /internal/org/sign-custom-roles/assign       caller sign
//   POST /internal/org/sign-custom-roles/unassign     caller sign
//   POST /internal/org/tenants/billing-region/lock    caller sign (per-caller region policy)
// A missing digest or a malformed body is 400 VALIDATION_ERROR; a body that does not match its digest
// 401; a change the caller's policy does not allow 403; nothing on record 404; the custom-role rules'
// own refusals (400 / 403 scope_exceeds_actor / 404 / 409) unchanged.

function invalid(field: string, requestId: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `${field} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${field}`, field } });
}

/** The signed body: digest present, the body matches it, then the shape check. */
function signedBody<T>(body: unknown, digest: string | undefined, problem: (v: unknown) => string | null, requestId: string): T {
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new AramoError('VALIDATION_ERROR', `${ORG_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: ORG_S2S_BODY_DIGEST_PARAM } });
  }
  if (orgS2sBodyDigest(body ?? {}) !== digest) throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
  const p = problem(body);
  if (p !== null) throw invalid(p, requestId);
  return body as T;
}

function tenantOf(v: string | undefined, requestId: string): string {
  if (typeof v !== 'string' || !ORG_COMMAND_UUID_RE.test(v)) throw invalid('tenant_id', requestId);
  return v;
}

@Controller('internal/org/roles/replace')
@UseGuards(OrgS2sRequestGuard)
export class OrgRolesReplaceController {
  constructor(
    private readonly commands: OrgIdentityCommandsService,
    // D-7(b) S3b — the Sign seat limit a `seat_guard` policy (platform's operator invite) applies.
    @Optional() @Inject(SEAT_LIMIT_PORT) private readonly seatLimit?: SeatLimitPort,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async replace(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @Req() req: Request, @RequestId() requestId: string): Promise<OrgRolesReplaceResultV1> {
    const r = signedBody<OrgRolesReplaceRequestV1>(body, digest, orgRolesReplaceRequestProblem, requestId);
    return this.commands.replaceRoles(verifiedOrgS2sCaller(req), r, this.seatLimit);
  }
}

@Controller('internal/org/sign-custom-roles')
@UseGuards(OrgS2sRequestGuard)
export class OrgSignCustomRolesController {
  constructor(private readonly commands: OrgIdentityCommandsService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async list(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgSignCustomRolesV1> {
    return this.commands.signCustomRoles({ tenant_id: tenantOf(tenantId, requestId) });
  }

  @Get('members')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async members(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgSignCustomRoleMembersV1> {
    return this.commands.signCustomRoleMembers({ tenant_id: tenantOf(tenantId, requestId) });
  }

  @Post('create')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async create(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgSignCustomRoleResultV1> {
    return this.commands.createSignCustomRole(signedBody<OrgSignCustomRoleCreateRequestV1>(body, digest, (v) => orgSignCustomRoleRequestProblem('create', v), requestId));
  }

  @Post('update')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async update(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgSignCustomRoleResultV1> {
    return this.commands.updateSignCustomRole(signedBody<OrgSignCustomRoleUpdateRequestV1>(body, digest, (v) => orgSignCustomRoleRequestProblem('update', v), requestId));
  }

  @Post('delete')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async remove(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgSignCustomRoleDeletedV1> {
    return this.commands.deleteSignCustomRole(signedBody<OrgSignCustomRoleDeleteRequestV1>(body, digest, (v) => orgSignCustomRoleRequestProblem('delete', v), requestId));
  }

  @Post('assign')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async assign(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgSignCustomRoleAssignedV1> {
    return this.commands.assignSignCustomRole(signedBody<OrgSignCustomRoleMemberRequestV1>(body, digest, (v) => orgSignCustomRoleRequestProblem('assign', v), requestId));
  }

  @Post('unassign')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async unassign(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgSignCustomRoleUnassignedV1> {
    return this.commands.unassignSignCustomRole(signedBody<OrgSignCustomRoleMemberRequestV1>(body, digest, (v) => orgSignCustomRoleRequestProblem('unassign', v), requestId));
  }
}

@Controller('internal/org/tenants/billing-region')
@UseGuards(OrgS2sRequestGuard)
export class OrgBillingRegionLockController {
  constructor(private readonly commands: OrgIdentityCommandsService) {}

  @Post('lock')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async lock(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @Req() req: Request, @RequestId() requestId: string): Promise<OrgBillingRegionLockResultV1> {
    const r = signedBody<OrgBillingRegionLockRequestV1>(body, digest, orgBillingRegionLockRequestProblem, requestId);
    return this.commands.lockBillingRegion(verifiedOrgS2sCaller(req), r);
  }
}

export const ORG_IDENTITY_COMMAND_CONTROLLERS = [OrgRolesReplaceController, OrgSignCustomRolesController, OrgBillingRegionLockController];
