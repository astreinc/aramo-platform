import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import { prepareFixedFormPdf } from '../app/documents/fixed-form-pdf.js';

// PDF-ATTACH-1 Amendment A2 (…-Navigation-Open-Action-v1_0-LOCKED) ATT-14 — the console
// fixed-form upload: a PDF that only opens at a page (the EDD DE 4 shape: a fillable form with
// its own scripts and /OpenAction << /S /GoTo /D [p /Fit] >>) is accepted with or without
// "Import fields"; any other open action is still refused. Synthetic fixtures only.

const OFF = { import_fields: false, apply_text_tags: false };
const IMPORT = { import_fields: true, apply_text_tags: false };
const N = PDFName.of;

async function de4Shape(open: 'goto' | 'launch'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.drawText('Employee withholding allowance certificate', { x: 72, y: 700, size: 12 });
  doc.getForm().createTextField('employee_name').addToPage(page, { x: 72, y: 600, width: 200, height: 20 });
  const js = doc.context.register(doc.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }));
  doc.catalog.set(N('Names'), doc.context.obj({ JavaScript: { Names: [PDFString.of('init'), js] } }));
  doc.catalog.set(N('OpenAction'), open === 'goto' ? doc.context.obj({ S: 'GoTo', D: [page.ref, 'Fit'] }) : doc.context.obj({ S: 'Launch', F: PDFString.of('calc.exe') }));
  return doc.save({ useObjectStreams: false });
}

const text = (b: Uint8Array): string => Buffer.from(b).toString('latin1');

describe('A2 ATT-14 — console fixed-form upload', () => {
  it('a navigation-only open action: accepted without "Import fields"', async () => {
    const out = await prepareFixedFormPdf(await de4Shape('goto'), OFF, new Set(), 'r');
    expect(out.fields).toEqual([]);
    expect(text(out.bytes)).not.toContain('/OpenAction');
  });

  it('a navigation-only open action: accepted with "Import fields", the field imported and /OpenAction stripped', async () => {
    const out = await prepareFixedFormPdf(await de4Shape('goto'), IMPORT, new Set(), 'r');
    expect(out.fields).toHaveLength(1);
    expect(out.stripped).toEqual(expect.arrayContaining(['/AcroForm', '/JavaScript', '/OpenAction']));
    expect(text(out.bytes)).not.toContain('/OpenAction');
  });

  it('a Launch open action is still refused, with or without "Import fields"', async () => {
    for (const opts of [OFF, IMPORT]) {
      await expect(prepareFixedFormPdf(await de4Shape('launch'), opts, new Set(), 'r')).rejects.toMatchObject({ context: { details: { reason: 'pdf_unsafe', pdf_problem: 'scripts' } } });
    }
  });
});
