import type { TenantCapabilitiesReader } from '@aramo/commerce-contracts';
import { describe, expect, it, vi } from 'vitest';

import { AtsPlanEligibilityAdapter } from '../app/sign-billing/ats-plan-eligibility.adapter.js';

import { orgDirectoryFrom } from './helpers/org-directory-from.js';

// Commercial Plans Amendment A1 — Business Professional eligibility (the live ATS entitlement on an ACTIVE
// tenant, OFF until SIGN_PROFESSIONAL_ELIGIBILITY=ATS_ENTITLEMENT). COMMERCE-OWNER-1 S4a: moved from
// sign-service's storage-quota spec with the adapter; in commerce-service the entitlement is the local
// plan-access reader (TENANT_CAPABILITIES_READER).

describe('AtsPlanEligibilityAdapter', () => {
  const caps = new Map<string, Set<string>>([
    ['ats-tenant', new Set(['core', 'ats', 'sign'])],
    ['sign-only', new Set(['core', 'sign'])],
    ['suspended-ats', new Set(['core', 'ats', 'sign'])],
  ]);
  const status: Record<string, string> = { 'ats-tenant': 'ACTIVE', 'sign-only': 'ACTIVE', 'suspended-ats': 'SUSPENDED' };
  const adapter = new AtsPlanEligibilityAdapter(
    { getCapabilities: vi.fn(async (t: string) => caps.get(t) ?? new Set()) } as unknown as TenantCapabilitiesReader,
    orgDirectoryFrom({ findById: vi.fn(async (t: string) => (status[t] === undefined ? null : { id: t, status: status[t] })) } as never) as never,
  );
  const ON = { SIGN_PROFESSIONAL_ELIGIBILITY: 'ATS_ENTITLEMENT' };

  it('is OFF until the qualifying rule is confirmed: nobody is eligible by default', async () => {
    expect(await adapter.isEligible('ats-tenant', 'ATS_SUBSCRIPTION', {})).toBe(false);
    expect(await adapter.isEligible('ats-tenant', 'ATS_SUBSCRIPTION', { SIGN_PROFESSIONAL_ELIGIBILITY: 'yes' })).toBe(false);
  });

  it('with the confirmed rule: the live ats entitlement on an ACTIVE tenant; unknown rules never pass', async () => {
    expect(await adapter.isEligible('ats-tenant', 'ATS_SUBSCRIPTION', ON)).toBe(true);
    expect(await adapter.isEligible('sign-only', 'ATS_SUBSCRIPTION', ON)).toBe(false);
    expect(await adapter.isEligible('suspended-ats', 'ATS_SUBSCRIPTION', ON)).toBe(false);
    expect(await adapter.isEligible('missing', 'ATS_SUBSCRIPTION', ON)).toBe(false);
    expect(await adapter.isEligible('ats-tenant', 'SOMETHING' as never, ON)).toBe(false);
  });
});
