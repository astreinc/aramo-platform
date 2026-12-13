import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CommonModule, RequestIdMiddleware } from '@aramo/common';
import { IdentityCoreModule, IdentityModule, TenantCognitoAdapter, TenantWriteFreezeInterceptor } from '@aramo/identity';
import { SubscriptionModule } from '@aramo/subscription';

import { AtsAuditFinancialsGateClient } from './organization/ats-audit-financials-gate.client.js';
import { PublicInvitationController } from './organization/public-invitation.controller.js';
import { SignSeatLimitAdapter } from './organization/sign-seat-limit.adapter.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED — the organization service.
//
// Phase 3a (M-1 … M-9): the organization administration moved here from ats-service,
// behaviour-identical — the 10 controllers (tenant users & invitations, invitation accept, teams &
// management lines, sites, domain verification + delegate, Aramo address, profile, role catalog,
// organization audit) keep their paths, shapes, scopes, guards and error codes. IdentityModule.forRoot
// is registered HERE ONLY (no other service registers organization controllers):
//   - cognitoAdapter       — the tenant-pool Cognito adapter (M-3, now in libs/identity);
//   - auditFinancialsGate  — the ATS financials-audit read over aramo-org-s2s-v1, fail closed (M-4);
//   - seatLimit            — the Sign seat limit on invite / grant / re-enable (M-5).
// The tenant WRITE-freeze runs first, exactly as it did in ats-service (Inc-3 PR-3.7).
@Module({
  imports: [
    CommonModule,
    IdentityCoreModule,
    IdentityModule.forRoot({
      cognitoAdapter: TenantCognitoAdapter,
      auditFinancialsGate: AtsAuditFinancialsGateClient,
      seatLimit: SignSeatLimitAdapter,
      imports: [SubscriptionModule],
    }),
  ],
  controllers: [PublicInvitationController],
  providers: [
    {
      provide: APP_INTERCEPTOR,
      useClass: TenantWriteFreezeInterceptor,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
