import { AramoError } from '@aramo/common';
import { PdfLibDocumentRenderingAdapter } from '@aramo/documents-rendering';
import { approvedForFill, type ApprovedForFill } from '@aramo/template-fill';
import type { OrgTenantBrandingV1 } from '@aramo/org-connections';
import type { AuthContextType } from '@aramo/auth';
import { describe, expect, it, vi } from 'vitest';

import { type DocumentTemplatesContract } from '../app/document-templates-http.adapter.js';
import { SIGN_TEMPLATES_FEATURE, SignFeatureGate } from '../app/sign-feature.gate.js';
import { SenderTemplatesService } from '../app/sender/sender-templates.service.js';
import { SignTemplateFillService } from '../app/sender/sign-template-fill.service.js';

// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED — Aramo Sign's own
// template fill-in (SignTemplateFillService):
//   A2-3 — the template from the approved-template contract, filled with the shared code and rendered
//          with Sign's PdfLibDocumentRenderingAdapter; no Sign value is sent anywhere;
//   A2-5 — organization values, the letterhead header and the Personal workspace label come from the
//          organization-branding contract (owner name), never from an identity read; the list's keys
//          are filled from it;
//   Acceptance 5 — documents-service or org-service down ⇒ a clear 503 and nothing is created.

const TENANT = '11111111-1111-7111-8111-111111111111';
const USER = '22222222-2222-7222-8222-222222222222';
const TEMPLATE = '33333333-3333-7333-8333-333333333333';
const VERSION = '66666666-6666-7666-8666-666666666666';

const BRAND: OrgTenantBrandingV1 = {
  tenant_id: TENANT,
  name: 'acme-ws',
  kind: 'BUSINESS',
  display_name: 'Acme Branded Staffing',
  legal_name: 'Acme Staffing LLC',
  logo_url: 'https://cdn.acme.example/logo.png',
  address_line1: null,
  address_line2: null,
  city: 'Springfield',
  state_province: null,
  postal_code: null,
  country_code: null,
  owner_display_name: 'Ada Owner',
};
const PERSONAL: OrgTenantBrandingV1 = { ...BRAND, name: 'Deepika Rao (Personal 88df9551)', kind: 'PERSONAL', display_name: null, legal_name: null, logo_url: null, owner_display_name: 'Deepika Rao' };

function approved(): ApprovedForFill {
  const decoded = approvedForFill({
    template_id: TEMPLATE,
    template_version_id: VERSION,
    template_name: 'Right to Represent',
    version_number: 3,
    render_schema_version: 'rtr-generated-v1',
    content: {
      render_schema_version: 'rtr-generated-v1',
      title: 'Right to Represent',
      blocks: [{ type: 'TEXT', text: '{{organization.name}} represents {{talent.full_name}}.' }],
    },
    owner_scope: 'PLATFORM',
    source: 'PLATFORM_DEFAULT',
    letterhead: null,
    details: {
      template_kind: 'EDITABLE',
      document_type: { id: 'd0c50005-0000-7000-8000-000000000001', key: 'RIGHT_TO_REPRESENT', name: 'Right to Represent' },
      variable_catalog: [
        { key: 'organization.name', label: 'Organization name', group: 'Organization', sample: 'Sample Org', classification: 'ORGANIZATION' },
        { key: 'talent.full_name', label: 'Talent full name', group: 'Talent', sample: 'Jordan Sample', classification: 'SENDER' },
      ],
      unresolvable_keys: [],
      field_definitions: [],
      fixed_form: null,
    },
  });
  if (decoded === null) throw new Error('fixture does not decode');
  return decoded;
}

function harness(brand: OrgTenantBrandingV1 | null | Error = BRAND, contract: Partial<DocumentTemplatesContract> = {}) {
  const documents: DocumentTemplatesContract = {
    list: vi.fn(async () => ({
      items: [
        {
          template_id: TEMPLATE,
          variables: [
            { key: 'organization.name', label: 'Organization name', group: 'Organization', source: 'ORGANIZATION' as const, value: null },
            { key: 'organization.city', label: 'City', group: 'Organization', source: 'ORGANIZATION' as const, value: null },
            { key: 'talent.full_name', label: 'Talent full name', group: 'Talent', source: 'SENDER' as const, value: null },
          ],
        } as never,
      ],
      unavailable: [],
    })),
    approved: vi.fn(async () => approved()),
    ...contract,
  };
  const branding = {
    read: vi.fn(async () => {
      if (brand instanceof Error) throw brand;
      return brand;
    }),
  };
  const renderer = new PdfLibDocumentRenderingAdapter();
  const render = vi.spyOn(renderer, 'renderGenerated');
  const svc = new SignTemplateFillService(documents, branding, renderer);
  return { svc, documents, branding, render };
}

describe('A2-5 — the template list: keys from documents-service, organization values from branding', () => {
  it('fills the ORGANIZATION variables the branding has (else SENDER), exactly as the list carried them before', async () => {
    const h = harness();
    const out = await h.svc.list({ tenant_id: TENANT, requestId: 'r' });
    expect(out.items[0]?.variables).toEqual([
      { key: 'organization.name', label: 'Organization name', group: 'Organization', source: 'ORGANIZATION', value: 'Acme Branded Staffing' },
      { key: 'organization.city', label: 'City', group: 'Organization', source: 'ORGANIZATION', value: 'Springfield' },
      { key: 'talent.full_name', label: 'Talent full name', group: 'Talent', source: 'SENDER', value: null },
    ]);
    expect(h.branding.read).toHaveBeenCalledWith(TENANT, 'r');
  });

  it('a role lookup (organization_values: false) never reads the branding', async () => {
    const h = harness();
    await h.svc.list({ tenant_id: TENANT, requestId: 'r', organization_values: false });
    expect(h.branding.read).not.toHaveBeenCalled();
  });
});

describe('A2-3 / A2-5 — preview and "Use" filled in Sign', () => {
  it('preview: the approved template for the chosen id (letterhead only with the PDF), values filled locally, a Business header', async () => {
    const h = harness();
    const out = await h.svc.preview({ tenant_id: TENANT, template_id: TEMPLATE, values: { 'talent.full_name': 'Jordan Signer' }, include_pdf: false, actor_id: USER, requestId: 'r' });
    expect(h.documents.approved).toHaveBeenCalledWith({ tenant_id: TENANT, template_id: TEMPLATE, letterhead: false, actor_id: USER, requestId: 'r' });
    expect(out.letterhead).toEqual({ organization_name: 'Acme Branded Staffing', logo_available: true });
    expect(JSON.stringify(out.blocks)).toContain('Acme Branded Staffing represents Jordan Signer.');
    expect(out.pdf_base64).toBeNull();
    // One organization-branding read for the request.
    expect(h.branding.read).toHaveBeenCalledTimes(1);
    await h.svc.preview({ tenant_id: TENANT, template_id: TEMPLATE, values: {}, include_pdf: true, actor_id: USER, requestId: 'r2' });
    expect(h.documents.approved).toHaveBeenLastCalledWith(expect.objectContaining({ letterhead: true }));
  });

  // TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 5, L-2 — now from the contract's owner name (A2-5).
  it('a PERSONAL header is the Personal workspace label from the branding owner name, never the stored handle', async () => {
    const h = harness(PERSONAL);
    const out = await h.svc.preview({ tenant_id: TENANT, template_id: TEMPLATE, values: {}, include_pdf: false, actor_id: USER, requestId: 'r' });
    expect(out.letterhead).toEqual({ organization_name: 'Deepika Rao — Personal', logo_available: false });
    // The organization value bound into the document is the plain holder name (TEMPLATES-PARITY-1 L-2).
    expect(JSON.stringify(out.blocks)).toContain('Deepika Rao represents');
    expect(JSON.stringify(out)).not.toContain('(Personal');
  });

  it('"Use": letterhead asked, every value filled (organization from branding, sender values), the PDF made, nothing stored', async () => {
    const h = harness();
    const out = await h.svc.render({ tenant_id: TENANT, template_id: TEMPLATE, values: { 'talent.full_name': 'Jordan Signer' }, actor_id: USER, requestId: 'r' });
    expect(h.documents.approved).toHaveBeenCalledWith({ tenant_id: TENANT, template_id: TEMPLATE, letterhead: true, actor_id: USER, requestId: 'r' });
    expect(Buffer.from(out.bytes).subarray(0, 5).toString()).toBe('%PDF-');
    expect(out).toMatchObject({ template_id: TEMPLATE, template_version_id: VERSION, version_number: 3, title: 'Right to Represent', signing: null });
    expect(out.signature_fields.map((f) => f.field_type)).toEqual(['SIGNATURE', 'SIGN_DATE']);
    expect(JSON.stringify(h.render.mock.calls[0]?.[0])).toContain('Acme Branded Staffing represents Jordan Signer.');
    // An organization value from the sender is refused (it comes from the profile).
    await expect(
      h.svc.render({ tenant_id: TENANT, template_id: TEMPLATE, values: { 'talent.full_name': 'J', 'organization.name': 'Spoofed Co' }, actor_id: USER, requestId: 'r' }),
    ).rejects.toMatchObject({ statusCode: 422, context: { details: { reason: 'variable_not_sender_fillable' } } });
  });
});

describe('A2 acceptance 5 — documents-service or org-service down: a clear 503, nothing is created or sent', () => {
  const unavailable = (code: 'DOCUMENTS_SERVICE_UNAVAILABLE' | 'ORG_SERVICE_UNAVAILABLE') => new AramoError(code, 'down', 503, { requestId: 'r', details: { reason: 'unreachable' } });

  it('the fill-in fails closed with the service\'s 503', async () => {
    const docsDown = harness(BRAND, { approved: vi.fn(async () => Promise.reject(unavailable('DOCUMENTS_SERVICE_UNAVAILABLE'))) });
    await expect(docsDown.svc.render({ tenant_id: TENANT, template_id: TEMPLATE, values: {}, actor_id: USER, requestId: 'r' })).rejects.toMatchObject({ code: 'DOCUMENTS_SERVICE_UNAVAILABLE', statusCode: 503 });
    expect(docsDown.render).not.toHaveBeenCalled();
    const orgDown = harness(unavailable('ORG_SERVICE_UNAVAILABLE'));
    await expect(orgDown.svc.render({ tenant_id: TENANT, template_id: TEMPLATE, values: {}, actor_id: USER, requestId: 'r' })).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE', statusCode: 503 });
    await expect(orgDown.svc.preview({ tenant_id: TENANT, template_id: TEMPLATE, values: {}, include_pdf: false, actor_id: USER, requestId: 'r' })).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE' });
    expect(orgDown.render).not.toHaveBeenCalled();
  });

  it('from-template: the refusal reaches the sender before any envelope, document or recipient is written', async () => {
    for (const code of ['DOCUMENTS_SERVICE_UNAVAILABLE', 'ORG_SERVICE_UNAVAILABLE'] as const) {
      const port = { list: vi.fn(async () => ({ items: [{ template_id: TEMPLATE, signing: null } as never], unavailable: [] })), preview: vi.fn(), render: vi.fn(async () => Promise.reject(unavailable(code))) };
      const repo = { createDraft: vi.fn(), addDraftCoreRefDocument: vi.fn(), bindTemplateDraft: vi.fn() };
      const envelopes = { attachTemplateDocument: vi.fn(), replaceRecipients: vi.fn(), replaceFields: vi.fn(), detail: vi.fn(), selfRecipient: vi.fn(async () => ({ name: 'Me', email: 'me@x.test' })) };
      const svc = new SenderTemplatesService(
        port as never,
        new SignFeatureGate({ [SIGN_TEMPLATES_FEATURE]: 'AVAILABLE' }),
        { assertCanAuthor: vi.fn(async () => undefined) } as never,
        repo as never,
        envelopes as never,
        { of: vi.fn(async () => ({ kind: 'INCLUDED', plan_key: 'aramo-sign-standard-business-v1' })) } as never,
      );
      const auth = { sub: USER, tenant_id: TENANT, scopes: ['sign:envelope:create', 'document_template:read'], consumer_type: 'sign' } as unknown as AuthContextType;
      for (const body of [{ template_id: TEMPLATE }, { template_id: TEMPLATE, mode: 'self' }]) {
        await expect(svc.createEnvelope(auth, body, 'r')).rejects.toMatchObject({ code, statusCode: 503 });
      }
      expect(repo.createDraft).not.toHaveBeenCalled();
      expect(envelopes.attachTemplateDocument).not.toHaveBeenCalled();
      expect(envelopes.replaceRecipients).not.toHaveBeenCalled();
    }
  });
});
