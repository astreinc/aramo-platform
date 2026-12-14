import { describe, expect, it, vi } from 'vitest';
import type { OrgBrandingReader, TemplateBranding } from '@aramo/documents-runtime';

import { RtrTemplateTenantBrandingService } from '../app/template-engine/rtr-template-tenant-branding.service.js';

// DOC-TEMPLATE-LIB-1 T-4 (§8.2, ADR-0034 D8) — the tenant branding an Aramo default is
// previewed with in Org Home: the organization.* values the profile holds (display_name →
// legal_name → name), blanks omitted, logo availability only (no fetch, no capture).
// Documents-Service Amendment A1 (LOCKED) A1-3 — the profile arrives through the organization-
// branding contract (an OrgBrandingReader fake here), never an identity read.
function repo(b: Omit<TemplateBranding, 'tenant_id' | 'kind' | 'owner_display_name'> | null): OrgBrandingReader {
  return { read: vi.fn().mockResolvedValue(b === null ? null : { tenant_id: 't', kind: 'BUSINESS', owner_display_name: null, ...b }) };
}

describe('RtrTemplateTenantBrandingService', () => {
  it('maps the tenant profile to organization.* values and omits blanks', async () => {
    const svc = new RtrTemplateTenantBrandingService(
      repo({
        name: 'acme', display_name: '  ', legal_name: 'Acme Staffing LLC', logo_url: 'https://cdn.acme.test/logo.png',
        address_line1: '1 Main St', address_line2: null, city: 'Springfield', state_province: 'IL', postal_code: '62701', country_code: 'US',
      }),
    );
    expect(await svc.forTenant('t')).toEqual({
      organization_name: 'Acme Staffing LLC',
      logo_available: true,
      values: {
        'organization.name': 'Acme Staffing LLC',
        'organization.address_line1': '1 Main St',
        'organization.city': 'Springfield',
        'organization.region': 'IL',
        'organization.postal_code': '62701',
        'organization.country': 'US',
      },
    });
  });

  it('an unknown tenant yields no values and no logo', async () => {
    expect(await new RtrTemplateTenantBrandingService(repo(null)).forTenant('t')).toEqual({
      organization_name: null,
      logo_available: false,
      values: {},
    });
  });
});
