import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { ORG_TENANT_CAPABILITIES, OrgTenantCapabilitiesHttpClient } from '@aramo/org-connections';

import { SignOrgDirectoryModule } from '../app/org-directory/sign-org-directory.js';

// D-7(b) R-3 + D-4 — PO ruling 2026-12-15 (replaces SU-DV-1): the Sign API / MCP token plan check reads the tenant's
// capabilities from org-service (tenants/capabilities, caller sign); the two integration files no longer read the
// entitlement store in-process. The guard / token-service behaviour is covered in sign-integrations.spec.ts.

const APP = resolve(__dirname, '../app/integrations');

describe('Sign API token plan check (PO ruling 2026-12-15)', () => {
  it('ORG_TENANT_CAPABILITIES is the org-service HTTP client', async () => {
    const m = await Test.createTestingModule({ imports: [SignOrgDirectoryModule] }).compile();
    expect(m.get(ORG_TENANT_CAPABILITIES)).toBeInstanceOf(OrgTenantCapabilitiesHttpClient);
  });

  it('sign-api.guard.ts and sign-token.service.ts do not import @aramo/entitlement', () => {
    for (const f of ['sign-api.guard.ts', 'sign-token.service.ts']) {
      const src = readFileSync(resolve(APP, f), 'utf8');
      expect(src, f).not.toContain("from '@aramo/entitlement'");
      expect(src, f).toContain('ORG_TENANT_CAPABILITIES');
    }
  });
});
