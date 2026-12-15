import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AramoExceptionFilter, CommonModule } from '@aramo/common';
import { IdentityCoreModule } from '@aramo/identity';
import { AuthStorageModule } from '@aramo/auth-storage';
import { PortalIdentityModule } from '@aramo/portal-identity';
import { MailerModule } from '@aramo/mailer';
import { AUDIT_SINK } from '@aramo/auth-core';
import { AuthController } from '@aramo/auth-core';
import { CognitoVerifierService } from '@aramo/auth-core';
import { CookieVerifierService } from '@aramo/auth-core';
import { EMAIL_SENDER } from '@aramo/auth-core';
import { ELIGIBILITY_POLICY } from '@aramo/auth-core';
import { HOST_CONTEXT_DIRECTORY } from '@aramo/auth-core';
import { HostAuthProfileService } from '@aramo/auth-core';
import { PORTAL_IDENTITY_STORE } from '@aramo/auth-core';
import { PRINCIPAL_DIRECTORY } from '@aramo/auth-core';
import { HostBaseResolver } from '@aramo/auth-core';
import { JwksController } from '@aramo/auth-core';
import { JwksService } from '@aramo/auth-core';
import { JwtIssuerService } from '@aramo/auth-core';
import { PkceService } from '@aramo/auth-core';
import { PortalAuthController } from '@aramo/auth-core';
import { PortalLoginBudget } from '@aramo/auth-core';
import { PortalLoginService } from '@aramo/auth-core';
import { RefreshOrchestratorService } from '@aramo/auth-core';
import { SessionOrchestratorService } from '@aramo/auth-core';
import { CognitoNativeCodeExchangeAdapter, NATIVE_CODE_EXCHANGE, NativeAuthController, NativeAuthPagesController, NativeAuthService } from '@aramo/auth-core';
import { ACCOUNT_LINK_DIRECTORY, AccountLinkController, AccountLinkService, LinkEmailBudget } from '@aramo/auth-core';
import { JwtAuthGuard } from '@aramo/auth';
import { Logger } from '@nestjs/common';
import { ORG_SIGN_IN_DIRECTORY, OrgSignInDirectoryHttpClient } from '@aramo/org-connections';

import { PortalIdentityRepositoryAdapter } from './portal-identity-repository.adapter.js';
import { MailerEmailSenderAdapter } from './mailer-email-sender.adapter.js';
import { IdentityPrincipalDirectoryAdapter } from './identity-principal-directory.adapter.js';
import { PortalDeferredEligibilityAdapter } from './portal-deferred-eligibility.adapter.js';
import { IdentityHostContextAdapter } from './identity-host-context.adapter.js';
import { IdentityAuditSinkAdapter } from './identity-audit-sink.adapter.js';
import { AccountLinkAdapter } from './account-link.adapter.js';
import { AuthStorageSignInLinkStore, SIGN_IN_LINK_STORE } from './sign-in-link-store.adapter.js';
import { AuthS2sRequestGuard, AuthSignInLinksController } from './sign-in-links.controller.js';

// PR-8.0a-Reground apps/auth-service local module. Wires the orchestrators,
// crypto helpers, and HTTP controllers; consumes IdentityCoreModule (for user/
// tenant/role/audit services) and AuthStorageModule (refresh-token
// persistence). Exception envelope filter follows the libs/consent
// precedent (APP_FILTER + AramoExceptionFilter).
//
// Auth-Hardening IdentityModule-Split v1.0 — imports IdentityCoreModule (the
// shared read surface), NOT IdentityModule. auth-service never invites tenant
// users (the Cognito invite saga is apps/ats-service's), so it needs none of the
// invite-port surface; importing the slim IdentityModule statically would
// re-create the second stub-bound instance the split removes.
@Module({
  imports: [
    CommonModule,
    IdentityCoreModule,
    AuthStorageModule,
    // Portal P1 — passwordless portal login deps: the portal identity +
    // login-token store and the mailer (magic-link send via the standing mail
    // path). ATI-SEP-1 T10 WP4 (Addendum A4, GAP-PORTAL-ID-1): the retired
    // identity-index module is no longer imported; eligibility is the
    // portal-deferred adapter below (no eligibility for any address).
    //
    // Auth-Decoupling PR-2/3 (§2.4): MailerModule remains imported at the MODULE
    // level to supply the adapters below. The SERVICE-level coupling
    // (PortalLoginService importing it directly) is gone.
    PortalIdentityModule,
    MailerModule,
  ],
  // AUTH-SIGNIN-1 Amendment M-A1 — NativeAuthController (Aramo Sign mobile).
  // NativeAuthPagesController FIRST: its GET /auth/native/callback must win over
  // AuthController's GET /auth/:consumer/callback (Express matches in order).
  // Apple Go-Live A1 — AccountLinkController (/auth/link/email/*, /auth/me/sign-in-methods):
  // its paths have more segments than AuthController's /auth/:consumer/<action>, so
  // no route of either can shadow the other.
  // D-7(b) (LOCKED) R-2 / R-5, PO ruling H1 — AuthSignInLinksController (/internal/auth/sign-in-links/*, signed
  // aramo-auth-s2s-v1, never proxied by nginx): its paths start with internal/, so no /auth/ route shadows it.
  controllers: [NativeAuthPagesController, AuthController, JwksController, PortalAuthController, NativeAuthController, AccountLinkController, AuthSignInLinksController],
  providers: [
    PkceService,
    JwtIssuerService,
    CookieVerifierService,
    JwksService,
    CognitoVerifierService,
    SessionOrchestratorService,
    RefreshOrchestratorService,
    HostAuthProfileService,
    HostBaseResolver,
    PortalLoginService,
    PortalLoginBudget,
    // Auth-Decoupling PR-2/3 — bind auth's ports to the Aramo adapters. The
    // adapters are the ONLY code that imports @aramo/mailer; PortalLoginService
    // depends only on the ports. ELIGIBILITY_POLICY → the A4 portal-deferred
    // adapter (GAP-PORTAL-ID-1): always null = no eligibility.
    { provide: EMAIL_SENDER, useClass: MailerEmailSenderAdapter },
    { provide: ELIGIBILITY_POLICY, useClass: PortalDeferredEligibilityAdapter },
    // Auth-Decoupling PR-4 — PrincipalDirectory + AuditSink. The adapters are the
    // ONLY code importing IdentityService/TenantService/RoleService/IdentityAuditService
    // for session resolution + audit; the orchestrators + controller depend only on
    // the ports. IdentityCoreModule stays imported (module-level) to supply them —
    // that residual coupling is PR-5's to remove.
    // Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 — every organization fact and change
    // of a sign-in goes through org-service's sign-in contracts (signed aramo-org-s2s-v2 as `auth` with
    // ORG_S2S_KEY_AUTH, fail closed); the sign-in link data is auth-service's own (SIGN_IN_LINK_STORE).
    {
      provide: ORG_SIGN_IN_DIRECTORY,
      useFactory: () => new OrgSignInDirectoryHttpClient({ onFailure: (what, reason) => new Logger('OrgSignIn').warn(`org sign-in ${what} failed: ${reason}`) }),
    },
    // S4b part 2 — the link data is in auth_storage (AuthStorageModule's SignInLinkRepository).
    AuthStorageSignInLinkStore,
    { provide: SIGN_IN_LINK_STORE, useExisting: AuthStorageSignInLinkStore },
    AuthS2sRequestGuard,
    IdentityPrincipalDirectoryAdapter,
    IdentityAuditSinkAdapter,
    { provide: PRINCIPAL_DIRECTORY, useClass: IdentityPrincipalDirectoryAdapter },
    { provide: AUDIT_SINK, useClass: IdentityAuditSinkAdapter },
    // Auth-Decoupling PR-5a — HostContextDirectory + PortalIdentityStore. The
    // adapters are the ONLY code importing @aramo/identity (host slug→tenant) /
    // @aramo/portal-identity; the pure host resolvers + portal-login depend only on
    // the ports.
    IdentityHostContextAdapter,
    PortalIdentityRepositoryAdapter,
    { provide: HOST_CONTEXT_DIRECTORY, useClass: IdentityHostContextAdapter },
    { provide: PORTAL_IDENTITY_STORE, useClass: PortalIdentityRepositoryAdapter },
    // AUTH-SIGNIN-1 Amendment M-A1 — the native token lifecycle. The Cognito code
    // exchange sits behind NATIVE_CODE_EXCHANGE (tests bind a fake); JwtAuthGuard
    // verifies the native Bearer token on the device routes exactly as a resource
    // route would (the @Global resolver is bound in AppModule).
    NativeAuthService,
    JwtAuthGuard,
    { provide: NATIVE_CODE_EXCHANGE, useClass: CognitoNativeCodeExchangeAdapter },
    // Apple Go-Live Amendment A1 — proven account linking. D-7(b) S4b part 2: the port is bound to
    // auth-service's own adapter over its auth_storage link data + org-service's sign-in contracts;
    // the orchestrators take AccountLinkService optionally.
    { provide: ACCOUNT_LINK_DIRECTORY, useClass: AccountLinkAdapter },
    AccountLinkService,
    LinkEmailBudget,
    { provide: APP_FILTER, useClass: AramoExceptionFilter },
  ],
})
export class AuthServiceModule {}

// The sign-in link store port, re-exported through the @aramo/auth-service alias for the auth-service
// provider verifier (pact/provider/src/verify.ts), which binds it over its stubs.
export { SIGN_IN_LINK_STORE, type SignInLinkStore } from './sign-in-link-store.adapter.js';
