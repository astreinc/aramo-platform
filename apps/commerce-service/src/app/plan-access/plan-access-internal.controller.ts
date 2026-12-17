import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import {
  COMMERCE_CAPABILITY_TENANTS_DEFAULT_LIMIT,
  COMMERCE_CAPABILITY_TENANTS_MAX_LIMIT,
  COMMERCE_UUID_RE,
  commerceGrantRequestProblem,
  commerceS2sBodyDigest,
  isCapability,
  type CommerceCapabilityTenantsPageV1,
  type CommerceGrantOutcomeV1,
  type CommerceGrantRequestV1,
  type CommerceTenantCapabilitiesV1,
} from '@aramo/commerce-contracts';
import { EntitlementRepository } from '@aramo/entitlement';

import { CommerceS2sRequestGuard } from '../s2s/commerce-s2s-request.guard.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-2 / R-3 / R-11, D-14 — the plan-access contracts, served by the only
// owner of the entitlement schema. Private network only (nginx never proxies /internal/); every route is
// verified by CommerceS2sRequestGuard (aramo-commerce-s2s-v1; per-route callers in COMMERCE_S2S_ROUTE_CALLERS).
// The literal paths equal @aramo/commerce-contracts COMMERCE_TENANT_CAPABILITIES_PATH /
// COMMERCE_CAPABILITY_TENANTS_PATH / COMMERCE_GRANTS_PATH (the contract spec pins the parity).
//   GET  /internal/commerce/tenants/capabilities?tenant_id=
//   GET  /internal/commerce/capabilities/tenants?capability=&after=&limit=
//   POST /internal/commerce/grants?body_sha256=
// Reads are never cached (Cache-Control no-store). A bad parameter is 400 VALIDATION_ERROR.

function invalid(requestId: string, field: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `${field} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${field}`, field } });
}

@Controller('internal/commerce')
@UseGuards(CommerceS2sRequestGuard)
export class PlanAccessInternalController {
  constructor(private readonly entitlements: EntitlementRepository) {}

  @Get('tenants/capabilities')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async tenantCapabilities(@Query('tenant_id') tenantId: unknown, @RequestId() requestId: string): Promise<CommerceTenantCapabilitiesV1> {
    if (typeof tenantId !== 'string' || !COMMERCE_UUID_RE.test(tenantId)) throw invalid(requestId, 'tenant_id');
    const caps = await this.entitlements.getCapabilities(tenantId);
    return { tenant_id: tenantId, capabilities: [...caps].sort() };
  }

  @Get('capabilities/tenants')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async capabilityTenants(
    @Query('capability') capability: unknown,
    @Query('after') after: unknown,
    @Query('limit') limit: unknown,
    @RequestId() requestId: string,
  ): Promise<CommerceCapabilityTenantsPageV1> {
    if (!isCapability(capability)) throw invalid(requestId, 'capability');
    if (after !== undefined && (typeof after !== 'string' || !COMMERCE_UUID_RE.test(after))) throw invalid(requestId, 'after');
    let size = COMMERCE_CAPABILITY_TENANTS_DEFAULT_LIMIT;
    if (limit !== undefined) {
      if (typeof limit !== 'string' || !/^[1-9][0-9]{0,3}$/.test(limit)) throw invalid(requestId, 'limit');
      size = Number(limit);
      if (size > COMMERCE_CAPABILITY_TENANTS_MAX_LIMIT) throw invalid(requestId, 'limit');
    }
    const page = await this.entitlements.listTenantIdsWithCapabilityPage(capability, typeof after === 'string' ? after.toLowerCase() : null, size);
    return { capability, tenant_ids: page.tenant_ids, next_after: page.next_after };
  }

  @Post('grants')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async grant(@Query('body_sha256') digest: unknown, @Body() body: unknown, @RequestId() requestId: string): Promise<CommerceGrantOutcomeV1> {
    // The guard signed the query, so the digest is authentic; it binds the body to the signature.
    if (typeof digest !== 'string' || digest !== commerceS2sBodyDigest(body)) {
      throw new AramoError('AUTH_REQUIRED', 'commerce service request body does not match its signature', 401, { requestId, details: { reason: 'body_digest_mismatch' } });
    }
    const problem = commerceGrantRequestProblem(body);
    if (problem !== null) throw invalid(requestId, problem);
    const req = body as CommerceGrantRequestV1;
    return this.entitlements.grantCapabilities({
      tenant_id: req.tenant_id,
      capabilities: req.capabilities,
      granted_source: req.granted_source,
      granted_by: req.granted_by ?? null,
    });
  }
}
