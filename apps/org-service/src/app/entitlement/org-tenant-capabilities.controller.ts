import { Controller, Get, Header, HttpCode, HttpStatus, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { EntitlementRepository } from '@aramo/entitlement';
import { ORG_UUID_RE, type OrgTenantCapabilitiesV1 } from '@aramo/org-connections';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + D-4 — PO ruling 2026-12-15 (replaces typed
// divergence SU-DV-1). The tenant-level plan check of an Aramo Sign API / MCP token (a token has no user, so the
// R-1 per-request resolver does not fit). Private network only, never proxied by nginx; `aramo-org-s2s-v2`, caller
// `sign` ONLY (ORG_S2S_ROUTE_CALLERS), the tenant_id in the signed query. The literal path equals
// @aramo/org-connections ORG_TENANT_CAPABILITIES_PATH (contract parity needs literals):
//   GET /internal/org/tenants/capabilities?tenant_id=   → { tenant_id, capabilities }
// org-service reads the entitlement store in-process (as its R-1 endpoint does for consumer sign, D-4), with the
// exact semantics of the former sign-service read: EntitlementRepository.getCapabilities — the tenant's rows with
// revoked_at null, the known capabilities only. Never cached (Cache-Control no-store). A missing or malformed
// tenant_id is 400 VALIDATION_ERROR.

@Controller('internal/org/tenants/capabilities')
@UseGuards(OrgS2sRequestGuard)
export class OrgTenantCapabilitiesController {
  constructor(private readonly entitlements: EntitlementRepository) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgTenantCapabilitiesV1> {
    if (typeof tenantId !== 'string' || !ORG_UUID_RE.test(tenantId)) {
      throw new AramoError('VALIDATION_ERROR', 'tenant_id is missing or not valid', 400, { requestId, details: { reason: 'invalid_tenant_id', field: 'tenant_id' } });
    }
    const caps = await this.entitlements.getCapabilities(tenantId);
    return { tenant_id: tenantId, capabilities: [...caps].sort() };
  }
}
