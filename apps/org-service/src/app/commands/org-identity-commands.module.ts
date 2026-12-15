import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';
import { IdentityCoreModule } from '@aramo/identity';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { ORG_IDENTITY_COMMAND_CONTROLLERS } from './org-identity-commands.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 — the organization command contracts the
// other services change roles and Sign custom roles through. The work is OrgIdentityCommandsService's
// (IdentityCoreModule); the actor's Sign scopes come from the @Global in-process resolver org-service binds
// at its root (AuthorizationResolverModule).
@Module({
  imports: [CommonModule, IdentityCoreModule],
  controllers: [...ORG_IDENTITY_COMMAND_CONTROLLERS],
  providers: [OrgS2sRequestGuard],
})
export class OrgIdentityCommandsModule {}
