import { Module } from '@nestjs/common';
import { CommonModule } from '@aramo/common';
import { EntitlementModule } from '@aramo/entitlement';

import { OrgS2sRequestGuard } from '../microsoft/org-service-request.guard.js';

import { OrgTenantCapabilitiesController } from './org-tenant-capabilities.controller.js';

// D-7(b) R-3 + D-4 — PO ruling 2026-12-15: the Sign API token plan check (GET /internal/org/tenants/capabilities,
// caller sign), answered from the entitlement store in-process.
@Module({
  imports: [CommonModule, EntitlementModule],
  controllers: [OrgTenantCapabilitiesController],
  providers: [OrgS2sRequestGuard],
})
export class OrgTenantCapabilitiesModule {}
