import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { AuthModule, PORTAL_SESSION_SCOPES } from '@aramo/auth';
import { AramoExceptionFilter, CommonModule, RequestIdMiddleware } from '@aramo/common';
import {
  AuthorizationResolverModule,
  IdentityCoreModule,
  IdentityModule,
  TenantCognitoAdapter,
  TenantWriteFreezeInterceptor,
} from '@aramo/identity';
import { SubscriptionModule } from '@aramo/subscription';

import { OrgTenantBrandingModule } from './branding/org-tenant-branding.module.js';
import { OrgMicrosoftModule } from './microsoft/microsoft.module.js';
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
    AuthModule,
    // HF-AUTH-1 — the same @Global compact-token authorization resolver ats-service binds (same
    // config), so JwtAuthGuard hydrates AuthContext.scopes identically on the moved routes.
    AuthorizationResolverModule.forRoot({
      portalScopes: PORTAL_SESSION_SCOPES,
      scopeCacheTtlSeconds: 300,
    }),
    IdentityCoreModule,
    IdentityModule.forRoot({
      cognitoAdapter: TenantCognitoAdapter,
      auditFinancialsGate: AtsAuditFinancialsGateClient,
      seatLimit: SignSeatLimitAdapter,
      imports: [SubscriptionModule],
    }),
    // Phase 3b (R-1 … R-5) — the organization Microsoft 365 connection.
    OrgMicrosoftModule,
    // Documents-Service Amendment A1 (LOCKED) A1-3 — the private organization-branding read.
    OrgTenantBrandingModule,
  ],
  controllers: [PublicInvitationController],
  providers: [
    // The AramoError → error-envelope mapping every service applies (ats-service gets it through
    // ConsentModule; auth-service and platform-admin register it the same way). Without it an
    // AramoError (403 INSUFFICIENT_PERMISSIONS, 409 EMAIL_UNAVAILABLE …) would surface as a 500 —
    // not behaviour-identical (M-1). Caught by the moved integration specs in CI.
    { provide: APP_FILTER, useClass: AramoExceptionFilter },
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

// Phase 3b — the injection tokens a test bootstrap of this AppModule overrides so nothing reaches
// Microsoft or Secrets Manager (pact/provider/src/verify-org.ts, sign-org-token). Re-exported here
// because the pact provider may import org-service only through @aramo/org-service.
export { ORG_MICROSOFT_FETCH } from './microsoft/microsoft-http.js';
export { ORG_MICROSOFT_APP_CREDENTIAL_SOURCE } from './microsoft/microsoft-app-credential.source.js';
