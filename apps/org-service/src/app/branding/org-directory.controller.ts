import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import {
  ORG_S2S_BODY_DIGEST_PARAM,
  orgAuditEventRequestProblem,
  orgS2sBodyDigest,
  type OrgAuditEventRequestV1,
  type OrgAuditEventResponseV1,
  type OrgTenantStatusV1,
  type OrgUserDisplayNameV1,
} from '@aramo/org-connections';

import { OrgS2sRequestGuard, verifiedOrgS2sCaller } from '../microsoft/org-service-request.guard.js';

import { OrgDirectoryService } from './org-directory.service.js';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-9 / D-8 — the private user display
// name, tenant status and organization audit-event operations (the A1-3 organization-branding contract
// family). Private network only, never proxied by nginx; authenticated by `aramo-org-s2s-v2`
// (OrgS2sRequestGuard: method, exact path, the query and the timestamp are signed; the audit write's body
// is bound by the signed body_sha256). The literal paths equal @aramo/org-connections
// ORG_USER_DISPLAY_NAME_PATH / ORG_TENANT_STATUS_PATH / ORG_AUDIT_EVENTS_PATH (contract parity needs literals).
//   GET  /internal/org/users/display-name?user_id=   callers: ats-service (RTR / offer recruiter name),
//                                                     sign-service (Personal workspace label)
//   GET  /internal/org/tenants/status?tenant_id=     caller: documents-service (tenant checks, write freeze)
//   POST /internal/org/audit-events?body_sha256=     callers: documents-service (organization-visible
//                                                     template audit events), ats-service (D-7(b) R-4:
//                                                     contact, tenant-setting, client-ownership events) —
//                                                     each caller only the event types of its own list
//                                                     (ORG_AUDIT_EVENT_TYPES_BY_CALLER_V1, version 2;
//                                                     auth-service's session + link events since D-7(b) S4,
//                                                     tenant-scoped or global)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function invalid(field: string, requestId: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `${field} must be a uuid`, 400, { requestId, details: { reason: `invalid_${field}`, field } });
}

@Controller('internal/org/users/display-name')
@UseGuards(OrgS2sRequestGuard)
export class OrgUserDisplayNameController {
  constructor(private readonly directory: OrgDirectoryService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('user_id') userId: string | undefined, @RequestId() requestId: string): Promise<OrgUserDisplayNameV1> {
    if (typeof userId !== 'string' || !UUID.test(userId)) throw invalid('user_id', requestId);
    const r = await this.directory.displayName(userId);
    if (r === null) throw new AramoError('NOT_FOUND', 'No user is on record', 404, { requestId, details: { reason: 'user_not_found' } });
    return r;
  }
}

@Controller('internal/org/tenants/status')
@UseGuards(OrgS2sRequestGuard)
export class OrgTenantStatusController {
  constructor(private readonly directory: OrgDirectoryService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgTenantStatusV1> {
    if (typeof tenantId !== 'string' || !UUID.test(tenantId)) throw invalid('tenant_id', requestId);
    const r = await this.directory.tenantStatus(tenantId);
    if (r === null) throw new AramoError('NOT_FOUND', 'No organization is on record for this tenant', 404, { requestId, details: { reason: 'tenant_not_found' } });
    return r;
  }
}

@Controller('internal/org/audit-events')
@UseGuards(OrgS2sRequestGuard)
export class OrgAuditEventsController {
  constructor(private readonly directory: OrgDirectoryService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Header('Cache-Control', 'no-store')
  async record(
    @Body() body: unknown,
    @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined,
    @Req() req: Request,
    @RequestId() requestId: string,
  ): Promise<OrgAuditEventResponseV1> {
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new AramoError('VALIDATION_ERROR', `${ORG_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: ORG_S2S_BODY_DIGEST_PARAM } });
    }
    if (orgS2sBodyDigest(body ?? {}) !== digest) {
      throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
    }
    // D-7(b) R-4 — the event type must be on the VERIFIED caller's allowlist (version 2; a global event
    // only for a type on the caller's global list).
    const problem = orgAuditEventRequestProblem(body, verifiedOrgS2sCaller(req));
    if (problem !== null) {
      throw new AramoError('VALIDATION_ERROR', 'The audit event is not one this service may record', 400, { requestId, details: { reason: 'invalid_audit_event', field: problem } });
    }
    return this.directory.recordAudit(body as OrgAuditEventRequestV1, requestId);
  }
}
