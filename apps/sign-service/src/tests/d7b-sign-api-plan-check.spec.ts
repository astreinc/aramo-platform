import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { COMMERCE_PLAN_ACCESS, CommerceCallerModule, CommercePlanAccessHttpClient, CommercePlanAccessModule } from '@aramo/commerce-contracts';
import { ORG_S2S_ROUTE_CALLERS } from '@aramo/org-connections';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) F-7 — the Sign API / MCP token plan check reads the tenant's capabilities
// from commerce-service (GET /internal/commerce/tenants/capabilities, caller sign, 1 s, fail closed). The D-7(b)
// org-service tenants/capabilities read (PO ruling 2026-12-15) is retired. The guard / token-service behaviour is
// covered in sign-integrations.spec.ts.

const APP = resolve(__dirname, '../app/integrations');

describe('Sign API token plan check (COMMERCE-OWNER-1 F-7)', () => {
  it('COMMERCE_PLAN_ACCESS is the commerce HTTP client', async () => {
    const m = await Test.createTestingModule({ imports: [CommerceCallerModule.forRoot('sign'), CommercePlanAccessModule] }).compile();
    expect(m.get(COMMERCE_PLAN_ACCESS)).toBeInstanceOf(CommercePlanAccessHttpClient);
  });

  it('sign-api.guard.ts and sign-token.service.ts read the plan from commerce, never the store or org-service', () => {
    for (const f of ['sign-api.guard.ts', 'sign-token.service.ts']) {
      const src = readFileSync(resolve(APP, f), 'utf8');
      expect(src, f).not.toContain("from '@aramo/entitlement'");
      expect(src, f).not.toContain('ORG_TENANT_CAPABILITIES');
      expect(src, f).toContain('COMMERCE_PLAN_ACCESS');
    }
  });

  it('org-service no longer serves tenants/capabilities', () => {
    expect(Object.keys(ORG_S2S_ROUTE_CALLERS)).not.toContain('/internal/org/tenants/capabilities');
  });
});
