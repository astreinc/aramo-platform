import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';
import { IdentityCoreModule } from '@aramo/identity';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { ORG_SIGN_RETENTION_READ_CONTROLLERS } from './org-sign-retention-reads.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — the legal-hold and user-lifecycle
// reads Sign's batch jobs make (caller sign). The answers are OrgSignRetentionReadsService's (IdentityCoreModule).
@Module({
  imports: [CommonModule, IdentityCoreModule],
  controllers: [...ORG_SIGN_RETENTION_READ_CONTROLLERS],
  providers: [OrgS2sRequestGuard],
})
export class OrgSignRetentionReadsModule {}
