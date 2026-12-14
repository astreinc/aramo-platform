import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';
import { IdentityCoreModule } from '@aramo/identity';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { OrgTenantBrandingController } from './org-tenant-branding.controller.js';
import { OrgTenantBrandingService } from './org-tenant-branding.service.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 — the private
// organization-branding contract (one route, aramo-org-s2s-v1).
@Module({
  imports: [CommonModule, IdentityCoreModule],
  controllers: [OrgTenantBrandingController],
  providers: [OrgTenantBrandingService, OrgS2sRequestGuard],
})
export class OrgTenantBrandingModule {}
