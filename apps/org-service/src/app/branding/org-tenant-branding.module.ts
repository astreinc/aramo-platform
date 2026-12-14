import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';
import { IdentityCoreModule } from '@aramo/identity';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { OrgAuditEventsController, OrgTenantStatusController, OrgUserDisplayNameController } from './org-directory.controller.js';
import { OrgDirectoryService } from './org-directory.service.js';
import { OrgTenantBrandingController } from './org-tenant-branding.controller.js';
import { OrgTenantBrandingService } from './org-tenant-branding.service.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 — the private
// organization-branding contract (one route, aramo-org-s2s-v1). Documents Amendment A3 (LOCKED) A3-9 / D-8 —
// plus the user display name, tenant status and organization audit-event operations of the same family.
@Module({
  imports: [CommonModule, IdentityCoreModule],
  controllers: [OrgTenantBrandingController, OrgUserDisplayNameController, OrgTenantStatusController, OrgAuditEventsController],
  providers: [OrgTenantBrandingService, OrgDirectoryService, OrgS2sRequestGuard],
})
export class OrgTenantBrandingModule {}
