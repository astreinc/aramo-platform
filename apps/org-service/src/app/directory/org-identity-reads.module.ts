import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';
import { IdentityCoreModule } from '@aramo/identity';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { ORG_IDENTITY_READ_CONTROLLERS } from './org-identity-reads.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — the read contracts the other services
// read users, tenants, memberships, rosters, Sign seats, ATS visibility, teams, /v1/me and the operator's
// account-holder list through. The answers come from OrgIdentityReadsService (IdentityCoreModule).
@Module({
  imports: [CommonModule, IdentityCoreModule],
  controllers: [...ORG_IDENTITY_READ_CONTROLLERS],
  providers: [OrgS2sRequestGuard],
})
export class OrgIdentityReadsModule {}
