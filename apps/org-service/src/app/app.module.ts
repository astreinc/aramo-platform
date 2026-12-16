import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { AuthModule, PORTAL_SESSION_SCOPES } from '@aramo/auth';
import { AramoExceptionFilter, CommonModule, RequestIdMiddleware } from '@aramo/common';
import { CommerceCallerModule, CommerceSubscriptionsModule } from '@aramo/commerce-contracts';
import {
  AuthorizationResolverModule,
  IdentityCoreModule,
  IdentityModule,
  TenantCognitoAdapter,
  TenantRepository,
} from '@aramo/identity';
import { TENANT_LIFECYCLE_READER, TenantWriteFreezeInterceptor } from '@aramo/identity-contracts';
import { SubscriptionModule } from '@aramo/subscription';

import { OrgEffectiveAuthorizationModule } from './authorization/org-effective-authorization.module.js';
import { OrgTenantBrandingModule } from './branding/org-tenant-branding.module.js';
import { OrgIdentityReadsModule } from './directory/org-identity-reads.module.js';
import { OrgIdentityCommandsModule } from './commands/org-identity-commands.module.js';
import { OrgSignInModule } from './sign-in/org-sign-in.module.js';
import { OrgPrivacyModule } from './privacy/org-privacy.module.js';
import { OrgSignRetentionReadsModule } from './sign-retention/org-sign-retention-reads.module.js';
import { OrgPlatformCommandsModule } from './platform-commands/org-platform-commands.module.js';
import { OrgCommercialDirectoryModule } from './commercial-directory/org-commercial-directory.module.js';
import { OrgPlatformConsoleModule } from './platform-console/org-platform-console.module.js';
import { OrgMicrosoftModule } from './microsoft/microsoft.module.js';
import { SignupModule } from './signup/signup.module.js';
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
//   - auditFinancialsGate  — the ATS financials-audit read over aramo-org-s2s-v2, fail closed (M-4);
//   - seatLimit            — the Sign seat limit on invite / grant / re-enable (M-5).
// The tenant WRITE-freeze runs first, exactly as it did in ats-service (Inc-3 PR-3.7).
@Module({
  imports: [
    CommonModule,
    // COMMERCE-OWNER-1 (LOCKED) S2 — this service's commerce identity: plan access is a signed commerce call
    // (aramo-commerce-s2s-v1, caller `org`, COMMERCE_S2S_KEY_ORG).
    CommerceCallerModule.forRoot('org'),
    // COMMERCE-OWNER-1 (LOCKED) S3 — subscription reads/commands (account, allowance, capacity, seat limit,
    // legal acceptance) are signed commerce calls; fail closed.
    CommerceSubscriptionsModule,
    AuthModule,
    // HF-AUTH-1 — the @Global compact-token authorization resolver, in-process: org-service owns the
    // identity schema. D-7(b) (LOCKED) R-1 — the same resolver answers the authorization endpoint the
    // other services call (OrgEffectiveAuthorizationModule).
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
    // Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — the one authorization endpoint
    // every other service resolves through (POST /internal/org/authorization/effective).
    OrgEffectiveAuthorizationModule,
    // D-7(b) (LOCKED) R-3 — the read contracts (users, tenants, memberships, rosters, Sign seats, ATS
    // visibility, teams, /v1/me, the operator account-holder list), signed and tenant-scoped.
    OrgIdentityReadsModule,
    // D-7(b) (LOCKED) R-4 — the command contracts (roles/replace, Sign custom roles), signed bodies,
    // per-route caller lists, per-caller change policy.
    OrgIdentityCommandsModule,
    // D-7(b) (LOCKED) R-2 — the sign-in contracts (caller auth).
    OrgSignInModule,
    // D-7(b) (LOCKED) D-8 + PO ruling H1 — the privacy-request contracts (callers sign, platform) and the
    // account-retirement orchestration (auth-service removes the sign-in links).
    OrgPrivacyModule,
    // D-7(b) (LOCKED) R-6 — Sign's batch-job reads (legal holds, user lifecycle; caller sign).
    OrgSignRetentionReadsModule,
    // D-7(b) (LOCKED) R-4 + D-7 (a) — the operator console's commands (caller platform), the CCP role-change
    // apply and platform-owner bootstrap (PO ruling H2), and the domain-claim expiry sweep.
    OrgPlatformCommandsModule,
    // D-7(b) (LOCKED) R-6 — the commercial organization directory the in-process CCP work reads (@Global; the
    // roster inside the subscription transaction, FOR SHARE when locked).
    OrgCommercialDirectoryModule,
    // D-7(b) (LOCKED) R-3 + R-4 + D-7 (a) — the operator console's reads (/internal/org/platform/*, caller platform).
    OrgPlatformConsoleModule,
    // D-7(b) (LOCKED) D-5 (a) — the Sign signup flow (Business and Personal, public /v1/signup/sign/*) and the
    // Personal sweeps, moved from platform-admin: org-service owns the signup tables and the tenants and users
    // signup creates.
    SignupModule,
  ],
  controllers: [PublicInvitationController],
  providers: [
    // The AramoError → error-envelope mapping every service applies (ats-service gets it through
    // ConsentModule; auth-service and platform-admin register it the same way). Without it an
    // AramoError (403 INSUFFICIENT_PERMISSIONS, 409 EMAIL_UNAVAILABLE …) would surface as a 500 —
    // not behaviour-identical (M-1). Caught by the moved integration specs in CI.
    { provide: APP_FILTER, useClass: AramoExceptionFilter },
    // D-7(b) R-7 / S6 — the interceptor is @aramo/identity-contracts'; org-service, the owner, answers its
    // lifecycle read from its own TenantRepository.
    { provide: TENANT_LIFECYCLE_READER, useExisting: TenantRepository },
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
