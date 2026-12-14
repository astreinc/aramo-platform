import { createHash } from 'node:crypto';

import { Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { PdfLibDocumentRenderingAdapter, type RenderModel } from '@aramo/documents-rendering';
import { ApprovedTemplateService } from '@aramo/documents-runtime';
import { RTR_HTML_V3 } from '@aramo/template-content';
import { approvedForFill, TemplateFill, TemplateProvidedBindingService, type ApprovedForFill } from '@aramo/template-fill';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { parseHtmlContent, type RtrTemplateContentHtmlV1 } from '@aramo/template-html';

// FIXED-PREVIEW-1 Amendment A1 (LOCKED) A1-1 — an editable template's preview PDF (the app's
// preview): the SAME binding + renderer as "Use", from the values the html preview shows
// (catalog samples for blanks), letterhead read-only, and NOTHING written.
// Documents Amendment A2-3 / A2-2 — the preview is made by Aramo Sign with the shared fill-in
// (TemplateFill.preview); the letterhead comes from the read-only approved-template contract
// (ApprovedTemplateService). Same assertions, on the code that now does each part.

const T = '01900000-0000-7000-8000-0000000000e1';
const VERSION = '01900000-0000-7000-8000-0000000000e2';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const SIGNING = {
  roles: [
    { role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 },
    { role_key: 'manager', label: 'Manager', kind: 'SIGNER', order: 2 },
  ],
  routing_mode: 'PARALLEL',
};
const html = '<p>I, <span data-field="talent.full_name"></span>, accept. Signed: <span data-sign-field="employee_signature"></span></p>';
const content = parseHtmlContent({ render_schema_version: RTR_HTML_V3, title: 'Offer', html, signing: SIGNING }) as RtrTemplateContentHtmlV1;
const FIELD = {
  field_key: 'employee_signature',
  field_type: 'SIGNATURE',
  binding_key: null,
  signer_role: 'employee',
  required: true,
  ordinal: 0,
  page_number: null,
  x: null,
  y: null,
  width: null,
  height: null,
  label: null,
  group_key: null,
  group_rule: null,
  min_selected: null,
  name_mode: null,
  tooltip: null,
  placeholder: null,
  read_only: false,
  sender_filled: false,
  validation: null,
  font_size: null,
  data_name: null,
  options: null,
  condition: null,
};
const DETAILS = {
  template_kind: 'EDITABLE' as const,
  document_type: { id: 'type', key: 'OFFER', name: 'Offer letter' },
  variable_catalog: [{ key: 'talent.full_name', label: 'Full name', group: 'Talent', sample: '', classification: 'SENDER' as const }],
  unresolvable_keys: [],
  field_definitions: [FIELD],
  fixed_form: null,
};

// The approved-template contract, documents-service side (read-only letterhead, A2-2).
function contract(opts: { owner_scope: 'TENANT' | 'PLATFORM'; logo?: 'ok' | 'refused' | 'none' }) {
  const templates = { createAsset: vi.fn(), findAssetById: vi.fn() };
  const storage = { putArtifact: vi.fn(), getArtifact: vi.fn() };
  const tenantLogo = {
    info: vi.fn(async () => ({ available: opts.logo !== 'none', tenant_name: 'Astre' })),
    capture: vi.fn(),
    read: vi.fn(),
    fetchForPreview: vi.fn(async () => {
      if (opts.logo === 'refused') throw new AramoError('VALIDATION_ERROR', 'no', 422, { details: { reason: 'logo_fetch_failed' } });
      return { bytes: PNG, sha256: createHash('sha256').update(PNG).digest('hex'), mime: 'image/png' as const };
    }),
  };
  const resolved = { template_id: 'tpl', template_version_id: VERSION, template_name: 'Offer', version_number: 1, render_schema_version: RTR_HTML_V3, owner_scope: opts.owner_scope, source: 'TENANT_SELECTION' as const, content };
  const extension = { choose: vi.fn(async () => ({ kind: 'EDITABLE' as const, resolved, document_type: DETAILS.document_type })), editableDetails: vi.fn(async () => DETAILS) };
  const svc = new ApprovedTemplateService({ templates: templates as never, storage: storage as never, tenantLogo: tenantLogo as never, logger: new Logger('spec'), extension });
  const approved = async (): Promise<ApprovedForFill> => {
    const r = await svc.approved({ tenant_id: T, document_type_id: null, product: 'sign', client_id: null, letterhead: true, actor_id: T, template_id: 'tpl' }, 'r');
    // Over the wire (JSON) and decoded exactly as Aramo Sign decodes it.
    const decoded = approvedForFill(JSON.parse(JSON.stringify(r)));
    if (decoded === null) throw new Error('approved answer does not decode');
    return decoded;
  };
  return { approved, templates, storage, tenantLogo };
}

// Aramo Sign's fill-in (the real binding + renderer), observed.
function filler() {
  const binding = new TemplateProvidedBindingService({ read: async () => null });
  const bindSpy = vi.spyOn(binding, 'bindProvided');
  const adapter = new PdfLibDocumentRenderingAdapter();
  const models: RenderModel[] = [];
  const renderer = { renderGenerated: vi.fn(async (m: RenderModel) => (models.push(m), adapter.renderGenerated(m))) };
  const fill = new TemplateFill({ binding, renderer: renderer as never });
  const preview = (approved: ApprovedForFill, values: Record<string, string> = {}) =>
    fill.preview({ approved, values, include_pdf: true, org: new Map(), letterhead: { organization_name: 'Astre', logo_available: true }, tenant_id: T, requestId: 'r' });
  return { preview, bindSpy, models };
}

describe('FIXED-PREVIEW-1 A1-1 — the editable preview PDF', () => {
  it('renders a real PDF with the "Use" binding from the preview values; a blank sample shows its label; nothing is written', async () => {
    const c = contract({ owner_scope: 'TENANT' });
    const f = filler();
    const out = await f.preview(await c.approved());
    const pdf = Buffer.from(out.pdf_base64 ?? '', 'base64');
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect((await PDFDocument.load(pdf)).getPageCount()).toBeGreaterThanOrEqual(1);
    // The blank sample is never sent blank (bindProvided would refuse it): its label stands in.
    expect(f.bindSpy.mock.calls[0]?.[0].values.get('talent.full_name')).toBe('Full name');
    // The inline field rows travel as in "Use".
    expect(f.bindSpy.mock.calls[0]?.[0].inline_fields?.map((x) => x.field_key)).toEqual(['employee_signature']);
    expect(f.models[0]).not.toHaveProperty('bound_html');
    // Nothing is written anywhere (the contract is read-only; the fill-in has no store).
    expect(c.storage.putArtifact).not.toHaveBeenCalled();
    expect(c.templates.createAsset).not.toHaveBeenCalled();
  });

  it('an Aramo default reads the tenant logo for the letterhead without storing it (never capture)', async () => {
    const c = contract({ owner_scope: 'PLATFORM', logo: 'ok' });
    const f = filler();
    await f.preview(await c.approved(), { 'talent.full_name': 'Ravi' });
    expect(c.tenantLogo.fetchForPreview).toHaveBeenCalledWith({ tenant_id: T, requestId: 'r' });
    expect(c.tenantLogo.capture).not.toHaveBeenCalled();
    expect(c.templates.createAsset).not.toHaveBeenCalled();
    expect(f.models[0]?.letterhead).toMatchObject({ image_format: 'PNG' });
  });

  it('a logo that cannot be read means no letterhead (the preview still renders); no logo on record is not fetched', async () => {
    const refused = contract({ owner_scope: 'PLATFORM', logo: 'refused' });
    const f = filler();
    await f.preview(await refused.approved(), { 'talent.full_name': 'Ravi' });
    expect(f.models[0]?.letterhead).toBeUndefined();
    const none = contract({ owner_scope: 'PLATFORM', logo: 'none' });
    await filler().preview(await none.approved(), { 'talent.full_name': 'Ravi' });
    expect(none.tenantLogo.fetchForPreview).not.toHaveBeenCalled();
  });
});
