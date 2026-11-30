import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString, type PDFPage } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import { PdfLibDocumentRenderingAdapter, flattenPdfForm, formWidgetCount } from '../index.js';

// FORM-FLATTEN-1 (Aramo-Sign-Form-Flatten-1-Directive-v1_0-LOCKED) FF-1 / FF-2 / FF-4 — a
// fillable PDF's live form is drawn into its pages so a viewer never paints an empty field over
// what Sign draws (envelope 11bb8166: 170 widgets over the signatures).

const N = PDFName.of;

async function fillablePdf(opts: { signedSignature?: boolean } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();
  const name = form.createTextField('company.name');
  name.setText('Prefilled Pvt Ltd');
  name.addToPage(page, { x: 50, y: 680, width: 220, height: 20 });
  form.createCheckBox('agree').addToPage(page, { x: 50, y: 640, width: 12, height: 12 });
  if (opts.signedSignature === true) addSignedSignature(doc, page);
  return doc.save();
}

function addSignedSignature(doc: PDFDocument, page: PDFPage): void {
  const ctx = doc.context;
  const field = ctx.obj({ FT: 'Sig', T: PDFString.of('sig'), Type: 'Annot', Subtype: 'Widget', Rect: [50, 100, 250, 140], F: 4, P: page.ref });
  field.set(N('V'), ctx.obj({ Type: 'Sig', Filter: 'Adobe.PPKLite' }));
  const ref = ctx.register(field);
  doc.catalog.lookup(N('AcroForm'), PDFDict).lookup(N('Fields'), PDFArray).push(ref);
  const annots = page.node.Annots() ?? ctx.obj([]);
  annots.push(ref);
  page.node.set(N('Annots'), annots);
}

async function plainPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]).drawText('Plain page', { x: 50, y: 700 });
  return doc.save();
}

async function widgetsOf(bytes: Uint8Array): Promise<{ acroForm: boolean; widgets: number }> {
  const doc = await PDFDocument.load(bytes);
  let widgets = 0;
  for (const p of doc.getPages()) {
    const annots = p.node.lookup(N('Annots'));
    if (annots instanceof PDFArray) {
      for (const a of annots.asArray()) {
        const d = doc.context.lookup(a);
        if (d instanceof PDFDict && String(d.lookup(N('Subtype'))) === '/Widget') widgets += 1;
      }
    }
  }
  return { acroForm: doc.catalog.lookup(N('AcroForm')) !== undefined, widgets };
}

describe('FF-1 flattenPdfForm', () => {
  it('draws a live form into its pages: no /AcroForm, no widgets, more page content', async () => {
    const src = await fillablePdf();
    expect(await widgetsOf(src)).toEqual({ acroForm: true, widgets: 2 });
    const out = await flattenPdfForm(src);
    expect(out).toMatchObject({ changed: true, widgets: 2 });
    expect(await widgetsOf(out.bytes)).toEqual({ acroForm: false, widgets: 0 });
    // The prefilled value's appearance became page content (a form XObject per widget).
    const page = (await PDFDocument.load(out.bytes)).getPage(0);
    const xobjects = page.node.Resources()?.lookup(N('XObject'));
    expect(xobjects instanceof PDFDict ? xobjects.keys().length : 0).toBeGreaterThan(0);
  });

  it('a PDF without a form, or bytes pdf-lib cannot load, come back as the SAME bytes', async () => {
    const plain = await plainPdf();
    const out = await flattenPdfForm(plain);
    expect(out.changed).toBe(false);
    expect(out.bytes).toBe(plain);
    const junk = new Uint8Array([1, 2, 3]);
    expect((await flattenPdfForm(junk)).bytes).toBe(junk);
  });

  it('keepSigned (uploads) leaves a form carrying a digital signature as it is; without it the form is flattened', async () => {
    const signed = await fillablePdf({ signedSignature: true });
    const kept = await flattenPdfForm(signed, { keepSigned: true });
    expect(kept.changed).toBe(false);
    expect(kept.bytes).toBe(signed);
    expect((await flattenPdfForm(signed)).changed).toBe(true);
  });
});

describe('FF-2 executed render on a fillable source', () => {
  it('the signed copy has no widgets left to cover the drawn values', async () => {
    const out = await new PdfLibDocumentRenderingAdapter().prepareFromSource(await fillablePdf(), [
      { field_key: 'sig', page_number: 0, x: 60, y: 300, kind: 'TEXT', value: 'Ravi Kumar', width: 200, height: 24 },
    ]);
    expect(await widgetsOf(out.bytes)).toEqual({ acroForm: false, widgets: 0 });
  });

  it('a source without a form renders exactly as before (flattening is a no-op)', async () => {
    const plain = await plainPdf();
    const placements = [{ field_key: 'sig', page_number: 0, x: 60, y: 300, kind: 'TEXT' as const, value: 'Ravi Kumar', width: 200, height: 24 }];
    const a = await new PdfLibDocumentRenderingAdapter().prepareFromSource(plain, placements);
    const b = await new PdfLibDocumentRenderingAdapter().prepareFromSource(plain, placements);
    expect(a.sha256).toBe(b.sha256);
    expect(await widgetsOf(a.bytes)).toEqual({ acroForm: false, widgets: 0 });
  });
});

describe('FF-4 formWidgetCount (read-only)', () => {
  it('counts live widgets and reports a signed signature field; 0 for a plain PDF', async () => {
    expect(await formWidgetCount(await fillablePdf())).toEqual({ widgets: 2, signed: false });
    expect(await formWidgetCount(await fillablePdf({ signedSignature: true }))).toEqual({ widgets: 3, signed: true });
    expect(await formWidgetCount(await plainPdf())).toEqual({ widgets: 0, signed: false });
  });
});
