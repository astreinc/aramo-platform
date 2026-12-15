import { Module } from '@nestjs/common';
import { AramoError, CommonModule } from '@aramo/common';
import { IdentityCoreModule, OrgVerifiedEmailService, VERIFIED_EMAIL_SIGN_IN_LINKS } from '@aramo/identity';
import { AuthSignInLinksHttpClient } from '@aramo/auth-connections';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { ORG_SIGN_IN_CONTROLLERS } from './org-sign-in.controller.js';
import { OrgVerifiedEmailController } from './org-verified-email.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 — the sign-in contracts auth-service
// resolves sign-ins through (caller auth). The work is OrgSignInService's (IdentityCoreModule).
// S4b part 2 — PO ruling 2026-12-15: the verified-email lookup (caller sign). Its federated-link evidence is
// auth-service's (aramo-auth-s2s-v1, caller org, key AUTH_S2S_KEY_ORG); unreachable or unconfigured ⇒ 503.
@Module({
  imports: [CommonModule, IdentityCoreModule],
  controllers: [...ORG_SIGN_IN_CONTROLLERS, OrgVerifiedEmailController],
  providers: [
    OrgS2sRequestGuard,
    OrgVerifiedEmailService,
    {
      provide: VERIFIED_EMAIL_SIGN_IN_LINKS,
      useFactory: () =>
        new AuthSignInLinksHttpClient({
          caller: 'org',
          unavailable: (reason, requestId) =>
            new AramoError('AUTH_SERVICE_UNAVAILABLE', 'The sign-in links could not be reached', 503, { requestId, details: { reason } }),
        }),
    },
  ],
})
export class OrgSignInModule {}
