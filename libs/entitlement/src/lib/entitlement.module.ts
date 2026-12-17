import { Module } from '@nestjs/common';
import { EntitlementGuard, TENANT_CAPABILITIES_READER } from '@aramo/commerce-contracts';

import { EntitlementRepository } from './entitlement.repository.js';
import { PrismaService } from './prisma/prisma.service.js';

// EntitlementModule — providers for the @RequireCapability guard surface.
// Imported by apps/ats-service AppModule (consumer-side) so the EntitlementGuard
// provider is available to controllers that wire it via
// @UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard) per PR-A1b
// Ruling 1.
//
// Distinct from AuthorizationModule (libs/authorization) — this is the
// TENANT axis, not the scope axis. Both are independently composable.
//
// COMMERCE-OWNER-1 F-1 — EntitlementGuard now lives in @aramo/commerce-contracts and reads through
// TENANT_CAPABILITIES_READER. Until S2 re-points each service to the commerce plan-access contract,
// this module binds the port to the repository: the same query, the same answer (no behaviour change).
@Module({
  providers: [
    PrismaService,
    EntitlementRepository,
    { provide: TENANT_CAPABILITIES_READER, useExisting: EntitlementRepository },
    EntitlementGuard,
  ],
  exports: [EntitlementGuard, EntitlementRepository, TENANT_CAPABILITIES_READER],
})
export class EntitlementModule {}
