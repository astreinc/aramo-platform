import { Controller, Get, Inject, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { ORG_PLATFORM_CONSOLE, type OrgPlatformConsole } from '@aramo/org-connections';
import { ESIGN_ENVELOPE_ALLOWANCE } from '@aramo/commerce-contracts';
import {
  SIGN_PRODUCT_KEY,
  COMMERCE_PLAN_ACCESS,
  type CommercePlanAccess,
  COMMERCE_ACCOUNTS,
  type CommerceAccounts,
} from '@aramo/commerce-contracts';

// Aramo Sign launch — the operator's READ-ONLY view of a tenant's Aramo Sign
// account (support for the standalone product): product capabilities, the
// effective subscription and this period's usage, and the recent billing-
// provider events. platform:tenant:read, platform consumer only (the DDR §13.1
// tripwire, same as PlatformController). No mutation lives here: granting or
// revoking a capability and operator-opened subscriptions are governed
// commercial actions (not built). D-7(b) (LOCKED) R-3 — the tenant (its kind) is an org contract read.

@Controller('platform')
@UseGuards(JwtAuthGuard, RolesGuard)
export class PlatformSignController {
  constructor(
    @Inject(ORG_PLATFORM_CONSOLE) private readonly console: OrgPlatformConsole,
    @Inject(COMMERCE_PLAN_ACCESS) private readonly entitlements: CommercePlanAccess,
    @Inject(COMMERCE_ACCOUNTS) private readonly lifecycle: CommerceAccounts,
  ) {}

  @Get('tenants/:tenant_id/sign')
  @RequireScopes('platform:tenant:read')
  async sign(@Param('tenant_id', new ParseUUIDPipe()) tenant_id: string, @AuthContext() auth: AuthContextType, @RequestId() requestId: string) {
    if (auth.consumer_type !== 'platform') {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Platform routes require consumer_type=platform', 403, {
        requestId,
        details: { reason: 'tier_mismatch', consumer_type: auth.consumer_type },
      });
    }
    const tenant = (await this.console.tenantDetail({ tenant_id }, requestId))?.tenant ?? null;
    if (tenant === null) throw new AramoError('NOT_FOUND', 'Tenant not found', 404, { requestId, details: { tenant_id } });
    const [capabilities, account, events] = await Promise.all([
      this.entitlements.getCapabilities(tenant_id),
      this.lifecycle.account(tenant_id, SIGN_PRODUCT_KEY, ESIGN_ENVELOPE_ALLOWANCE),
      this.lifecycle.recentBillingEvents(tenant_id),
    ]);
    return {
      tenant_id,
      tenant_kind: tenant.kind,
      capabilities: [...capabilities].sort(),
      sign_entitled: capabilities.has('sign'),
      subscription: account.subscription,
      allowance: account.allowance,
      storage: account.storage,
      billing_available: account.billing_available,
      billing_events: events,
    };
  }
}
