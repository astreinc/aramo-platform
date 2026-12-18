import { PDFDocument, PDFName, PDFString, type PDFObject } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import { SafePdfPipeline, UnsafePdfError, importPdfForm, isNavigationOpenAction, removeNavigationOpenAction } from '../index.js';

// PDF-ATTACH-1 Amendment A2 (Aramo-PDF-Attachment-Strip-1-Amendment-A2-Navigation-Open-Action-v1_0-LOCKED)
// T-B1 .. T-B7 — synthetic fixtures only (the EDD DE 4 that prompted A2 is not committed).

const N = (s: string): PDFName => PDFName.of(s);
const pipeline = new SafePdfPipeline();

async function base(): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.setCreationDate(new Date('2001-01-01T00:00:00.000Z'));
  doc.setModificationDate(new Date('2001-01-01T00:00:00.000Z'));
  doc.addPage([612, 792]).drawText('Employee withholding allowance certificate', { x: 72, y: 700, size: 12 });
  return doc;
}

type OpenAction = (doc: PDFDocument) => PDFObject;

const goToFit: OpenAction = (doc) => doc.context.obj({ S: 'GoTo', D: [doc.getPage(0).ref, 'Fit'] });
const indirectGoTo: OpenAction = (doc) => doc.context.register(doc.context.obj({ S: 'GoTo', D: [doc.getPage(0).ref, 'Fit'] }));
const bareXyz: OpenAction = (doc) => doc.context.obj([doc.getPage(0).ref, 'XYZ', 0, 792, 0]);
const bareXyzNulls: OpenAction = (doc) => doc.context.obj([0, 'XYZ', null, null, 1]);
const namedString: OpenAction = () => PDFString.of('page1');
const namedName: OpenAction = () => N('page1');

function withOpenAction(doc: PDFDocument, make: OpenAction): void {
  doc.catalog.set(N('OpenAction'), make(doc));
}

// A fillable form (one text field) with document JavaScript — the DE 4 shape.
function fillableWithScripts(doc: PDFDocument): void {
  doc.getForm().createTextField('employee_name').addToPage(doc.getPage(0), { x: 72, y: 600, width: 200, height: 20 });
  const js = doc.context.register(doc.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }));
  doc.catalog.set(N('Names'), doc.context.obj({ JavaScript: { Names: [PDFString.of('init'), js] } }));
}

const save = (doc: PDFDocument): Promise<Uint8Array> => doc.save({ useObjectStreams: false });
const raw = (b: Uint8Array): string => Buffer.from(b).toString('latin1');
const problemOf = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'accepted',
    (e: unknown) => (e instanceof UnsafePdfError ? e.problem : String(e)),
  );

describe('A2 ATT-13 — a navigation-only open action is removed, not refused', () => {
  it('T-B1: /OpenAction << /S /GoTo /D [p /Fit] >> → accepted, no /OpenAction left, recorded in stripped', async () => {
    const doc = await base();
    withOpenAction(doc, goToFit);
    const out = await pipeline.acceptRemovingAttachments(await save(doc));
    expect(raw(out.bytes)).not.toContain('/OpenAction');
    expect(out.stripped).toEqual(['/OpenAction']);
    expect(out.attachments_removed).toBe(0);
    const after = await PDFDocument.load(out.bytes, { updateMetadata: false });
    expect(after.catalog.get(N('OpenAction'))).toBeUndefined();
    expect(after.getPageCount()).toBe(1);
  });

  it('T-B1: an indirect GoTo action object is removed and not written out', async () => {
    const doc = await base();
    withOpenAction(doc, indirectGoTo);
    const out = await pipeline.acceptRemovingAttachments(await save(doc));
    expect(raw(out.bytes)).not.toContain('/OpenAction');
    expect(raw(out.bytes)).not.toContain('/GoTo');
    expect(out.stripped).toEqual(['/OpenAction']);
  });

  it.each([
    ['a bare destination array [p /XYZ 0 792 0]', bareXyz],
    ['a destination by page number with nulls [0 /XYZ null null 1]', bareXyzNulls],
    ['a named destination (string)', namedString],
    ['a named destination (name)', namedName],
  ])('T-B2: %s → accepted, removed', async (_label, make) => {
    const doc = await base();
    withOpenAction(doc, make);
    const out = await pipeline.acceptRemovingAttachments(await save(doc));
    expect(raw(out.bytes)).not.toContain('/OpenAction');
    expect(out.stripped).toEqual(['/OpenAction']);
  });

  it('T-B3: a GoTo chained with /Next to a JavaScript action is still refused (scripts)', async () => {
    const doc = await base();
    const js = doc.context.register(doc.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }));
    withOpenAction(doc, (d) => d.context.obj({ S: 'GoTo', D: [d.getPage(0).ref, 'Fit'], Next: js }));
    const bytes = await save(doc);
    expect(await problemOf(pipeline.acceptRemovingAttachments(bytes))).toBe('scripts');
    expect((await removeNavigationOpenAction(bytes)).changed).toBe(false);
  });

  it('T-B3: a GoTo chained with /Next to another GoTo is still refused (any /Next)', async () => {
    const doc = await base();
    const next = doc.context.obj({ S: 'GoTo', D: [doc.getPage(0).ref, 'Fit'] });
    withOpenAction(doc, (d) => d.context.obj({ S: 'GoTo', D: [d.getPage(0).ref, 'Fit'], Next: next }));
    expect(await problemOf(pipeline.acceptRemovingAttachments(await save(doc)))).toBe('scripts');
  });

  it.each([
    ['URI', { S: 'URI', URI: PDFString.of('https://example.invalid/') }],
    ['Launch', { S: 'Launch', F: PDFString.of('calc.exe') }],
    ['Named', { S: 'Named', N: 'Print' }],
    ['SubmitForm', { S: 'SubmitForm', F: PDFString.of('https://example.invalid/') }],
    ['GoToR', { S: 'GoToR', F: PDFString.of('other.pdf'), D: [0, 'Fit'] }],
  ])('T-B4: a %s open action is still refused and the bytes are untouched', async (_label, action) => {
    const doc = await base();
    withOpenAction(doc, (d) => d.context.obj(action));
    const bytes = await save(doc);
    expect(await problemOf(pipeline.acceptRemovingAttachments(bytes))).toBe('scripts');
    const removal = await removeNavigationOpenAction(bytes);
    expect(removal.changed).toBe(false);
    expect(removal.bytes).toBe(bytes);
  });

  it('T-B4: a GoTo whose /D is not a destination (a dictionary) is still refused', async () => {
    const doc = await base();
    withOpenAction(doc, (d) => d.context.obj({ S: 'GoTo', D: { S: 'JavaScript' } }));
    expect(await problemOf(pipeline.acceptRemovingAttachments(await save(doc)))).toBe('scripts');
  });

  it('T-B4: a destination array with an unknown fit type is not navigation-only', async () => {
    const doc = await base();
    expect(isNavigationOpenAction(doc.context, doc.context.obj([doc.getPage(0).ref, 'Zoom', 1]))).toBe(false);
    expect(isNavigationOpenAction(doc.context, doc.context.obj([doc.getPage(0).ref, 'Fit', PDFString.of('x')]))).toBe(false);
    expect(isNavigationOpenAction(doc.context, undefined)).toBe(false);
  });

  it('T-B5: a fillable form with its own scripts and a navigation open action (DE 4 shape) → accepted without import', async () => {
    const doc = await base();
    fillableWithScripts(doc);
    withOpenAction(doc, goToFit);
    const bytes = await save(doc);
    const out = await pipeline.acceptRemovingAttachments(bytes);
    expect(raw(out.bytes)).not.toContain('/OpenAction');
    expect(raw(out.bytes)).not.toContain('/JavaScript');
    expect(out.stripped).toEqual(expect.arrayContaining(['/AcroForm', '/JavaScript', '/OpenAction']));
    expect(new Set(out.stripped).size).toBe(out.stripped?.length);
  });

  it('T-B5: the same file with import → the fields are read, the open action is stripped, the gate accepts', async () => {
    const doc = await base();
    fillableWithScripts(doc);
    withOpenAction(doc, goToFit);
    const form = await importPdfForm(await save(doc));
    expect(form.widgets.map((w) => w.name)).toEqual(['employee_name']);
    expect(form.stripped).toEqual(expect.arrayContaining(['/AcroForm', '/JavaScript', '/OpenAction']));
    expect(raw(form.bytes)).not.toContain('/OpenAction');
    await expect(pipeline.accept(form.bytes)).resolves.toBe(form.bytes);
  });

  it('T-B5: the import still leaves a non-navigation open action for the gate to refuse', async () => {
    const doc = await base();
    fillableWithScripts(doc);
    withOpenAction(doc, (d) => d.context.obj({ S: 'Launch', F: PDFString.of('calc.exe') }));
    const form = await importPdfForm(await save(doc));
    expect(form.stripped).not.toContain('/OpenAction');
    expect(await problemOf(pipeline.accept(form.bytes))).toBe('scripts');
  });

  it('T-B6: ATT-3 identity — a file with no open action comes back byte-for-byte', async () => {
    const bytes = await save(await base());
    const removal = await removeNavigationOpenAction(bytes);
    expect(removal.changed).toBe(false);
    expect(removal.bytes).toBe(bytes);
    const out = await pipeline.acceptRemovingAttachments(bytes);
    expect(out.bytes).toBe(bytes);
    expect(out).toEqual({ bytes, attachments_removed: 0 });
  });

  it('T-B6: unparseable bytes are returned unchanged (the gate decides)', async () => {
    const bytes = new Uint8Array(Buffer.from('%PDF-1.7\n/OpenAction garbage', 'latin1'));
    const removal = await removeNavigationOpenAction(bytes);
    expect(removal.changed).toBe(false);
    expect(removal.bytes).toBe(bytes);
  });

  it('T-B7: e-stamp path (accept, never rewritten) — a navigation open action is still refused', async () => {
    const doc = await base();
    withOpenAction(doc, goToFit);
    expect(await problemOf(pipeline.accept(await save(doc)))).toBe('scripts');
  });
});
