import { describe, expect, it } from 'vitest';
import { RTR_GENERATED_SCHEMA_V1 } from '@aramo/template-html';

import { RtrTemplateBindingService, organizationNameOf, personalHandleName } from '../rtr/rtr-template-binding.service.js';

import { brandingReader } from './helpers/template-contract-fakes.js';

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 5, ruling L-2 — for a PERSONAL tenant the value
// api binds, stamps or prints as organization.name is the account holder's plain name, never
// the stored handle "<name> (Personal <id8>)". A BUSINESS tenant is unchanged.
// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a) — the organizationValues and gallery
// branding cases moved with that code to apps/documents-service (same file name there); the ATS
// binding case and the shared name rule stay here.
// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 — the account holder's
// display name (the tenant owner's, as stored) arrives in org-service's branding contract
// (owner_display_name) instead of an identity read; the rule itself is unchanged.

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

type Profile = Omit<typeof PERSONAL, 'display_name'> & { display_name: string | null };
const withOwner = (p: Profile, owner_display_name: string | null) => ({ ...p, owner_display_name });

function binding(profile: Profile, ownerName: string | null): RtrTemplateBindingService {
  const talent = { findById: async () => ({ first_name: 'Ravi', last_name: 'Shankar' }) };
  return new RtrTemplateBindingService(talent as never, {} as never, {} as never, brandingReader(profile, { owner_display_name: ownerName }), {} as never);
}

describe('organizationNameOf', () => {
  it('PERSONAL: the account holder (tenant owner) display name, trimmed', () => {
    expect(organizationNameOf(withOwner(PERSONAL, 'Deepika R.'))).toBe('Deepika R.');
    expect(organizationNameOf(withOwner(PERSONAL, '  Deepika R.  '))).toBe('Deepika R.');
  });

  it('PERSONAL without a readable owner name: the handle without its id fragment', () => {
    expect(organizationNameOf(withOwner(PERSONAL, null))).toBe('Deepika Rao');
    expect(organizationNameOf(withOwner(PERSONAL, '   '))).toBe('Deepika Rao');
  });

  it('BUSINESS: the organisation name, unchanged (the owner name is never used)', () => {
    expect(organizationNameOf(withOwner(BUSINESS, 'Someone'))).toBe('Acme Branding');
    expect(organizationNameOf(null)).toBeNull();
  });

  it('personalHandleName strips only the uniqueness fragment', () => {
    expect(personalHandleName(HANDLE)).toBe('Deepika Rao');
    expect(personalHandleName('Plain Name')).toBe('Plain Name');
  });
});

describe('RtrTemplateBindingService — PERSONAL organization.name', () => {
  it('a bound {{organization.name}} in an editable template is the plain name', async () => {
    const m = await binding(PERSONAL, 'Deepika Rao').bind({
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
