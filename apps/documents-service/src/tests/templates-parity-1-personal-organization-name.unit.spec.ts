import { describe, expect, it, vi } from 'vitest';

import { RtrTemplateTenantBrandingService } from '../app/template-engine/rtr-template-tenant-branding.service.js';
import { TemplateProvidedBindingService } from '../app/template-engine/template-provided-binding.service.js';

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 5, ruling L-2 — for a PERSONAL tenant the value
// api binds, stamps or prints as organization.name is the account holder's plain name, never
// the stored handle "<name> (Personal <id8>)". A BUSINESS tenant is unchanged.
// Moved from apps/ats-service with the Sign / organization binding and the gallery branding
// (Aramo-Documents-Service-Directive-v1_0-LOCKED R-2, Phase 4a); the ATS binding case stays there.

const HANDLE = 'Deepika Rao (Personal 88df9551)';
const PERSONAL = {
  name: HANDLE,
  kind: 'PERSONAL',
  display_name: null,
  legal_name: null,
  logo_url: null,
  address_line1: null,
  address_line2: null,
  city: null,
  state_province: null,
  postal_code: null,
  country_code: null,
};
const BUSINESS = { ...PERSONAL, name: 'acme-ws', kind: 'BUSINESS', display_name: 'Acme Branding' };

function identity(display_name: string | null) {
  return {
    findTenantOwner: vi.fn(async () => ({ user_id: 'owner-1', email: 'o@example.test' })),
    findUserById: vi.fn(async () => (display_name === null ? null : ({ display_name } as never))),
  };
}

function binding(profile: typeof PERSONAL, id: ReturnType<typeof identity>): TemplateProvidedBindingService {
  const tenants = { findBrandingById: async () => profile, findLegalNameById: async () => null };
  return new TemplateProvidedBindingService(tenants as never, id as never);
}

describe('TemplateProvidedBindingService — PERSONAL organization.name', () => {
  it('organizationValues (fixed-form stamps, previews and variables) carry the plain name', async () => {
    const values = await binding(PERSONAL, identity('Deepika Rao')).organizationValues('t-1');
    expect(values.get('organization.name')).toBe('Deepika Rao');
    expect([...values.values()].some((v) => v.includes('(Personal'))).toBe(false);
  });

  it('BUSINESS values are unchanged', async () => {
    const values = await binding(BUSINESS, identity('Someone')).organizationValues('t-1');
    expect(values.get('organization.name')).toBe('Acme Branding');
  });
});

describe('RtrTemplateTenantBrandingService — PERSONAL gallery preview values', () => {
  it('names the account holder, never the handle', async () => {
    const tenants = { findBrandingById: vi.fn(async () => PERSONAL) };
    const view = await new RtrTemplateTenantBrandingService(tenants as never, identity('Deepika Rao')).forTenant('t-1');
    expect(view.organization_name).toBe('Deepika Rao');
    expect(view.values['organization.name']).toBe('Deepika Rao');
  });
});
