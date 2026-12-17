import type { OrgIdentityCommands } from '@aramo/org-connections';
import { describe, expect, it, vi } from 'vitest';

import { OrganizationBillingProfileAdapter } from '../app/sign-billing/organization-billing-profile.adapter.js';

import { orgDirectoryFrom } from './helpers/org-directory-from.js';

// Sign Signup Amendment A1 (Organization Details, US only) §2.6 — the sign-service
// binding of the organization billing profile port: eligible only for a complete
// US (50 states + DC) profile; checkout locks the tenant to the US. D-7(b) (LOCKED): the profile and the domain-claim
// authority are org-service's tenants/by-id answer (R-3), the lock its tenants/billing-region/lock command (R-4).

const US = {
  id: 't-1',
  name: 'Acme',
  legal_name: ' Acme Holdings LLC ',
  display_name: null,
  address_line1: '1 Main St',
  address_line2: '',
  city: 'Austin',
  state_province: 'tx',
  postal_code: '78701',
  country_code: 'us',
  tax_id: null,
  registration_number: null,
  primary_contact_name: 'Pat Owner',
  primary_contact_email: 'billing@acme.test',
  primary_contact_phone: null,
  logo_url: null,
  updated_at: new Date(0),
};

function commandsDouble() {
  return { lockBillingRegion: vi.fn(async (req: { tenant_id: string; region: string }) => ({ tenant_id: req.tenant_id, region: req.region, changed: true })) };
}

function adapter(profile: unknown) {
  const tenants = { findProfileById: vi.fn(async () => profile) } as never;
  const commands = commandsDouble();
  return { a: new OrganizationBillingProfileAdapter(orgDirectoryFrom(tenants) as never, commands as unknown as OrgIdentityCommands), commands };
}

// Domain-Enforcement P3 §4 — a stand-in for the claim authority behind tenants/by-id's domain_authoritative.
function withClaims(isAuthoritative: (tenant_id: string) => Promise<boolean>) {
  const claims = { isAuthoritative: vi.fn(isAuthoritative) };
  const tenants = { findProfileById: vi.fn(async () => US) } as never;
  return { a: new OrganizationBillingProfileAdapter(orgDirectoryFrom(tenants, claims) as never, commandsDouble() as unknown as OrgIdentityCommands), claims };
}

describe('OrganizationBillingProfileAdapter', () => {
  it('maps a complete US profile to the billing profile', async () => {
    expect(await adapter(US).a.eligibleProfile('t-1')).toEqual({
      profile: {
        legal_name: 'Acme Holdings LLC',
        billing_email: 'billing@acme.test',
        address: { line1: '1 Main St', line2: null, city: 'Austin', state: 'TX', postal_code: '78701', country: 'US' },
      },
    });
    expect(await adapter({ ...US, address_line2: 'Suite 2' }).a.eligibleProfile('t-1')).toMatchObject({ profile: { address: { line2: 'Suite 2' } } });
  });

  it('refuses non-US, excluded (territory / military) and incomplete profiles', async () => {
    expect(await adapter({ ...US, country_code: 'CA' }).a.eligibleProfile('t-1')).toEqual({ refused: 'organization_country_not_supported' });
    expect(await adapter({ ...US, state_province: 'PR' }).a.eligibleProfile('t-1')).toEqual({ refused: 'organization_country_not_supported' });
    expect(await adapter({ ...US, state_province: 'AE' }).a.eligibleProfile('t-1')).toEqual({ refused: 'organization_country_not_supported' });
    expect(await adapter({ ...US, legal_name: null }).a.eligibleProfile('t-1')).toEqual({ refused: 'organization_profile_incomplete' });
    expect(await adapter({ ...US, postal_code: '7870' }).a.eligibleProfile('t-1')).toEqual({ refused: 'organization_profile_incomplete' });
    expect(await adapter({ ...US, country_code: null }).a.eligibleProfile('t-1')).toEqual({ refused: 'organization_profile_incomplete' });
    expect(await adapter(null).a.eligibleProfile('t-1')).toEqual({ refused: 'organization_profile_incomplete' });
  });

  it('locks the tenant profile to the US through the org command', async () => {
    const { a, commands } = adapter(US);
    await a.lockRegion('t-1');
    expect(commands.lockBillingRegion).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: 't-1', region: 'US' }));
  });

  it('domain authority (P3 §4): tenants/by-id domain_authoritative for the tenant', async () => {
    const yes = withClaims(async () => true);
    expect(await yes.a.domainAuthoritative('t-1')).toBe(true);
    expect(yes.claims.isAuthoritative).toHaveBeenCalledWith('t-1');
    expect(await withClaims(async () => false).a.domainAuthoritative('t-1')).toBe(false);
  });

  it('domain authority (P3 §4): fails closed with no claim or a failed read', async () => {
    expect(await adapter(US).a.domainAuthoritative('t-1')).toBe(false);
    expect(
      await withClaims(async () => {
        throw new Error('db down');
      }).a.domainAuthoritative('t-1'),
    ).toBe(false);
  });
});
