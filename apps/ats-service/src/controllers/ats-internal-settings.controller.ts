import { type CanActivate, Controller, type ExecutionContext, Get, Injectable, Logger, Query, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import {
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  type AtsAuditFinancialsResponseV1,
  orgS2sKey,
  orgS2sRefusalStatus,
  orgS2sRouteCallers,
  verifyOrgServiceRequest,
} from '@aramo/org-connections';
import { TenantSettingService } from '@aramo/settings';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-4 — the ONE ATS read the
// organization service makes: is the financials audit enabled for a tenant (the Settings S4
// precondition for the auditor-with-financials role). org-service never reads ATS tables; it calls
// this over the private network with an `aramo-org-s2s-v2` signed request and fails closed.
// /internal/ is never exposed by nginx (no location proxies it).
// Phase 3 Amendment A2-1 (LOCKED) — the route takes ONE caller, `org` (ORG_S2S_ROUTE_CALLERS), verified
// with ORG_TO_ATS_S2S_KEY only: a product key (sign / ats / documents) can never open it (403).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

@Injectable()
export class OrgServiceRequestGuard implements CanActivate {
  private readonly logger = new Logger(OrgServiceRequestGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request & { requestId?: string }>();
    const requestId = req.requestId ?? 'unknown';
    const raw = req.originalUrl ?? req.url;
    const q = raw.indexOf('?');
    const path = q === -1 ? raw : raw.slice(0, q);
    const verdict = verifyOrgServiceRequest({
      method: req.method,
      path,
      rawQuery: q === -1 ? '' : raw.slice(q + 1),
      callerHeader: firstHeader(req.headers[ORG_S2S_CALLER_HEADER]),
      timestampHeader: firstHeader(req.headers[ORG_S2S_TIMESTAMP_HEADER]),
      signatureHeader: firstHeader(req.headers[ORG_S2S_SIGNATURE_HEADER]),
      allowedCallers: orgS2sRouteCallers(path),
      // ats-service verifies only org-service (ORG_TO_ATS_S2S_KEY); it holds no other caller's key here.
      keyFor: (caller) => (caller === 'org' ? orgS2sKey('org') : undefined),
      nowSec: Math.floor(Date.now() / 1000),
    });
    if (verdict.ok) return true;
    this.logger.warn(`refused organization service request ${req.method} ${path}: ${verdict.reason}`);
    const status = orgS2sRefusalStatus(verdict.reason);
    if (status === 503) {
      throw new AramoError('ORG_SERVICE_UNAVAILABLE', 'organization service request authentication is not configured', 503, { requestId });
    }
    if (status === 403) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'this service may not call this route', 403, { requestId, details: { reason: 'caller_not_allowed' } });
    }
    throw new AramoError('AUTH_REQUIRED', 'organization service request signature required', 401, { requestId });
  }
}

// The literal path equals @aramo/org-connections ATS_AUDIT_FINANCIALS_PATH (contract parity needs a literal).
@Controller('internal/ats/settings/audit-financials')
@UseGuards(OrgServiceRequestGuard)
export class AtsInternalSettingsController {
  constructor(private readonly settings: TenantSettingService) {}

  @Get()
  async auditFinancials(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<AtsAuditFinancialsResponseV1> {
    if (tenantId === undefined || !UUID.test(tenantId)) {
      throw new AramoError('VALIDATION_ERROR', 'tenant_id is required', 400, { requestId, details: { reason: 'invalid_tenant_id' } });
    }
    return { enabled: await this.settings.get(tenantId, 'audit.financials_enabled') };
  }
}
