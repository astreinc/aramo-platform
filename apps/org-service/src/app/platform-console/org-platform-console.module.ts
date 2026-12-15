import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';
import { IdentityCoreModule } from '@aramo/identity';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { OrgPlatformConsoleController } from './org-platform-console.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-4 + D-7 (a) — the operator console's reads of
// organization data (caller platform only). The answers are OrgPlatformConsoleReadsService's (IdentityCoreModule); the
// Personal pilot invite's cap reads the closed tenants through the @Global PERSONAL_SIGNUP_RISK_STATE port (SignupModule).
@Module({
  imports: [CommonModule, IdentityCoreModule],
  controllers: [OrgPlatformConsoleController],
  providers: [OrgS2sRequestGuard],
})
export class OrgPlatformConsoleModule {}
