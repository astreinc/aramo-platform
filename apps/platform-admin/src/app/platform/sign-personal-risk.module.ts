import { Global, Logger, Module } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { PERSONAL_SIGNUP_RISK_STATE, personalSignupRiskStateFrom, type PersonalSignupRiskState } from '@aramo/identity';
import { SignPersonalRiskHttpClient, type SignPersonalRisk } from '@aramo/identity-contracts';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5 (S4b) — the Personal risk state is Sign's
// (the Sign-owned TenantRiskState table). The operator console reaches it only through sign-service's private
// /internal/sign/personal-risk/* routes (aramo-sign-s2s-v1, caller platform, key SIGN_S2S_KEY_PLATFORM; the
// compose-internal SIGN_SERVICE_URL). Never cached, never retried; an unreachable or unconfigured sign-service
// fails the request closed (503 SIGN_SERVICE_UNAVAILABLE); a Sign refusal (400 / 404) is passed through.
//
//   SIGN_PERSONAL_RISK          the console's review / restrict / reinstate / close / state calls
//   PERSONAL_SIGNUP_RISK_STATE  the signup store's port (the review queue's states and the pilot cap's
//                               closed tenants), @Global so IdentityCoreModule's store resolves it

export const SIGN_PERSONAL_RISK = 'SIGN_PERSONAL_RISK';

export function signPersonalRiskClient(caller: 'platform' | 'org'): SignPersonalRisk {
  return new SignPersonalRiskHttpClient({
    caller,
    unavailable: (reason, requestId) => new AramoError('SIGN_SERVICE_UNAVAILABLE', 'The Personal risk state could not be reached', 503, { requestId, details: { reason } }),
    refused: (r, requestId) => new AramoError(r.code as never, r.message, r.status, { requestId, details: r.details }),
    onFailure: (what, reason) => new Logger('SignPersonalRisk').warn(`${what} failed (fail closed): ${reason}`),
  });
}

@Global()
@Module({
  providers: [
    { provide: SIGN_PERSONAL_RISK, useFactory: (): SignPersonalRisk => signPersonalRiskClient('platform') },
    {
      provide: PERSONAL_SIGNUP_RISK_STATE,
      useFactory: (sign: SignPersonalRisk): PersonalSignupRiskState => personalSignupRiskStateFrom(sign),
      inject: [SIGN_PERSONAL_RISK],
    },
  ],
  exports: [SIGN_PERSONAL_RISK, PERSONAL_SIGNUP_RISK_STATE],
})
export class PlatformSignPersonalRiskModule {}
