import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';
import { IdentityCoreModule, SEAT_LIMIT_PORT } from '@aramo/identity';
import { SubscriptionModule } from '@aramo/subscription';

import { SignSeatLimitAdapter } from '../organization/sign-seat-limit.adapter.js';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { ORG_IDENTITY_COMMAND_CONTROLLERS } from './org-identity-commands.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 — the organization command contracts the
// other services change roles and Sign custom roles through. The work is OrgIdentityCommandsService's
// (IdentityCoreModule); the actor's Sign scopes come from the @Global in-process resolver org-service binds
// at its root (AuthorizationResolverModule).
@Module({
  imports: [CommonModule, IdentityCoreModule, SubscriptionModule],
  controllers: [...ORG_IDENTITY_COMMAND_CONTROLLERS],
  // D-7(b) S3b — the seat limit of platform's roles/replace (ORG_ROLES_REPLACE_CALLER_POLICY_V1 seat_guard).
  providers: [OrgS2sRequestGuard, { provide: SEAT_LIMIT_PORT, useClass: SignSeatLimitAdapter }],
})
export class OrgIdentityCommandsModule {}
