import { AramoError } from '@aramo/common';
import { PdfLibDocumentRenderingAdapter, type RenderModel } from '@aramo/documents-rendering';
import { RTR_HTML_V3 } from '@aramo/template-content';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';

import { SignTemplateLibraryService } from '../documents/sign-template-library.service.js';
import { parseHtmlContent, type RtrTemplateContentHtmlV1 } from '../rtr/rtr-html-content.js';
import { RtrTemplateBindingService } from '../rtr/rtr-template-binding.service.js';

// FIXED-PREVIEW-1 Amendment A1 (LOCKED) A1-1 — an editable template's preview PDF (the app's
// preview): the SAME binding + renderer as "Use", from the values the html preview shows
// (catalog samples for blanks), letterhead read-only, and NOTHING written.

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
const defs = [{ field_key: 'employee_signature', field_type: 'SIGNATURE', signer_role: 'employee', required: true, page_number: null, x: null, y: null, width: null, height: null }];

type PreviewPdf = (t: string, r: unknown, typeName: string, samples: ReadonlyArray<{ key: string; label: string; value: string }>, requestId: string) => Promise<string>;

function harness(opts: { owner_scope: 'TENANT' | 'PLATFORM'; logo?: 'ok' | 'refused' | 'none' }) {
  const binding = new RtrTemplateBindingService({} as never, {} as never, {} as never, { findBrandingById: async () => null } as never, {} as never);
  const bindSpy = vi.spyOn(binding, 'bindProvided');
  const adapter = new PdfLibDocumentRenderingAdapter();
  const models: RenderModel[] = [];
  const render = {
    renderPreview: vi.fn(async (m: RenderModel) => (models.push(m), (await adapter.renderGenerated(m)).bytes)),
    generateRevision: vi.fn(),
  };
  const templates = { listFieldDefinitionsOwnerAware: vi.fn(async () => defs), createAsset: vi.fn(), findAssetById: vi.fn() };
  const storage = { putArtifact: vi.fn(), getArtifact: vi.fn() };
  const tenantLogo = {
    info: vi.fn(async () => ({ available: opts.logo !== 'none', tenant_name: 'Astre' })),
    capture: vi.fn(),
    read: vi.fn(),
    fetchForPreview: vi.fn(async () => {
      if (opts.logo === 'refused') throw new AramoError('VALIDATION_ERROR', 'no', 422, { details: { reason: 'logo_fetch_failed' } });
      return { bytes: PNG, sha256: 'a'.repeat(64), mime: 'image/png' as const };
    }),
  };
  const documents = { createDocument: vi.fn() };
  const svc = new SignTemplateLibraryService({ binding, render, templates, storage, tenantLogo, documents } as never);
  const resolved = { template_id: 'tpl', template_version_id: 'ver', template_name: 'Offer', owner_scope: opts.owner_scope, content };
  const previewPdf = (svc as unknown as { previewPdf: PreviewPdf }).previewPdf.bind(svc);
  return { previewPdf, resolved, render, templates, storage, tenantLogo, documents, bindSpy, models };
}

describe('FIXED-PREVIEW-1 A1-1 — the editable preview PDF', () => {
  it('renders a real PDF with the "Use" binding from the preview values; a blank sample shows its label; nothing is written', async () => {
    const h = harness({ owner_scope: 'TENANT' });
    const b64 = await h.previewPdf('t', h.resolved, 'Offer letter', [{ key: 'talent.full_name', label: 'Full name', value: '' }], 'r');
    const pdf = Buffer.from(b64, 'base64');
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect((await PDFDocument.load(pdf)).getPageCount()).toBeGreaterThanOrEqual(1);
    // The blank sample is never sent blank (bindProvided would refuse it): its label stands in.
    expect(h.bindSpy.mock.calls[0]?.[0].values.get('talent.full_name')).toBe('Full name');
    // The inline field rows travel as in "Use".
    expect(h.bindSpy.mock.calls[0]?.[0].inline_fields?.map((f) => f.field_key)).toEqual(['employee_signature']);
    expect(h.models[0]).not.toHaveProperty('bound_html');
    expect(h.render.generateRevision).not.toHaveBeenCalled();
    expect(h.documents.createDocument).not.toHaveBeenCalled();
    expect(h.storage.putArtifact).not.toHaveBeenCalled();
    expect(h.templates.createAsset).not.toHaveBeenCalled();
  });

  it('an Aramo default reads the tenant logo for the letterhead without storing it (never capture)', async () => {
    const h = harness({ owner_scope: 'PLATFORM', logo: 'ok' });
    await h.previewPdf('t', h.resolved, 'Offer letter', [{ key: 'talent.full_name', label: 'Full name', value: 'Ravi' }], 'r');
    expect(h.tenantLogo.fetchForPreview).toHaveBeenCalledWith({ tenant_id: 't', requestId: 'r' });
    expect(h.tenantLogo.capture).not.toHaveBeenCalled();
    expect(h.templates.createAsset).not.toHaveBeenCalled();
    expect(h.models[0]?.letterhead).toMatchObject({ image_format: 'PNG' });
  });

  it('a logo that cannot be read means no letterhead (the preview still renders); no logo on record is not fetched', async () => {
    const refused = harness({ owner_scope: 'PLATFORM', logo: 'refused' });
    await refused.previewPdf('t', refused.resolved, 'Offer letter', [{ key: 'talent.full_name', label: 'Full name', value: 'Ravi' }], 'r');
    expect(refused.models[0]?.letterhead).toBeUndefined();
    const none = harness({ owner_scope: 'PLATFORM', logo: 'none' });
    await none.previewPdf('t', none.resolved, 'Offer letter', [{ key: 'talent.full_name', label: 'Full name', value: 'Ravi' }], 'r');
    expect(none.tenantLogo.fetchForPreview).not.toHaveBeenCalled();
  });
});
