import { CommercePlanAccessModule } from '@aramo/commerce-contracts';
import { Module } from '@nestjs/common';

import { TenantPolicyCoverageGuard } from './tenant-policy-coverage.guard.js';
import { TenantPolicyCoverageRepository } from './tenant-policy-coverage.repository.js';

// ADR-0024 PR-4a-2 — the startup policy-coverage guard (apps/ats-service). At bootstrap
// it logs loud on any active tenant missing its requisition-lifecycle package,
// and NEVER fail-boots. Follows the libs/common CrossSchemaConsistencyModule
// pg-Pool anti-join pattern, minus the BullMQ/Redis gating — this check must run
// on every boot, synchronously, regardless of Redis.
//
// COMMERCE-OWNER-1 S6 — the coverage scan lists the ATS-entitled tenants through commerce-service. The
// COMMERCE_PLAN_ACCESS binding is not @Global, so this module imports it; without the import the repository's
// optional injection is undefined and the startup scan always fails closed ("COMMERCE_PLAN_ACCESS is not bound").
@Module({
  imports: [CommercePlanAccessModule],
  providers: [TenantPolicyCoverageRepository, TenantPolicyCoverageGuard],
})
export class PolicyStartupModule {}
