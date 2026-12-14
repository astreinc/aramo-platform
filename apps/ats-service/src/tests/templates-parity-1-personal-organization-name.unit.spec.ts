import { describe, expect, it, vi } from 'vitest';
import { RTR_GENERATED_SCHEMA_V1 } from '@aramo/template-html';

import { RtrTemplateBindingService, organizationNameOf, personalHandleName } from '../rtr/rtr-template-binding.service.js';

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 5, ruling L-2 — for a PERSONAL tenant the value
// api binds, stamps or prints as organization.name is the account holder's plain name, never
// the stored handle "<name> (Personal <id8>)". A BUSINESS tenant is unchanged.
// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a) — the organizationValues and gallery
// branding cases moved with that code to apps/documents-service (same file name there); the ATS
// binding case and the shared name rule stay here.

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

function binding(profile: typeof PERSONAL, id: ReturnType<typeof identity>): RtrTemplateBindingService {
  const talent = { findById: async () => ({ first_name: 'Ravi', last_name: 'Shankar' }) };
  const tenants = { findBrandingById: async () => profile, findLegalNameById: async () => null };
  return new RtrTemplateBindingService(talent as never, {} as never, {} as never, tenants as never, id as never);
}

describe('organizationNameOf', () => {
  it('PERSONAL: the account holder (tenant owner) display name', async () => {
    const id = identity('Deepika R.');
    expect(await organizationNameOf(id, 't-1', PERSONAL)).toBe('Deepika R.');
    expect(id.findTenantOwner).toHaveBeenCalledWith('t-1');
    expect(id.findUserById).toHaveBeenCalledWith('owner-1');
  });

  it('PERSONAL without a readable owner name: the handle without its id fragment', async () => {
    expect(await organizationNameOf(identity(null), 't-1', PERSONAL)).toBe('Deepika Rao');
    expect(await organizationNameOf(undefined, 't-1', PERSONAL)).toBe('Deepika Rao');
  });

  it('BUSINESS: the organisation name, unchanged (no identity read)', async () => {
    const id = identity('Someone');
    expect(await organizationNameOf(id, 't-1', BUSINESS)).toBe('Acme Branding');
    expect(id.findTenantOwner).not.toHaveBeenCalled();
    expect(await organizationNameOf(id, 't-1', null)).toBeNull();
  });

  it('personalHandleName strips only the uniqueness fragment', () => {
    expect(personalHandleName(HANDLE)).toBe('Deepika Rao');
    expect(personalHandleName('Plain Name')).toBe('Plain Name');
  });
});

describe('RtrTemplateBindingService — PERSONAL organization.name', () => {
  it('a bound {{organization.name}} in an editable template is the plain name', async () => {
    const m = await binding(PERSONAL, identity('Deepika Rao')).bind({
      content: { render_schema_version: RTR_GENERATED_SCHEMA_V1, title: 'Agreement', blocks: [{ type: 'TEXT', text: 'Between {{organization.name}} and you.' }] },
      template_version_id: 'v-1',
      tenant_id: 't-1',
      talent_id: 'tal-1',
      requisition_id: 'req-1',
      company_id: 'co-1',
      recruiter_user_id: 'u-1',
      requestId: 'rq-1',
    });
    expect(m.blocks[0]?.text).toBe('Between Deepika Rao and you.');
  });
});
