import { Controller, Get, Header, HttpCode, HttpStatus, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import type { OrgTenantBrandingV1 } from '@aramo/org-connections';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { OrgTenantBrandingService } from './org-tenant-branding.service.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 — the private
// organization-branding read: GET /internal/org/tenants/branding?tenant_id=<uuid> (literal =
// ORG_TENANT_BRANDING_PATH), private network only, never proxied by nginx. Authenticated by
// `aramo-org-s2s-v1` (OrgS2sRequestGuard: method, exact path, the tenant_id query and the timestamp
// are signed, so a captured request cannot be re-targeted to another tenant). Callers: ats-service
// (RTR organization name and letterhead), sign-service (Documents Amendment A2-5: Sign's own template
// fill-in — organization values, letterhead name, the Personal label) and documents-service (tenant logo capture at authoring and
// its previews). 404 NOT_FOUND (details.reason tenant_not_found) when the tenant is unknown.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('internal/org/tenants/branding')
@UseGuards(OrgS2sRequestGuard)
export class OrgTenantBrandingController {
  constructor(private readonly branding: OrgTenantBrandingService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgTenantBrandingV1> {
    if (typeof tenantId !== 'string' || !UUID.test(tenantId)) {
      throw new AramoError('VALIDATION_ERROR', 'tenant_id must be a uuid', 400, { requestId, details: { reason: 'invalid_tenant_id', field: 'tenant_id' } });
    }
    const b = await this.branding.forTenant(tenantId);
    if (b === null) {
      throw new AramoError('NOT_FOUND', 'No organization is on record for this tenant', 404, { requestId, details: { reason: 'tenant_not_found' } });
    }
    return b;
  }
}
