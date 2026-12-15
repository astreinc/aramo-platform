import { describe, expect, it, vi } from 'vitest';
import { ORG_TENANT_CAPABILITIES_PATH, orgS2sRouteCallers } from '@aramo/org-connections';

import { OrgTenantCapabilitiesController } from '../app/entitlement/org-tenant-capabilities.controller.js';

// D-7(b) R-3 + D-4 — PO ruling 2026-12-15: GET /internal/org/tenants/capabilities (caller sign ONLY), the Sign API
// token plan check, answered from the entitlement store exactly as the former sign-service read
// (EntitlementRepository.getCapabilities: revoked_at null, known capabilities only).

const T = '01900000-0000-7000-8000-0000000cab21';

describe('OrgTenantCapabilitiesController', () => {
  it('the route is sign-only', () => {
    expect(orgS2sRouteCallers(ORG_TENANT_CAPABILITIES_PATH)).toEqual(['sign']);
  });

  it('answers the repository read for the tenant, sorted', async () => {
    const repo = { getCapabilities: vi.fn(async () => new Set(['sign', 'core'])) };
    await expect(new OrgTenantCapabilitiesController(repo as never).read(T, 'r')).resolves.toEqual({ tenant_id: T, capabilities: ['core', 'sign'] });
    expect(repo.getCapabilities).toHaveBeenCalledWith(T);
  });

  it('a missing or malformed tenant_id is 400 VALIDATION_ERROR (no read)', async () => {
    const repo = { getCapabilities: vi.fn() };
    for (const bad of [undefined, 'nope']) {
      await expect(new OrgTenantCapabilitiesController(repo as never).read(bad, 'r')).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(repo.getCapabilities).not.toHaveBeenCalled();
  });
});
