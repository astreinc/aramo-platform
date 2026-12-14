import { createHash } from 'node:crypto';

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import { prepareFixedFormPdf } from '../app/documents/fixed-form-pdf.js';

// FORM-FLATTEN-1 (LOCKED) FF-3 — an Aramo fixed form uploaded WITHOUT "import fields" is stored
// with its live form drawn into its pages (the cause of envelope 11bb8166). The gate decides
// exactly as before (a refused file stays refused); the stored hash / size / pages are those of
// the bytes stored.

const N = PDFName.of;

async function fillable(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const f = doc.getForm().createTextField('company.name');
  f.setText('Prefilled');
  f.addToPage(page, { x: 50, y: 680, width: 220, height: 20 });
  return doc.save();
}

async function live(bytes: Uint8Array): Promise<boolean> {
  return (await PDFDocument.load(bytes)).catalog.lookup(N('AcroForm')) !== undefined;
}

const OFF = { import_fields: false, apply_text_tags: false };

describe('FF-3 — the fixed-form upload without import', () => {
  it('stores the form flattened, with the hash and size of the stored bytes', async () => {
    const out = await prepareFixedFormPdf(await fillable(), OFF, new Set(), 'r');
    expect(await live(out.bytes)).toBe(false);
    expect(out.accepted.bytes).toBe(out.bytes);
    expect(out.accepted.sha256).toBe(createHash('sha256').update(out.bytes).digest('hex'));
    expect(out.accepted.byte_size).toBe(out.bytes.byteLength);
    expect(out.accepted.page_count).toBe(1);
  });

  it('a PDF without a form is stored exactly as accepted', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const plain = await doc.save();
    const out = await prepareFixedFormPdf(plain, OFF, new Set(), 'r');
    expect(Buffer.from(out.bytes)).toEqual(Buffer.from(plain));
  });

  it('the gate still refuses active content first (the flatten never turns a refusal into an acceptance)', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const f = doc.getForm().createTextField('x');
    f.addToPage(page, { x: 50, y: 680, width: 220, height: 20 });
    const widget = f.acroField.getWidgets()[0]!;
    widget.dict.set(N('AA'), doc.context.obj({ K: doc.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }) }));
    await expect(prepareFixedFormPdf(await doc.save(), OFF, new Set(), 'r')).rejects.toMatchObject({ context: { details: { reason: 'pdf_unsafe' } } });
  });

  it('a form carrying a digital signature is kept as uploaded', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    doc.getForm().createTextField('x').addToPage(page, { x: 50, y: 680, width: 220, height: 20 });
    const ctx = doc.context;
    const sig = ctx.obj({ FT: 'Sig', T: PDFString.of('sig'), Type: 'Annot', Subtype: 'Widget', Rect: [50, 100, 250, 140], F: 4, P: page.ref });
    sig.set(N('V'), ctx.obj({ Type: 'Sig', Filter: 'Adobe.PPKLite' }));
    const ref = ctx.register(sig);
    doc.catalog.lookup(N('AcroForm'), PDFDict).lookup(N('Fields'), PDFArray).push(ref);
    page.node.Annots()!.push(ref);
    const out = await prepareFixedFormPdf(await doc.save(), OFF, new Set(), 'r');
    expect(await live(out.bytes)).toBe(true);
  });
});
