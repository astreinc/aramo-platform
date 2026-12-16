import { Module } from '@nestjs/common';
import { AramoError, CommonModule } from '@aramo/common';
import { IdentityCoreModule, PLATFORM_USER_SIGN_IN_LINKS, SEAT_LIMIT_PORT } from '@aramo/identity';
import { AuthSignInLinksHttpClient } from '@aramo/auth-connections';
import { SubscriptionModule, SubscriptionPrismaService } from '@aramo/subscription';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';
import { SignSeatLimitAdapter } from '../organization/sign-seat-limit.adapter.js';
import { DomainClaimSweeper } from '../sweepers/domain-claim-sweeper.service.js';

import { OrgPlatformCommandsController } from './org-platform-commands.controller.js';
import { OrgPlatformCommandsService } from './org-platform-commands.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) — the commands the operator console
// (platform-admin, caller platform) and the CCP bootstrap CLI change organization data through, and the
// domain-claim expiry sweep (moved from platform-admin; DOMAIN_CLAIM_SWEEP_ENABLED=1). The one-time platform-owner
// bootstrap (PO ruling H2) uses the subscription client directly on org-service's own login (aramo_org_rw:
// `subscription` + `identity` in one transaction). The governed CCP role change no longer runs here
// (COMMERCE-OWNER-1 S4d, D-3: commerce-service → roles/replace governed platform mode). The Sign seat limit is the same adapter org-service's tenant-user invites use.
@Module({
  imports: [CommonModule, IdentityCoreModule, SubscriptionModule],
  controllers: [OrgPlatformCommandsController],
  providers: [OrgS2sRequestGuard, OrgPlatformCommandsService, SubscriptionPrismaService, { provide: SEAT_LIMIT_PORT, useClass: SignSeatLimitAdapter },
    // D-7(b) S4b part 2 — the operator console's new users get their Cognito link from auth-service
    // (aramo-auth-s2s-v1, caller org, key AUTH_S2S_KEY_ORG); unreachable ⇒ 503 before anything is written.
    {
      provide: PLATFORM_USER_SIGN_IN_LINKS,
      useFactory: () =>
        new AuthSignInLinksHttpClient({
          caller: 'org',
          unavailable: (reason, requestId) =>
            new AramoError('AUTH_SERVICE_UNAVAILABLE', 'The sign-in links could not be reached', 503, { requestId, details: { reason } }),
        }),
    }, DomainClaimSweeper],
})
export class OrgPlatformCommandsModule {}
