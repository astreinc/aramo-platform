import { Controller, Get, Header, HttpCode, HttpStatus, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import type { OrgMicrosoftConnectionV1 } from '@aramo/org-connections';

import { OrgMicrosoftConnectionService } from './microsoft-connection.service.js';
import { OrgS2sRequestGuard } from './org-service-request.guard.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-2 (D-2 (a)) — Sign reads
// the organization's Microsoft 365 connection from org-service, never from org_integration:
//   GET /internal/org/microsoft/connection?tenant_id=<uuid>   (literal = ORG_MICROSOFT_CONNECTION_PATH)
// Private network only, never proxied by nginx. Authenticated by `aramo-org-s2s-v2` (OrgS2sRequestGuard;
// ORG_S2S_ROUTE_CALLERS lists `sign` only, so another product's key is refused 403). Answers
// OrgMicrosoftConnectionV1 (unchanged, version-pinned), or 404 NOT_FOUND details.reason not_connected
// when the tenant has no connection (Sign maps it to null, exactly as the in-process port did).
// No caching on either side: every read is live. Pact consumer `sign-org-microsoft-connection`.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('internal/org/microsoft/connection')
@UseGuards(OrgS2sRequestGuard)
export class OrgMicrosoftInternalConnectionController {
  constructor(private readonly service: OrgMicrosoftConnectionService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async read(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<OrgMicrosoftConnectionV1> {
    if (typeof tenantId !== 'string' || !UUID.test(tenantId)) {
      throw new AramoError('VALIDATION_ERROR', 'tenant_id must be a uuid', 400, { requestId, details: { reason: 'invalid_tenant_id', field: 'tenant_id' } });
    }
    return this.service.connectionForProduct(tenantId, requestId);
  }
}
