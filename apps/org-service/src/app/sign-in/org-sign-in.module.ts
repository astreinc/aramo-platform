import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';
import { IdentityCoreModule } from '@aramo/identity';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { ORG_SIGN_IN_CONTROLLERS } from './org-sign-in.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 — the sign-in contracts auth-service
// resolves sign-ins through (caller auth). The work is OrgSignInService's (IdentityCoreModule).
@Module({
  imports: [CommonModule, IdentityCoreModule],
  controllers: [...ORG_SIGN_IN_CONTROLLERS],
  providers: [OrgS2sRequestGuard],
})
export class OrgSignInModule {}
