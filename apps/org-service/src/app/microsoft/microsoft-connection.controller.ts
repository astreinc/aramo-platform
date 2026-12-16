import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';
import type {
  OrgMicrosoftConnectResponseV1,
  OrgMicrosoftDisconnectResponseV1,
  OrgMicrosoftRemoveSiteResponseV1,
  OrgMicrosoftSiteSignInResponseV1,
  OrgMicrosoftStatusResponseV1,
} from '@aramo/org-connections';

import { OrgMicrosoftConnectionService } from './microsoft-connection.service.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-1 / R-3 / R-6 — the tenant-facing
// Microsoft 365 API (literal path = @aramo/org-connections ORG_MICROSOFT_BASE_PATH; contract parity
// needs a literal). Reached through nginx on the organization's Aramo address and on the Sign host.
//
// Guard chain (the identity tenant-admin pattern): JwtAuthGuard, EntitlementGuard, RolesGuard;
// RequireCapability('core'). Consumers: `org` (Org Home) or `sign` (Sign Settings) only. Status is
// readable by any member (can_manage = holds tenant:admin:integrations); every write needs
// tenant:admin:integrations. BUSINESS only and the ORG_MICROSOFT_ENABLED switch are decided by the
// service. The tenant is ALWAYS the caller's own (authContext.tenant_id).
//
//   GET    /v1/org/microsoft                    status
//   POST   /v1/org/microsoft/connect            → admin consent URL
//   PATCH  /v1/org/microsoft/products           → status after the change
//   POST   /v1/org/microsoft/sites              → one-time delegated sign-in URL (grant)
//   DELETE /v1/org/microsoft/sites/:site_id     → revoked in Aramo + sign-in URL (removal)
//   POST   /v1/org/microsoft/disconnect         → REVOKED

const CONSUMERS = new Set(['org', 'sign']);

function requireConsumer(auth: AuthContextType, requestId: string): void {
  if (!CONSUMERS.has(auth.consumer_type)) {
    throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Microsoft 365 is managed from Org Home or Sign Settings.', 403, { requestId, details: { reason: 'consumer_not_allowed' } });
  }
}

@Controller('v1/org/microsoft')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class OrgMicrosoftConnectionController {
  constructor(private readonly service: OrgMicrosoftConnectionService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async status(@AuthContext() auth: AuthContextType, @RequestId() requestId: string): Promise<OrgMicrosoftStatusResponseV1> {
    requireConsumer(auth, requestId);
    return this.service.status(auth, requestId);
  }

  @Post('connect')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:integrations')
  async connect(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Req() req: Request): Promise<OrgMicrosoftConnectResponseV1> {
    requireConsumer(auth, requestId);
    return this.service.connect(auth, req.hostname, requestId);
  }

  @Patch('products')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:integrations')
  async products(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Body() body: unknown): Promise<OrgMicrosoftStatusResponseV1> {
    requireConsumer(auth, requestId);
    return this.service.setProducts(auth, body, requestId);
  }

  @Post('sites')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:integrations')
  async addSite(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Body() body: unknown, @Req() req: Request): Promise<OrgMicrosoftSiteSignInResponseV1> {
    requireConsumer(auth, requestId);
    return this.service.addSite(auth, body, req.hostname, requestId);
  }

  @Delete('sites/:site_id')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:integrations')
  async removeSite(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('site_id') siteId: string, @Req() req: Request): Promise<OrgMicrosoftRemoveSiteResponseV1> {
    requireConsumer(auth, requestId);
    return this.service.removeSite(auth, siteId, req.hostname, requestId);
  }

  @Post('disconnect')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:integrations')
  async disconnect(@AuthContext() auth: AuthContextType, @RequestId() requestId: string): Promise<OrgMicrosoftDisconnectResponseV1> {
    requireConsumer(auth, requestId);
    return this.service.disconnect(auth, requestId);
  }
}
