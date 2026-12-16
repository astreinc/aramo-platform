import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AramoExceptionFilter, CommonModule, RequestIdMiddleware } from '@aramo/common';
import { EntitlementModule } from '@aramo/entitlement';
import { SubscriptionModule } from '@aramo/subscription';

import { PlanAccessInternalController } from './plan-access/plan-access-internal.controller.js';
import { CommerceS2sRequestGuard } from './s2s/commerce-s2s-request.guard.js';
import { SubscriptionReadsInternalController } from './subscription-reads/subscription-reads-internal.controller.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) — the commerce service: the only owner of the entitlement,
// subscription and metering schemas (R-1), reached only through signed aramo-commerce-s2s-v1
// contracts (R-2).
//
// S1 (skeleton):
//   - EntitlementModule — plan access (the repository behind TENANT_CAPABILITIES_READER), served to
//     every other service by PlanAccessInternalController (S2: capabilities read, the paged
//     capability → tenants read, the signup / provisioning grant);
//   - SubscriptionModule.forRoot() — the subscription runtime wiring (plans, subscriptions,
//     allowances, billing adapters, the CCP services). The ports the product services bind today
//     (plan eligibility, billing profile, billing country, tenant membership, the commercial org
//     directory) are all optional and are bound here as their contracts arrive (S3 / S4). Until S4
//     moves the flows, sign-service, org-service, platform-admin and ats-service keep their own
//     SubscriptionModule import (typed divergence DV-S1-1);
//   - SubscriptionReadsInternalController (S3) — the subscription read contracts: the account behind the Sign
//     plan gates, template plan, Free Personal ensure, allowance and capacity (R-9), the seat limit (R-10),
//     legal acceptance and notices (D-4), the billing-region read;
//   - CommerceS2sRequestGuard — the verifier every /internal/commerce/ controller mounts;
//   - AramoExceptionFilter (APP_FILTER) and RequestIdMiddleware on every route, as in the other
//     services.
// No public route: nginx gets its commerce-service upstream in S4, with the billing routes and
// webhooks (R-6).
@Module({
  imports: [CommonModule, EntitlementModule, SubscriptionModule.forRoot()],
  controllers: [PlanAccessInternalController, SubscriptionReadsInternalController],
  providers: [{ provide: APP_FILTER, useClass: AramoExceptionFilter }, CommerceS2sRequestGuard],
  exports: [CommerceS2sRequestGuard],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
