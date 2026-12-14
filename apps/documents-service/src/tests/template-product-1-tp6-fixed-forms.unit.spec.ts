import { createHash } from 'node:crypto';

import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { FIXED_FORM_SCHEMA_V1, type PublishedFixedForm, type TemplateAuditPort } from '@aramo/documents';
import { PdfLibDocumentRenderingAdapter, findPdfAttachment, stampFixedFormValues, stampTextInBox } from '@aramo/documents-rendering';
import { TemplateFill, TemplateProvidedBindingService, approvedForFill, fillListedVariables, fixedFormStampsOf } from '@aramo/template-fill';
import { PDFDocument, PDFName, PDFString, StandardFonts } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';

import { PlatformFixedFormsController } from '../app/document-templates-platform/platform-fixed-forms.controller.js';
import { acceptFixedFormPdf } from '../app/documents/fixed-form-pdf.js';
import { FixedFormService, fixedFormContentOf, parseFieldInput } from '../app/documents/fixed-form.service.js';
import { SignFixedFormsService } from '../app/documents/sign-fixed-forms.service.js';
import { SignTemplateLibraryService } from '../app/documents/sign-template-library.service.js';
import { TenantFixedFormsController } from '../app/documents/tenant-fixed-forms.controller.js';

// TEMPLATE-PRODUCT-1 (Implementation Directive v1.0 LOCKED) §7 — fixed legal forms, unit level:
//   §7.1 the PDF gate (PDF only, 10 MB, must parse, no active content — also inside compressed
//        object streams);
//   §7.2 the field / layout shape and the fixed-form preview gate;
//   §7.3 tenant visibility (entitlement filter, Hide / Show audited, refused without audit);
//   §7.4 Sign: hidden forms never listed, "Use" prints the prefilled values on the stored PDF of the
//        exact version, the library delegates fixed forms at the TP-4 seam.
// Documents Amendment A2-1 / A2-3 / A2-6 — documents-service hands the chosen form out through the
// read-only approved-template contract (SignFixedFormsService.approved: the sha-verified PDF, the
// field map, the catalog); Aramo Sign prints the values and keeps the PDF itself (TemplateFill). The
// §7.4 assertions run on that split: same PDF, same fields, nothing written by documents-service.

const TENANT = '01900000-0000-7000-8000-0000000006a1';
const ACTOR = '01900000-0000-7000-8000-0000000006a2';
const TEMPLATE = '01900000-0000-7000-8000-0000000006b1';
const VERSION = '01900000-0000-7000-8000-0000000006b2';
const TYPE = '01900000-0000-7000-8000-0000000006c1';
const ASSET = '01900000-0000-7000-8000-0000000006d1';

async function pdfBytes(pages = 1, mutate?: (d: PDFDocument) => void, useObjectStreams = false): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) d.addPage([612, 792]);
  mutate?.(d);
  return d.save({ useObjectStreams });
}

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AramoError) return String((e.context?.details as { reason?: string } | undefined)?.reason ?? e.code);
    throw e;
  }
  throw new Error('expected a refusal');
}

const SIGNING = { roles: [{ role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 }], routing_mode: 'PARALLEL' };

describe('TEMPLATE-PRODUCT-1 TP-6 §7.1 — the official PDF gate', () => {
  it('accepts a plain PDF and measures its pages', async () => {
    const bytes = await pdfBytes(2);
    const out = await acceptFixedFormPdf(bytes, 'r');
    expect(out.page_count).toBe(2);
    expect(out.pages).toEqual([
      { width: 612, height: 792 },
      { width: 612, height: 792 },
    ]);
    expect(out.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(out.byte_size).toBe(bytes.byteLength);
  });

  it('refuses a file that is not a PDF, an empty file and one over 10 MB', async () => {
    expect(await reason(acceptFixedFormPdf(new Uint8Array(Buffer.from('hello world')), 'r'))).toBe('pdf_invalid');
    expect(await reason(acceptFixedFormPdf(new Uint8Array(0), 'r'))).toBe('pdf_invalid');
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set(Buffer.from('%PDF-1.7'));
    expect(await reason(acceptFixedFormPdf(big, 'r'))).toBe('pdf_too_large');
  });

  it('refuses active content in plain bytes (JavaScript open action)', async () => {
    const bytes = await pdfBytes(1, (d) => {
      d.catalog.set(PDFName.of('OpenAction'), d.context.obj({ S: 'JavaScript', JS: 'app.alert(1)' }));
    });
    expect(await reason(acceptFixedFormPdf(bytes, 'r'))).toBe('pdf_unsafe');
  });

  it('refuses active content hidden in a compressed object stream (deep scan)', async () => {
    const bytes = await pdfBytes(
      1,
      (d) => {
        d.getPage(0).node.set(PDFName.of('AA'), d.context.obj({ O: d.context.obj({ S: 'SubmitForm' }) }));
      },
      true,
    );
    // The raw bytes no longer show the key (it sits in a Flate object stream)…
    expect(Buffer.from(bytes).toString('latin1').includes('/AA')).toBe(false);
    // …the parsed-object scan still refuses it.
    expect(await reason(acceptFixedFormPdf(bytes, 'r'))).toBe('pdf_unsafe');
  });

  it('a refused PDF carries the one classification every UI words from (details.pdf_problem)', async () => {
    const bytes = await pdfBytes(1, (d) => {
      d.catalog.set(PDFName.of('OpenAction'), d.context.obj({ S: 'JavaScript', JS: 'app.alert(1)' }));
    });
    const err = await acceptFixedFormPdf(bytes, 'r').then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AramoError);
    const details = (err as AramoError).context?.details as { reason?: string; pdf_problem?: string };
    expect(details).toEqual({ reason: 'pdf_unsafe', pdf_problem: 'scripts' });
  });

  // PDF-ATTACH-1 T-4 — attached files are removed, not refused; the hash is of the stored bytes.
  it('removes an attached file (even inside a compressed object stream) and hashes the bytes that are stored', async () => {
    const bytes = await pdfBytes(
      1,
      (d) => {
        const stream = d.context.register(d.context.flateStream('{"c2pa":"manifest"}', { Type: 'EmbeddedFile' }));
        const spec = d.context.register(d.context.obj({ Type: 'Filespec', F: PDFString.of('Content Credentials'), EF: { F: stream } }));
        d.catalog.set(PDFName.of('Names'), d.context.obj({ EmbeddedFiles: { Names: [PDFString.of('Content Credentials'), spec] } }));
        d.catalog.set(PDFName.of('AF'), d.context.obj([spec]));
      },
      true,
    );
    const out = await acceptFixedFormPdf(bytes, 'r');
    expect(out.attachments_removed).toBe(1);
    expect(Buffer.from(out.bytes).equals(Buffer.from(bytes))).toBe(false);
    expect(findPdfAttachment(await PDFDocument.load(out.bytes))).toBeNull();
    expect(out.sha256).toBe(createHash('sha256').update(out.bytes).digest('hex'));
    expect(out.byte_size).toBe(out.bytes.byteLength);
  });

  it('a clean PDF is accepted as uploaded (same bytes, nothing removed)', async () => {
    const bytes = await pdfBytes(1);
    const out = await acceptFixedFormPdf(bytes, 'r');
    expect(out.bytes).toBe(bytes);
    expect(out.attachments_removed).toBe(0);
  });

  it('a digitally signed PDF with an attached file is refused as attachments', async () => {
    const bytes = await pdfBytes(1, (d) => {
      const stream = d.context.register(d.context.flateStream('x', { Type: 'EmbeddedFile' }));
      d.catalog.set(PDFName.of('Names'), d.context.obj({ EmbeddedFiles: { Names: [PDFString.of('x'), d.context.obj({ Type: 'Filespec', EF: { F: stream } })] } }));
      d.catalog.set(PDFName.of('Perms'), d.context.obj({ DocMDP: d.context.obj({ Type: 'Sig', ByteRange: [0, 1, 2, 3] }) }));
    });
    const err = await acceptFixedFormPdf(bytes, 'r').then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as AramoError).context?.details).toEqual({ reason: 'pdf_unsafe', pdf_problem: 'attachments' });
  });

  it('stamping prints the prefilled values; no stamp leaves the bytes unchanged', async () => {
    const bytes = await pdfBytes(1);
    expect(await stampFixedFormValues(bytes, [])).toBe(bytes);
    const stamped = await stampFixedFormValues(bytes, [{ page_number: 0, x: 72, y: 600, width: 200, height: 18, text: 'Nimbus Leasing — 東京' }]);
    expect(stamped.byteLength).toBeGreaterThan(bytes.byteLength);
    expect((await PDFDocument.load(stamped)).getPageCount()).toBe(1);
  });

  // FIELD-PARITY-1 P0-2 — the prefill is drawn by the ONE shared text-in-box stamper (the
  // executed PDF uses the same one): a long value wraps / shrinks / clips inside its box.
  it('prefill uses the shared text-in-box stamper (same bytes as stamping directly)', async () => {
    const bytes = await pdfBytes(1);
    const box = { x: 72, y: 500, width: 140, height: 30 };
    const text = 'Corporate Meeting Minutes of the Board of Directors — 東京 office, held in person and by video';
    const stamped = await stampFixedFormValues(bytes, [{ page_number: 0, ...box, text }]);
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const layout = stampTextInBox(doc.getPage(0), font, box, text);
    const direct = await doc.save({ useObjectStreams: false });
    expect(Buffer.from(stamped).equals(Buffer.from(direct))).toBe(true);
    // The value did not fit one line: it is wrapped (and shrunk) inside the box.
    expect(layout.lines.length).toBeGreaterThan(1);
    expect(layout.size).toBeLessThanOrEqual(11);
    for (const l of layout.lines) {
      expect(l.x + font.widthOfTextAtSize(l.text, layout.size)).toBeLessThanOrEqual(box.x + box.width);
      expect(l.y).toBeGreaterThan(box.y);
      expect(l.y).toBeLessThan(box.y + box.height);
    }
  });
});

describe('TEMPLATE-PRODUCT-1 TP-6 §7.2 — fields and layout', () => {
  it('parseFieldInput accepts the six types and refuses anything else with a stable reason', () => {
    const f = parseFieldInput({ field_key: 'sig_1', field_type: 'SIGNATURE', signer_role: 'employee', page_number: 0, x: 1.234, y: 2, width: 100, height: 20 }, 0, 'r');
    expect(f).toMatchObject({ field_key: 'sig_1', required: true, binding_key: null, x: 1.23, ordinal: 0 });
    const r = (raw: unknown): string => {
      try {
        parseFieldInput(raw, 0, 'r');
      } catch (e) {
        return String(((e as AramoError).context?.details as { reason: string }).reason);
      }
      return 'ok';
    };
    expect(r({ field_key: 'x', field_type: 'IMAGE', page_number: 0, x: 0, y: 0, width: 9, height: 9 })).toBe('field_type_invalid');
    expect(r({ field_key: 'Bad Key', field_type: 'TEXT', page_number: 0, x: 0, y: 0, width: 9, height: 9 })).toBe('field_key_invalid');
    expect(r({ field_key: 'x', field_type: 'TEXT', page_number: -1, x: 0, y: 0, width: 9, height: 9 })).toBe('field_position_invalid');
    expect(r({ field_key: 'x', field_type: 'TEXT', page_number: 0, x: 0, y: 0, width: 9, height: 9, value: 'v' })).toBe('field_unknown_member');
  });

  // FIELD-PARITY-1 P1-3 — the fixed-form field carries the Sign settings the type takes.
  it('parseFieldInput accepts the Sign settings the type takes and refuses the others with a named reason', () => {
    const at = { page_number: 0, x: 0, y: 0, width: 18, height: 18, signer_role: 'employee' };
    expect(parseFieldInput({ field_key: 'box_a', field_type: 'CHECKBOX', ...at, label: ' Agree ', group_key: 'g', group_rule: 'SELECT_ONE', min_selected: 1 }, 0, 'r')).toMatchObject({
      label: 'Agree',
      group_key: 'g',
      group_rule: 'SELECT_ONE',
      min_selected: 1,
      name_mode: null,
    });
    expect(parseFieldInput({ field_key: 'name', field_type: 'SIGNER_NAME', ...at, name_mode: 'SIGNER_ENTERED' }, 0, 'r')).toMatchObject({ name_mode: 'SIGNER_ENTERED', label: null });
    // NULL settings (the Studio echoes the view back) are accepted on every type.
    expect(parseFieldInput({ field_key: 'sig', field_type: 'SIGNATURE', ...at, label: null, group_key: null, group_rule: null, min_selected: null, name_mode: null }, 0, 'r')).toMatchObject({
      label: null,
      group_key: null,
      group_rule: null,
      min_selected: null,
      name_mode: null,
    });
    const refused = (raw: Record<string, unknown>): { reason: string; field: string } => {
      try {
        parseFieldInput({ field_key: 'f', ...at, ...raw }, 0, 'r');
      } catch (e) {
        const d = (e as AramoError).context?.details as { reason: string; field: string };
        expect((e as AramoError).statusCode).toBe(422);
        return { reason: d.reason, field: d.field };
      }
      return { reason: 'ok', field: '' };
    };
    // FIELD-PARITY-1 P3 — a label applies to every type; group_key still does not apply to TEXT.
    expect(refused({ field_type: 'TEXT', label: 'x' })).toEqual({ reason: 'ok', field: '' });
    expect(refused({ field_type: 'TEXT', group_key: 'g' })).toEqual({ reason: 'field_config_not_applicable', field: 'group_key' });
    expect(refused({ field_type: 'DROPDOWN' })).toEqual({ reason: 'dropdown_choices_invalid', field: 'options' });
    expect(refused({ field_type: 'RADIO', label: 'Yes' })).toEqual({ reason: 'radio_group_required', field: 'group_key' });
    expect(refused({ field_type: 'TEXT', sender_filled: true })).toEqual({ reason: 'sender_filled_not_available', field: 'sender_filled' });
    expect(refused({ field_type: 'SIGNATURE', name_mode: 'SIGNER_ENTERED' })).toEqual({ reason: 'field_config_not_applicable', field: 'name_mode' });
    expect(refused({ field_type: 'SIGNER_NAME', name_mode: 'TYPED' })).toEqual({ reason: 'name_mode_invalid', field: 'name_mode' });
    expect(refused({ field_type: 'CHECKBOX', group_rule: 'SELECT_ONE' })).toEqual({ reason: 'checkbox_group_required', field: 'group_rule' });
    expect(refused({ field_type: 'CHECKBOX', group_key: 'g', group_rule: 'SELECT_ONE', min_selected: 2 })).toEqual({ reason: 'checkbox_group_invalid', field: 'min_selected' });
    expect(refused({ field_type: 'CHECKBOX', payment_amount_minor: 500 })).toEqual({ reason: 'field_unknown_member', field: 'payment_amount_minor' });
  });

  it('fixedFormContentOf parses roles with the shared signing parser (invalid → reported)', () => {
    const ok = fixedFormContentOf({ render_schema_version: FIXED_FORM_SCHEMA_V1, title: 'I-9', pdf: null, signing: SIGNING }, 'x');
    expect(ok.signing_issue).toBeNull();
    expect(ok.content.signing.roles.map((r) => r.role_key)).toEqual(['employee']);
    const bad = fixedFormContentOf({ render_schema_version: FIXED_FORM_SCHEMA_V1, signing: { roles: [], routing_mode: 'PARALLEL' } }, 'Fallback');
    expect(bad.signing_issue).toBe('signing_roles_required');
    expect(bad.content.title).toBe('Fallback');
  });

  function service(over: { fields?: unknown[]; field_schema?: unknown; status?: string; fixed?: boolean } = {}) {
    const version = {
      id: VERSION,
      template_id: TEMPLATE,
      version_number: 1,
      status: over.status ?? 'DRAFT',
      field_schema: over.field_schema ?? { render_schema_version: FIXED_FORM_SCHEMA_V1, title: 'I-9', pdf: null, signing: SIGNING },
      previewed_fingerprint: null,
      content_fingerprint: 'fp',
    };
    const forms = {
      isFixedFormType: vi.fn(async () => over.fixed ?? true),
      getPlatformVersion: vi.fn(async () => ({ version, template: { id: TEMPLATE, name: 'I-9', document_type_id: TYPE } })),
      listFields: vi.fn(async () => over.fields ?? []),
      writePlatformDraft: vi.fn(async () => version),
    };
    const templates = {
      findDocumentTypeTemplateConfig: vi.fn(async () => ({ id: TYPE, active: true, type_class: 'TEMPLATE', template_kind: 'FIXED_FORM', products: ['sign'] })),
      recordPlatformPreview: vi.fn(async () => version),
    };
    const variables = { listActive: vi.fn(async () => [{ key: 'organization.name', label: 'Organization name', group_label: 'Org', data_type: 'TEXT', sample_value: 'Acme', products: ['ats', 'sign'] }]) };
    const svc = new FixedFormService(forms as never, templates as never, variables as never, {} as never);
    return { svc, forms, templates };
  }

  it('saveLayout refuses an invalid role set and duplicate field keys before writing', async () => {
    const { svc, forms } = service();
    expect(await reason(svc.saveLayout({ version_id: VERSION, body: { signing: { roles: [], routing_mode: 'PARALLEL' } }, requestId: 'r' }))).toBe('signing_roles_required');
    const dup = { field_key: 'a', field_type: 'SIGNATURE', signer_role: 'employee', page_number: 0, x: 1, y: 1, width: 50, height: 20 };
    expect(await reason(svc.saveLayout({ version_id: VERSION, body: { fields: [dup, dup] }, requestId: 'r' }))).toBe('field_key_duplicate');
    expect(forms.writePlatformDraft).not.toHaveBeenCalled();
  });

  it('saveLayout writes roles + fields in one draft write', async () => {
    const { svc, forms } = service();
    const f = { field_key: 'a', field_type: 'SIGNATURE', signer_role: 'employee', page_number: 0, x: 1, y: 1, width: 50, height: 20 };
    await svc.saveLayout({ version_id: VERSION, body: { signing: SIGNING, fields: [f] }, requestId: 'r' });
    expect(forms.writePlatformDraft).toHaveBeenCalledWith(
      expect.objectContaining({ version_id: VERSION, field_schema: expect.objectContaining({ signing: SIGNING }), fields: [expect.objectContaining({ field_key: 'a', ordinal: 0 })] }),
    );
  });

  it('a template whose type is not FIXED_FORM is refused (409 not_a_fixed_form)', async () => {
    const { svc } = service({ fixed: false });
    expect(await reason(svc.platformView(VERSION, 'r'))).toBe('not_a_fixed_form');
  });

  it('preview is refused with the issues while the form is incomplete, and records nothing', async () => {
    const { svc, templates } = service();
    let details: Record<string, unknown> = {};
    await svc.preview(VERSION, 'r').catch((e: AramoError) => (details = e.context?.details as Record<string, unknown>));
    expect(details['reason']).toBe('fixed_form_incomplete');
    expect((details['issues'] as Array<{ code: string }>).map((i) => i.code)).toEqual(expect.arrayContaining(['pdf_required', 'fields_required']));
    expect(templates.recordPlatformPreview).not.toHaveBeenCalled();
  });

  it('preview records the §18 preview when the form is complete', async () => {
    const pdf = { asset_id: ASSET, sha256: 'b'.repeat(64), byte_size: 10, page_count: 1, pages: [{ width: 612, height: 792 }] };
    const fields = [{ field_key: 'sig', field_type: 'SIGNATURE', binding_key: null, signer_role: 'employee', required: true, page_number: 0, x: 10, y: 10, width: 100, height: 20, ordinal: 0 }];
    const { svc, templates } = service({ fields, field_schema: { render_schema_version: FIXED_FORM_SCHEMA_V1, title: 'I-9', pdf, signing: SIGNING } });
    const out = await svc.preview(VERSION, 'r');
    expect(out.previewed).toBe(true);
    expect(templates.recordPlatformPreview).toHaveBeenCalledWith(VERSION);
  });

  it('FIELD-PARITY-2 A-4 — the view says whether sender-filled fields are on (the shared flag reader)', async () => {
    const { svc } = service();
    vi.stubEnv('SIGN_SENDER_FILLED_FIELDS_ENABLED', '');
    expect((await svc.platformView(VERSION, 'r')).sender_filled_fields_enabled).toBe(false);
    vi.stubEnv('SIGN_SENDER_FILLED_FIELDS_ENABLED', 'true');
    expect((await svc.platformView(VERSION, 'r')).sender_filled_fields_enabled).toBe(false);
    vi.stubEnv('SIGN_SENDER_FILLED_FIELDS_ENABLED', '1');
    expect((await svc.platformView(VERSION, 'r')).sender_filled_fields_enabled).toBe(true);
    vi.unstubAllEnvs();
  });
});

const platformAuth = { sub: ACTOR, consumer_type: 'platform', tenant_id: TENANT, scopes: [] } as unknown as AuthContextType;
const tenantAuth = { sub: ACTOR, consumer_type: 'recruiter', tenant_id: TENANT, scopes: [] } as unknown as AuthContextType;

describe('TEMPLATE-PRODUCT-1 TP-6 — platform routes', () => {
  it('a tenant token is refused (tier tripwire) and the upload needs base64 content', async () => {
    const forms = { uploadPdf: vi.fn(), platformView: vi.fn() };
    const c = new PlatformFixedFormsController(forms as never);
    await expect(c.view(VERSION, tenantAuth, 'r')).rejects.toMatchObject({ code: 'INSUFFICIENT_PERMISSIONS' });
    await expect(c.uploadPdf(VERSION, { content_base64: '***' }, platformAuth, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(forms.uploadPdf).not.toHaveBeenCalled();
  });
  // PDF-ATTACH-1 ATT-6 — the upload answer carries the count only when something was removed.
  it('the upload answer adds attachments_removed only when attached files were removed', async () => {
    const forms = { uploadPdf: vi.fn(async () => ({ field_import: null, attachments_removed: 2 })), platformView: vi.fn(async () => ({ version_id: VERSION })) };
    const c = new PlatformFixedFormsController(forms as never);
    expect(await c.uploadPdf(VERSION, { content_base64: 'JVBERg==' }, platformAuth, 'r')).toEqual({ version_id: VERSION, attachments_removed: 2 });
    forms.uploadPdf.mockResolvedValueOnce({ field_import: null, attachments_removed: 0 });
    expect(await c.uploadPdf(VERSION, { content_base64: 'JVBERg==' }, platformAuth, 'r')).toEqual({ version_id: VERSION });
  });
});

function published(over: Partial<PublishedFixedForm['template']> = {}): PublishedFixedForm {
  return {
    template: {
      id: TEMPLATE,
      document_type_id: TYPE,
      name: 'Form I-9',
      description: null,
      products: ['sign'],
      current_version_id: VERSION,
      withdraw_effective_at: null,
      updated_at: new Date('2026-11-01T00:00:00Z'),
      ...over,
    },
    version: {
      id: VERSION,
      version_number: 1,
      activated_at: new Date('2026-11-02T00:00:00Z'),
      field_schema: {
        render_schema_version: FIXED_FORM_SCHEMA_V1,
        title: 'Form I-9',
        pdf: { asset_id: ASSET, sha256: 'c'.repeat(64), byte_size: 10, page_count: 1, pages: [{ width: 612, height: 792 }] },
        signing: SIGNING,
      },
    },
    type: { id: TYPE, key: 'I9', name: 'Form I-9', products: ['sign'], category: 'Employment' },
  };
}

describe('TEMPLATE-PRODUCT-1 TP-6 §7.3 — tenant visibility', () => {
  function controller(capabilities: string[], audit?: TemplateAuditPort, hidden = new Map<string, boolean>()) {
    const repo = {
      listPublishedFixedForms: vi.fn(async (i: { products?: readonly string[] }) => ((i.products ?? []).includes('sign') ? [published()] : [])),
      visibilityFor: vi.fn(async () => hidden),
      setVisibility: vi.fn(async () => false),
      listFields: vi.fn(async () => []),
    };
    const entitlements = { getCapabilities: vi.fn(async () => new Set(capabilities)) };
    const c = new TenantFixedFormsController(repo as never, {} as never, entitlements as never, audit);
    return { c, repo };
  }

  it('lists only the forms tagged with a product the tenant is entitled to; shown by default', async () => {
    expect((await controller(['core', 'ats']).c.list(tenantAuth)).items).toEqual([]);
    const items = (await controller(['core', 'sign']).c.list(tenantAuth)).items;
    expect(items).toEqual([expect.objectContaining({ id: TEMPLATE, hidden: false, page_count: 1, version_number: 1 })]);
    const hidden = (await controller(['core', 'sign'], undefined, new Map([[TEMPLATE, true]])).c.list(tenantAuth)).items;
    expect(hidden[0]?.hidden).toBe(true);
  });

  it('Hide writes the tenant row and the governance audit; refused without the audit seam', async () => {
    const audit = { recordGovernance: vi.fn(async () => undefined) } as unknown as TemplateAuditPort;
    const { c, repo } = controller(['core', 'sign'], audit);
    const out = await c.hide(tenantAuth, TEMPLATE, 'r');
    expect(out.hidden).toBe(true);
    expect(repo.setVisibility).toHaveBeenCalledWith({ tenant_id: TENANT, template_id: TEMPLATE, hidden: true, updated_by: ACTOR });
    expect(audit.recordGovernance).toHaveBeenCalledWith(expect.objectContaining({ action: 'fixed_form_hidden', tenant_id: TENANT, subject_id: TEMPLATE }));
    await expect(controller(['core', 'sign']).c.show(tenantAuth, TEMPLATE, 'r')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('a form the tenant is not entitled to reads as not found', async () => {
    const audit = { recordGovernance: vi.fn() } as unknown as TemplateAuditPort;
    await expect(controller(['core', 'ats'], audit).c.hide(tenantAuth, TEMPLATE, 'r')).rejects.toMatchObject({ code: 'TEMPLATE_NOT_FOUND' });
  });
});

describe('TEMPLATE-PRODUCT-1 TP-6 §7.4 — Sign', () => {
  async function sign(opts: { hidden?: boolean; fields?: unknown[] } = {}) {
    const source = await pdfBytes(1);
    const sha = createHash('sha256').update(source).digest('hex');
    const form = published();
    (form.version.field_schema as { pdf: { sha256: string } }).pdf.sha256 = sha;
    const fields = opts.fields ?? [
      { field_key: 'sig', field_type: 'SIGNATURE', binding_key: null, signer_role: 'employee', required: true, page_number: 0, x: 72, y: 72, width: 160, height: 32, ordinal: 0 },
      { field_key: 'employer', field_type: 'TEXT', binding_key: 'organization.name', signer_role: null, required: true, page_number: 0, x: 72, y: 600, width: 200, height: 18, ordinal: 1 },
    ];
    const forms = {
      listPublishedFixedForms: vi.fn(async () => [form]),
      listFixedFormTypes: vi.fn(async () => [form.type]),
      visibilityFor: vi.fn(async () => new Map(opts.hidden ? [[TEMPLATE, true]] : [])),
      listFields: vi.fn(async () => fields),
      getPlatformTemplate: vi.fn(async () => ({ id: TEMPLATE, document_type_id: TYPE })),
      isFixedFormType: vi.fn(async () => true),
      writeFrozenRevision: vi.fn(),
    };
    const service = { readPdf: vi.fn(async () => Buffer.from(source)), allowedVariables: vi.fn(async () => [{ key: 'organization.name', label: 'Organization name', group: 'Org', data_type: 'TEXT', sample_value: null }]) };
    const templates = { listFieldDefinitionsOwnerAware: vi.fn(async () => fields) };
    const svc = new SignFixedFormsService({ forms: forms as never, service: service as never, templates: templates as never });
    // Aramo Sign's side: the contract answer over the wire, decoded and filled with the SAME code.
    const org = new Map([['organization.name', 'Nimbus Leasing']]);
    const fill = new TemplateFill({ binding: new TemplateProvidedBindingService({ read: async () => null }), renderer: new PdfLibDocumentRenderingAdapter() });
    const approved = async () => {
      const decoded = approvedForFill(JSON.parse(JSON.stringify(await svc.approved({ tenant_id: TENANT, template_id: TEMPLATE, requestId: 'r' }))));
      if (decoded === null) throw new Error('the fixed-form answer does not decode');
      return decoded;
    };
    const use = async (values: Record<string, string> = {}) => fill.render({ approved: await approved(), values, org, tenant_id: TENANT, requestId: 'r' });
    const preview = async (values: Record<string, string> = {}) =>
      fill.preview({ approved: await approved(), values, include_pdf: false, org, letterhead: { organization_name: 'Nimbus Leasing', logo_available: true }, tenant_id: TENANT, requestId: 'r' });
    return { svc, forms, service, use, preview, approved, sha, source, org };
  }

  it('lists a visible form tagged sign as FIXED_FORM with its roles; a hidden form is never listed', async () => {
    const { svc, org } = await sign();
    const items = await svc.list(TENANT);
    expect(items).toEqual([
      expect.objectContaining({ template_id: TEMPLATE, owner_scope: 'PLATFORM', resolution: 'AVAILABLE', template_kind: 'FIXED_FORM', signer_role_count: 1 }),
    ]);
    // A2-5 — documents-service lists the variable keys only; Aramo Sign fills the organization value
    // from the organization-branding contract, giving exactly the variable the list carried before.
    expect(items[0]?.variables).toEqual([{ key: 'organization.name', label: 'Organization name', group: 'Org', source: 'ORGANIZATION', value: null }]);
    expect(fillListedVariables(items[0]!.variables, org)).toEqual([{ key: 'organization.name', label: 'Organization name', group: 'Org', source: 'ORGANIZATION', value: 'Nimbus Leasing' }]);
    expect(await (await sign({ hidden: true })).svc.list(TENANT)).toEqual([]);
    await expect((await sign({ hidden: true })).svc.approved({ tenant_id: TENANT, template_id: TEMPLATE, requestId: 'r' })).rejects.toMatchObject({ code: 'TEMPLATE_NOT_FOUND' });
  });

  it('the approved answer is the stored PDF (sha-verified), the field map and the catalog — read-only', async () => {
    const { svc, forms, service, sha, source } = await sign();
    const out = await svc.approved({ tenant_id: TENANT, template_id: TEMPLATE, requestId: 'r' });
    expect(out).toMatchObject({ template_id: TEMPLATE, template_version_id: VERSION, owner_scope: 'PLATFORM', letterhead: null });
    expect(out.details?.fixed_form).toMatchObject({ pdf_sha256: sha, signing: { roles: [expect.objectContaining({ role_key: 'employee' })] } });
    expect(Buffer.from(out.details!.fixed_form!.pdf_base64, 'base64')).toEqual(Buffer.from(source));
    expect(out.details?.field_definitions.map((f) => [f.field_key, f.binding_key])).toEqual([['sig', null], ['employer', 'organization.name']]);
    expect(out.details?.variable_catalog).toEqual([{ key: 'organization.name', label: 'Organization name', group: 'Org', sample: '', classification: 'ORGANIZATION' }]);
    expect(service.readPdf).toHaveBeenCalledTimes(1);
    expect(forms.writeFrozenRevision).not.toHaveBeenCalled();
  });

  it('"Use" prints the prefilled value on the stored PDF of the version; only signer fields go back', async () => {
    const { use, source, forms } = await sign();
    const out = await use();
    expect(out).toMatchObject({ template_id: TEMPLATE, template_version_id: VERSION, template_kind: 'FIXED_FORM', signature_fields: [] });
    expect(out.bytes.byteLength).toBeGreaterThan(source.byteLength); // the org name is printed
    expect(createHash('sha256').update(out.bytes).digest('hex')).toBe(out.sha256);
    expect(out.field_definitions.map((f) => f.field_key)).toEqual(['sig']);
    expect(out.signing?.roles.map((r) => r.role_key)).toEqual(['employee']);
    expect(fixedFormStampsOf((await (await sign()).approved()).details.field_definitions, new Map([['organization.name', 'Nimbus Leasing']])).prefilled_keys).toEqual(['organization.name']);
    expect(forms.writeFrozenRevision).not.toHaveBeenCalled();
  });

  // FIXED-PREVIEW-1 FP-1 — the preview carries the official PDF with what is known so far.
  it('preview carries the official PDF with the known values printed, and writes nothing', async () => {
    const { preview, source, forms } = await sign();
    const out = await preview();
    expect(out).toMatchObject({ template_id: TEMPLATE, template_kind: 'FIXED_FORM', html: null, blocks: [] });
    const pdf = Buffer.from(out.pdf_base64 ?? '', 'base64');
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.byteLength).toBeGreaterThan(source.byteLength); // the org name is printed
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(1);
    expect(out.letterhead).toEqual({ organization_name: 'Nimbus Leasing', logo_available: false });
    expect(forms.writeFrozenRevision).not.toHaveBeenCalled();
  });

  it('preview never refuses a missing value — the field is left blank (render keeps its own check)', async () => {
    const fields = [
      { field_key: 'sig', field_type: 'SIGNATURE', binding_key: null, signer_role: 'employee', required: true, page_number: 0, x: 72, y: 72, width: 160, height: 32, ordinal: 0 },
      { field_key: 'start', field_type: 'TEXT', binding_key: 'offer.start_date', signer_role: null, required: true, page_number: 0, x: 72, y: 600, width: 200, height: 18, ordinal: 1 },
    ];
    const { preview, use, source } = await sign({ fields });
    const out = await preview();
    expect(Buffer.from(out.pdf_base64 ?? '', 'base64')).toEqual(Buffer.from(source)); // nothing to print → the stored bytes
    const typed = await preview({ 'offer.start_date': '2027-01-04' });
    expect(Buffer.from(typed.pdf_base64 ?? '', 'base64').byteLength).toBeGreaterThan(source.byteLength);
    await expect(use()).rejects.toMatchObject({ code: 'RTR_TEMPLATE_BINDING_MISSING' });
  });

  // FIELD-PARITY-1 P1-4 — the settings travel to Sign with each signer field.
  it('"Use" returns each signer field with its Sign settings (NULL when unset)', async () => {
    const base = { binding_key: null, signer_role: 'employee', required: false, page_number: 0, x: 72, y: 72, width: 18, height: 18 };
    const fields = [
      { field_key: 'sig', field_type: 'SIGNATURE', ...base, required: true, width: 160, height: 32, ordinal: 0 },
      { field_key: 'box', field_type: 'CHECKBOX', ...base, ordinal: 1, label: 'Agree', group_key: 'g', group_rule: 'SELECT_ANY', min_selected: 1, name_mode: null },
      { field_key: 'nm', field_type: 'SIGNER_NAME', ...base, ordinal: 2, label: null, group_key: null, group_rule: null, min_selected: null, name_mode: 'SIGNER_ENTERED' },
    ];
    const { use } = await sign({ fields });
    const out = await use();
    expect(out.field_definitions).toEqual([
      expect.objectContaining({ field_key: 'sig', label: null, group_key: null, group_rule: null, min_selected: null, name_mode: null }),
      expect.objectContaining({ field_key: 'box', label: 'Agree', group_key: 'g', group_rule: 'SELECT_ANY', min_selected: 1, name_mode: null }),
      expect.objectContaining({ field_key: 'nm', label: null, name_mode: 'SIGNER_ENTERED' }),
    ]);
  });

  // A2-6 — replaced "a replayed key returns the same frozen revision": nothing is frozen any more; the
  // same request gives the same bytes (the PDF is deterministic) and writes nothing either time.
  it('the same "Use" twice gives the same PDF bytes and writes nothing', async () => {
    const { use, forms } = await sign();
    const [a, b] = [await use(), await use()];
    expect(Buffer.from(b.bytes)).toEqual(Buffer.from(a.bytes));
    expect(forms.writeFrozenRevision).not.toHaveBeenCalled();
  });

  it('the Sign library delegates fixed forms at the TP-4 seam (list appends, the chosen form answers from the fixed-form path)', async () => {
    const fixedForms = {
      list: vi.fn(async () => [{ template_id: TEMPLATE } as never]),
      handles: vi.fn(async (id: string) => id === TEMPLATE),
      approved: vi.fn(async () => ({ template_id: TEMPLATE, details: { document_type: { id: TYPE } } }) as never),
    };
    const lib = new SignTemplateLibraryService({
      templates: { listConfiguredTemplateTypes: vi.fn(async () => []), masterViewsForTenant: vi.fn(async () => new Map()) } as never,
      resolver: {} as never,
      binding: {} as never,
      tenants: { read: vi.fn(async () => ({ tenant_id: TENANT, kind: 'PERSONAL', status: 'ACTIVE', is_active: true })) } as never,
      caps: { isConfigurable: vi.fn(async () => true) } as never,
      fixedForms: fixedForms as never,
    });
    expect((await lib.list({ tenant_id: TENANT, client_id: null, requestId: 'r' })).items).toEqual([{ template_id: TEMPLATE }]);
    const chosen = await lib.choose({ tenant_id: TENANT, template_id: TEMPLATE, document_type_id: null, client_id: null, product: 'sign', requestId: 'r' });
    expect(chosen).toMatchObject({ kind: 'FIXED_FORM', response: { template_id: TEMPLATE } });
    expect(fixedForms.approved).toHaveBeenCalledTimes(1);
    // A form of another type than the one named is not usable.
    await expect(lib.choose({ tenant_id: TENANT, template_id: TEMPLATE, document_type_id: VERSION, client_id: null, product: 'sign', requestId: 'r' })).rejects.toMatchObject({ code: 'TEMPLATE_NOT_FOUND' });
  });
});
