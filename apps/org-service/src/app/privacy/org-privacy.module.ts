import { Module } from '@nestjs/common';
import { AramoError, CommonModule } from '@aramo/common';
import { IdentityCoreModule, OrgPrivacyService, PRIVACY_SIGN_IN_LINKS } from '@aramo/identity';
import { AuthSignInLinksHttpClient } from '@aramo/auth-connections';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { OrgPrivacyRequestsController } from './org-privacy.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-8 + PO ruling H1 — the privacy-request
// contracts. The account-retirement step removes the subject's sign-in links through auth-service
// (aramo-auth-s2s-v1, caller org, key AUTH_S2S_KEY_ORG); an unreachable or unconfigured auth-service
// fails the step closed (503 AUTH_SERVICE_UNAVAILABLE) and the request stays EXECUTING for the retry.
@Module({
  imports: [CommonModule, IdentityCoreModule],
  controllers: [OrgPrivacyRequestsController],
  providers: [
    OrgS2sRequestGuard,
    OrgPrivacyService,
    {
      provide: PRIVACY_SIGN_IN_LINKS,
      useFactory: () =>
        new AuthSignInLinksHttpClient({
          caller: 'org',
          unavailable: (reason, requestId) =>
            new AramoError('AUTH_SERVICE_UNAVAILABLE', 'The sign-in links could not be reached', 503, { requestId, details: { reason } }),
        }),
    },
  ],
})
export class OrgPrivacyModule {}
