import type { Capability } from './capability.js';

// COMMERCE-OWNER-1 F-1 (PO ruling 2026-12-16) — the one question EntitlementGuard asks:
// "which capabilities does this tenant hold right now?". The guard depends on this port, never on
// the plan-access tables, so it can live in this database-free contracts library and be imported by
// every service. Each service binds the port: commerce-service binds its own repository; every other
// service binds the commerce plan-access contract client (R-3: every request, no cache, 1 s, fail closed).
export interface TenantCapabilitiesReader {
  getCapabilities(tenantId: string): Promise<Set<Capability>>;
}

export const TENANT_CAPABILITIES_READER = Symbol.for('aramo.commerce.TenantCapabilitiesReader');
