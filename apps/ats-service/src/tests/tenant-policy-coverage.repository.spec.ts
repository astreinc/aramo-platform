import type { OrgIdentityDirectory } from '@aramo/org-connections';
import { describe, expect, it, vi } from 'vitest';

import { TenantPolicyCoverageRepository } from '../policy/tenant-policy-coverage.repository.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S6 (R-13) — the ATS-entitled tenants come from commerce-service; ats-service
// holds no entitlement grant. Without the commerce port the scan fails closed; an empty entitled set never opens
// a database connection.

const directory = { tenant: vi.fn() } as unknown as OrgIdentityDirectory;

describe('TenantPolicyCoverageRepository — the entitled set is commerce-owned (S6)', () => {
  it('fails closed when COMMERCE_PLAN_ACCESS is not bound', async () => {
    const repo = new TenantPolicyCoverageRepository('postgres://unused', directory);
    await expect(repo.findUncoveredTenants()).rejects.toThrow('COMMERCE_PLAN_ACCESS is not bound');
  });

  it('no ATS-entitled tenant ⇒ nothing to report, no database read', async () => {
    const planAccess = { listTenantIdsWithCapability: vi.fn(async () => []) };
    const repo = new TenantPolicyCoverageRepository('postgres://127.0.0.1:1/never', directory, planAccess);
    await expect(repo.findUncoveredTenants()).resolves.toEqual([]);
    expect(planAccess.listTenantIdsWithCapability).toHaveBeenCalledWith('ats');
    await repo.onModuleDestroy();
  });

  it('a commerce outage propagates (the guard logs it; never fail-boot)', async () => {
    const planAccess = { listTenantIdsWithCapability: vi.fn(async () => Promise.reject(new Error('commerce_unavailable'))) };
    const repo = new TenantPolicyCoverageRepository('postgres://unused', directory, planAccess);
    await expect(repo.findUncoveredTenants()).rejects.toThrow('commerce_unavailable');
  });
});

describe('PolicyStartupModule — the coverage repository receives the commerce plan-access binding (S6)', () => {
  it('resolves COMMERCE_PLAN_ACCESS inside the module (no "not bound" at boot)', async () => {
    const { Test } = await import('@nestjs/testing');
    const { CommerceCallerModule, COMMERCE_PLAN_ACCESS } = await import('@aramo/commerce-contracts');
    const { PolicyStartupModule } = await import('../policy/policy-startup.module.js');
    const mod = await Test.createTestingModule({ imports: [CommerceCallerModule.forRoot('ats'), PolicyStartupModule] }).compile();
    const repo = mod.get(TenantPolicyCoverageRepository);
    const bound = (repo as unknown as { planAccess?: unknown }).planAccess;
    expect(bound).toBeDefined();
    expect(bound).toBe(mod.get(COMMERCE_PLAN_ACCESS, { strict: false }));
    await mod.close();
  });
});
