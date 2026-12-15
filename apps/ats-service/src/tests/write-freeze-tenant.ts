import type { InMemoryOrgService } from '@aramo/common';

import { atsOrg } from './support/org-contract-fake.js';

// Inc-3 PR-3.7 — shared test seed for the global TenantWriteFreezeInterceptor.
//
// The interceptor (registered first in apps/ats-service) reads the tenant's lifecycle on EVERY
// authenticated mutation and refuses SUSPENDED/CLOSED (and fails closed on a missing tenant). Every
// apps/ats-service integration spec that forges a JWT and drives a mutation therefore needs a tenant
// for its forged tenant_id, at a NON-denying status.
//
// D-7(b) S7 (R-8) — the lifecycle read is org-service's tenants/status contract (ORG_TENANT_STATUS_READER),
// so the seed is a tenant on the spec file's fake org-service (support/org-contract-fake.ts, the same
// fake withAtsOrgContractFake binds), never an identity table. An existing tenant keeps its other facts
// and only takes the status (and is_active = true), as the former upsert did; a new one is named
// 'write-freeze-test'. Parameterized on status: a spec that legitimately needs a non-ACTIVE tenant
// (e.g. asserting the freeze itself) passes the status.
export type TenantWriteFreezeStatus =
  | 'PROVISIONED'
  | 'ACTIVE'
  | 'OFFBOARDING'
  | 'SUSPENDED'
  | 'CLOSED';

export async function ensureWriteFreezeTenant(
  tenantId: string,
  status: TenantWriteFreezeStatus = 'ACTIVE',
  org: InMemoryOrgService = atsOrg(),
): Promise<void> {
  const existing = org.tenants.get(tenantId);
  org.seedTenant(
    existing === undefined
      ? { tenant_id: tenantId, name: 'write-freeze-test', status, is_active: true }
      : { tenant_id: tenantId, status, is_active: true },
  );
}
