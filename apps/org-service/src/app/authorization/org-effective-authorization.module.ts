import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';
import { IdentityCoreModule } from '@aramo/identity';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { OrgEffectiveAuthorizationController } from './org-effective-authorization.controller.js';
import { OrgEffectiveAuthorizationService } from './org-effective-authorization.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — the authorization endpoint. The
// resolver (IdentityEffectiveAuthorizationResolver) comes from the @Global AuthorizationResolverModule
// org-service binds at its root; the current-version read from IdentityCoreModule.
@Module({
  imports: [CommonModule, IdentityCoreModule],
  controllers: [OrgEffectiveAuthorizationController],
  providers: [OrgEffectiveAuthorizationService, OrgS2sRequestGuard],
})
export class OrgEffectiveAuthorizationModule {}
