import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';
import { IdentityCoreModule, SEAT_LIMIT_PORT } from '@aramo/identity';
import { SubscriptionModule, SubscriptionPrismaService } from '@aramo/subscription';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';
import { SignSeatLimitAdapter } from '../organization/sign-seat-limit.adapter.js';
import { DomainClaimSweeper } from '../sweepers/domain-claim-sweeper.service.js';

import { OrgPlatformCommandsController } from './org-platform-commands.controller.js';
import { OrgPlatformCommandsService } from './org-platform-commands.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) — the commands the operator console
// (platform-admin, caller platform) and the CCP bootstrap CLI change organization data through, and the
// domain-claim expiry sweep (moved from platform-admin; DOMAIN_CLAIM_SWEEP_ENABLED=1). The CCP role change
// (PO ruling H2) runs CommercialChangeRequestService (SubscriptionModule) on org-service's own login
// (aramo_org_rw: `subscription` + `identity` in one transaction); the bootstrap uses the subscription client
// directly. The Sign seat limit is the same adapter org-service's tenant-user invites use.
@Module({
  imports: [CommonModule, IdentityCoreModule, SubscriptionModule],
  controllers: [OrgPlatformCommandsController],
  providers: [OrgS2sRequestGuard, OrgPlatformCommandsService, SubscriptionPrismaService, { provide: SEAT_LIMIT_PORT, useClass: SignSeatLimitAdapter }, DomainClaimSweeper],
})
export class OrgPlatformCommandsModule {}
