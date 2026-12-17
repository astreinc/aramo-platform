import { Body, Controller, Get, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';

import { TenantSubdomainService, type SubdomainAvailability, type SubdomainStatus } from './tenant-subdomain.service.js';

// SUBDOMAIN-1 (LOCKED) S-3 — the organization's own Aramo address.
//
// Guard chain = the tenant-admin pattern (TenantProfileController /
// DomainVerificationController): JwtAuthGuard, EntitlementGuard, RolesGuard;
// @RequireCapability('core'); @RequireScopes('tenant:admin:profile') (held by
// tenant_owner + tenant_admin, and carried by the `sign` consumer's org subset).
// Setting is OWNER-ONLY, read live from the membership (never from the token).
// IMPLICIT-TENANT: tenant_id comes only from authContext.tenant_id.
//
// Reached on the tenant host (/v1/ → apps/ats-service) and, for Sign-only organizations
// that have no tenant host yet, through the narrow sign-host nginx exception
// `location /v1/tenant/subdomain` (ci/scripts/verify-frontdoor-conf.ts (k)).
@Controller('v1/tenant/subdomain')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class TenantSubdomainController {
  constructor(private readonly subdomains: TenantSubdomainService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:profile')
  async getStatus(@AuthContext() auth: AuthContextType, @RequestId() requestId: string): Promise<SubdomainStatus & { owner: boolean }> {
    const status = await this.subdomains.status(auth.tenant_id, requestId);
    return { ...status, owner: await this.subdomains.isOwner(auth.sub, auth.tenant_id) };
  }

  @Post('check')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:profile')
  async check(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Body() body: unknown): Promise<SubdomainAvailability> {
    return this.subdomains.availability(subdomainOf(body, requestId), auth.tenant_id);
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('tenant:admin:profile')
  async set(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Body() body: unknown): Promise<SubdomainStatus> {
    const subdomain = subdomainOf(body, requestId);
    if (!(await this.subdomains.isOwner(auth.sub, auth.tenant_id))) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Only the organization owner can choose the Aramo address', 403, {
        requestId,
        details: { reason: 'owner_required' },
      });
    }
    return this.subdomains.setOnce({
      tenant_id: auth.tenant_id,
      subdomain,
      actor_id: auth.sub,
      actor_type: 'user',
      source: 'owner',
      request_id: requestId,
    });
  }
}

function subdomainOf(body: unknown, requestId: string): string {
  const v = typeof body === 'object' && body !== null ? (body as { subdomain?: unknown }).subdomain : undefined;
  if (typeof v !== 'string' || v.length > 100) {
    throw new AramoError('VALIDATION_ERROR', 'Enter an address', 400, { requestId, details: { reason: 'invalid_slug', field: 'subdomain' } });
  }
  return v;
}
