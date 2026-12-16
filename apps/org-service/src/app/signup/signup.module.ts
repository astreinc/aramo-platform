import { Global, Logger, Module } from '@nestjs/common';
import { AramoError, CommonModule } from '@aramo/common';
import { AuthSignInLinksHttpClient } from '@aramo/auth-connections';
import { CommercePlanAccessModule } from '@aramo/commerce-contracts';
import { IdentityCoreModule } from '@aramo/identity';
import {
  PERSONAL_SIGNUP_RISK_STATE,
  PERSONAL_SIGNUP_SIGN_IN_LINKS,
  personalSignupRiskStateFrom,
  type PersonalSignupRiskState,
  type PersonalSignupSignInLinks,
  SIGNUP_SMS_SENDER,
  SignPersonalRiskHttpClient,
} from '@aramo/identity-contracts';
import { MailerModule } from '@aramo/mailer';
import { SubscriptionModule } from '@aramo/subscription';

import { SignSignupController } from './sign-signup.controller.js';
import { PersonalSignupController } from './personal-signup.controller.js';
import { PersonalSignupService } from './personal-signup.service.js';
import { AddressSuggestService } from './address-suggest.service.js';
import { LegalTextSource } from './legal-text.source.js';
import { SignupBudget, SignSignupService } from './sign-signup.service.js';
import { signupSmsSenderFromEnv } from './org-signup-sms-sender.js';
import { PersonalLapseSweeper } from './personal-lapse-sweeper.service.js';
import { PersonalSignupAttemptPurgeSweeper } from './personal-signup-attempt-purge-sweeper.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-5 (a) — the Sign signup flow lives in
// org-service, the owner of the tables it writes (SignupRequest, PersonalSignupRequest, PersonalSignupInvite,
// and the tenants and users it creates). It moved here unchanged from apps/platform-admin: the same public
// routes (/v1/signup/sign/*, /v1/signup/sign/personal/*; nginx now proxies them here), the same switches,
// and the Personal sweeps (unbound lapse, signup-attempt cleanup).
//
// The one thing that changed: the signup store's sign-in link facts come from auth-service
// (PERSONAL_SIGNUP_SIGN_IN_LINKS → its signed facts route, aramo-auth-s2s-v1, caller org, key
// AUTH_S2S_KEY_ORG). @Global so the store (IdentityCoreModule) resolves it. An unreachable or unconfigured
// auth-service fails the step closed (503 AUTH_SERVICE_UNAVAILABLE; a sweep logs and retries next tick).
//
// D-7(b) S4b (R-5) — and the tenant's Personal risk state is Sign's (the Sign-owned TenantRiskState table): the store's
// PERSONAL_SIGNUP_RISK_STATE port is bound to sign-service's /internal/sign/personal-risk/* routes
// (aramo-sign-s2s-v1, caller org, key SIGN_S2S_KEY_ORG, compose-internal SIGN_SERVICE_URL): the "phone
// already used" check, the pilot cap's closed tenants and the provisioned tenant's fresh state. An
// unreachable or unconfigured sign-service fails the step closed (503 SIGN_SERVICE_UNAVAILABLE).
@Global()
@Module({
  providers: [
    {
      provide: PERSONAL_SIGNUP_SIGN_IN_LINKS,
      useFactory: (): PersonalSignupSignInLinks => {
        const auth = new AuthSignInLinksHttpClient({
          caller: 'org',
          unavailable: (reason, requestId) =>
            new AramoError('AUTH_SERVICE_UNAVAILABLE', 'The sign-in links could not be reached', 503, { requestId, details: { reason } }),
        });
        return { linkCount: async (user_id, request_id) => (await auth.facts({ user_id, emails: [], request_id })).links };
      },
    },
    {
      provide: PERSONAL_SIGNUP_RISK_STATE,
      useFactory: (): PersonalSignupRiskState =>
        personalSignupRiskStateFrom(
          new SignPersonalRiskHttpClient({
            caller: 'org',
            unavailable: (reason, requestId) =>
              new AramoError('SIGN_SERVICE_UNAVAILABLE', 'The Personal risk state could not be reached', 503, { requestId, details: { reason } }),
            refused: (r, requestId) => new AramoError(r.code as never, r.message, r.status, { requestId, details: r.details }),
            onFailure: (what, reason) => new Logger('SignPersonalRisk').warn(`${what} failed (fail closed): ${reason}`),
          }),
        ),
    },
  ],
  exports: [PERSONAL_SIGNUP_SIGN_IN_LINKS, PERSONAL_SIGNUP_RISK_STATE],
})
export class OrgSignupSignInLinksModule {}

// Aramo Sign launch — public self-service signup. Cognito-free owner provisioning
// (Aramo-Sign-Signup-Federated-Owner / AUTH-SIGNIN-1): the identity store (IdentityCoreModule), the
// entitlement store, the legal registry and billing regions (SubscriptionModule), and MailerModule for the
// verification and "organization ready" emails.
@Module({
  imports: [CommonModule, IdentityCoreModule, CommercePlanAccessModule, MailerModule, SubscriptionModule, OrgSignupSignInLinksModule],
  controllers: [SignSignupController, PersonalSignupController],
  // Sign Personal (Free) Launch v1.1 — the public Personal signup (dark unless SIGN_PERSONAL_SIGNUP_MODE).
  // M-A11 §2.2 — LegalTextSource serves the hash-pinned legal texts to the native terms screen.
  // SIGNUP-SMS-ORG-1 (LOCKED) R-1 — org-service's own AWS sender while SIGN_SIGNUP_PHONE_VERIFY=1; null otherwise.
  providers: [
    SignSignupService,
    SignupBudget,
    AddressSuggestService,
    PersonalSignupService,
    LegalTextSource,
    { provide: SIGNUP_SMS_SENDER, useFactory: () => signupSmsSenderFromEnv() },
    // Sign Personal (Free) Launch v1.1 — opt-in unbound lapse (SIGN_PERSONAL_LAPSE_SWEEP_ENABLED=1).
    PersonalLapseSweeper,
    // PO / Lead 2026-10-22 — Personal signup-attempt cleanup: abandoned attempts 3 days after expiry, refused
    // attempts after 180 days (ON by default; SIGN_PERSONAL_SIGNUP_PURGE_ENABLED=0 switches it off).
    PersonalSignupAttemptPurgeSweeper,
  ],
})
export class SignupModule {}
