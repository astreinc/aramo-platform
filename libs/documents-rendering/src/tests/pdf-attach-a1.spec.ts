import { PDFDocument, PDFName, PDFString, type PDFRef } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import { SafePdfPipeline, UnsafePdfError, findPdfAttachment, importPdfForm, removePdfAttachments, stripFormActiveContent } from '../index.js';

// PDF-ATTACH-1 Amendment A1 (Aramo-PDF-Attachment-Strip-1-Amendment-A1-Fillable-Government-Forms-v1_0-LOCKED)
// T-A1 .. T-A9 — synthetic fixtures only (the IRS forms that prompted A1 are not committed).

const N = (s: string): PDFName => PDFName.of(s);
const pipeline = new SafePdfPipeline();

async function base(): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.setCreationDate(new Date('2001-01-01T00:00:00.000Z'));
  doc.setModificationDate(new Date('2001-01-01T00:00:00.000Z'));
  doc.addPage([612, 792]).drawText('Employee withholding certificate', { x: 72, y: 700, size: 12 });
  return doc;
}

function embedFile(doc: PDFDocument, name: string): void {
  const stream = doc.context.register(doc.context.flateStream('attached-payload', { Type: 'EmbeddedFile' }));
  const spec = doc.context.register(doc.context.obj({ Type: 'Filespec', F: PDFString.of(name), EF: { F: stream } }));
  doc.catalog.set(N('Names'), doc.context.obj({ EmbeddedFiles: { Names: [PDFString.of(name), spec] } }));
}

function sigDict(doc: PDFDocument): PDFRef {
  return doc.context.register(doc.context.obj({ Type: 'Sig', Filter: 'Adobe.PPKLite', ByteRange: [0, 10, 20, 30] }));
}

// Adobe Reader usage rights: catalog /Perms /UR3 → a signature dictionary.
function usageRights(doc: PDFDocument): void {
  doc.catalog.set(N('Perms'), doc.context.obj({ UR3: sigDict(doc) }));
}

// A fillable form (one text field with its appearance) and document JavaScript.
function fillableWithScripts(doc: PDFDocument): void {
  doc.getForm().createTextField('employee_name').addToPage(doc.getPage(0), { x: 72, y: 600, width: 200, height: 20 });
  const js = doc.context.register(doc.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }));
  const names = doc.catalog.lookup(N('Names'));
  const jsTree = doc.context.obj({ Names: [PDFString.of('init'), js] });
  if (names !== undefined) (names as unknown as { set: (k: PDFName, v: unknown) => void }).set(N('JavaScript'), jsTree);
  else doc.catalog.set(N('Names'), doc.context.obj({ JavaScript: jsTree }));
}

// A signed signature field: a merged field/widget whose /V is a signature dictionary.
function signedField(doc: PDFDocument): void {
  const page = doc.getPage(0);
  const widget = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Sig', T: PDFString.of('signer'), V: sigDict(doc), Rect: [72, 100, 272, 140], P: page.ref }));
  const acro = doc.catalog.lookup(N('AcroForm'));
  if (acro === undefined) doc.catalog.set(N('AcroForm'), doc.context.obj({ Fields: [widget], SigFlags: 3 }));
  page.node.set(N('Annots'), doc.context.obj([widget]));
}

const save = (doc: PDFDocument): Promise<Uint8Array> => doc.save({ useObjectStreams: false });
const raw = (b: Uint8Array): string => Buffer.from(b).toString('latin1');
const problemOf = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'accepted',
    (e: unknown) => (e instanceof UnsafePdfError ? e.problem : String(e)),
  );

describe('A1 ATT-4 — usage rights are not a signature', () => {
  it('T-A1: usage rights + an attached file: both removed, nothing with /ByteRange is written, the gate accepts', async () => {
    const doc = await base();
    embedFile(doc, 'instructions.pdf');
    usageRights(doc);
    const out = await removePdfAttachments(await save(doc));
    expect(out.attachments_removed).toBeGreaterThanOrEqual(1);
    expect(out.stripped).toEqual(['/UR3']);
    const after = await PDFDocument.load(out.bytes, { updateMetadata: false });
    expect(after.catalog.get(N('Perms'))).toBeUndefined();
    expect(findPdfAttachment(after)).toBeNull();
    expect(raw(out.bytes)).not.toContain('/ByteRange');
    await expect(pipeline.accept(out.bytes)).resolves.toBe(out.bytes);
  });

  it('T-A2: a signed signature field + an attached file is still refused (attachments)', async () => {
    const doc = await base();
    embedFile(doc, 'x');
    signedField(doc);
    expect(await problemOf(removePdfAttachments(await save(doc)))).toBe('attachments');
  });

  it('T-A3: a /DocMDP certification beside usage rights is still refused', async () => {
    const doc = await base();
    embedFile(doc, 'x');
    doc.catalog.set(N('Perms'), doc.context.obj({ UR3: sigDict(doc), DocMDP: sigDict(doc) }));
    expect(await problemOf(removePdfAttachments(await save(doc)))).toBe('attachments');
  });

  it('T-A4: usage rights AND a signed field: refused, never rewritten', async () => {
    const doc = await base();
    embedFile(doc, 'x');
    usageRights(doc);
    signedField(doc);
    const bytes = await save(doc);
    expect(await problemOf(removePdfAttachments(bytes))).toBe('attachments');
    expect(await problemOf(pipeline.acceptRemovingAttachments(bytes))).toBe('attachments');
  });

  it('usage rights without an attached file are left alone (nothing to remove)', async () => {
    const doc = await base();
    usageRights(doc);
    const bytes = await save(doc);
    const out = await removePdfAttachments(bytes);
    expect(out.bytes).toBe(bytes);
    expect(out.stripped).toBeUndefined();
  });
});

describe('A1 ATT-2a — a fillable form’s own scripts are removed at upload', () => {
  it('T-A5: a fillable form with document JavaScript, attached files and usage rights (the IRS shape) is accepted without import', async () => {
    const doc = await base();
    embedFile(doc, 'instructions.pdf');
    fillableWithScripts(doc);
    usageRights(doc);
    const out = await pipeline.acceptRemovingAttachments(await save(doc));
    const text = raw(out.bytes);
    for (const key of ['/JavaScript', '/JS', '/AA', '/AcroForm', '/EmbeddedFile']) expect(text).not.toMatch(new RegExp(`${key}[\\s/<>\\[\\]()]`));
    expect(out.stripped).toEqual(expect.arrayContaining(['/AcroForm', '/JavaScript']));
    expect(findPdfAttachment(await PDFDocument.load(out.bytes, { updateMetadata: false }))).toBeNull();
  });

  it('T-A6: a PDF with NO form and document JavaScript is still refused as scripts', async () => {
    const doc = await base();
    const js = doc.context.register(doc.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }));
    doc.catalog.set(N('Names'), doc.context.obj({ JavaScript: { Names: [PDFString.of('init'), js] } }));
    expect(await problemOf(pipeline.acceptRemovingAttachments(await save(doc)))).toBe('scripts');
  });

  it('T-A7: a form with a link Launch action is still refused', async () => {
    const doc = await base();
    fillableWithScripts(doc);
    const link = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [10, 10, 50, 30], A: { S: 'Launch', F: PDFString.of('calc.exe') } }));
    const annots = doc.getPage(0).node.Annots();
    annots?.push(link);
    expect(await problemOf(pipeline.acceptRemovingAttachments(await save(doc)))).toBe('scripts');
  });

  it('a signed form is never rewritten: its scripts keep today’s refusal', async () => {
    const doc = await base();
    signedField(doc);
    const js = doc.context.register(doc.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }));
    doc.catalog.set(N('Names'), doc.context.obj({ JavaScript: { Names: [PDFString.of('init'), js] } }));
    const bytes = await save(doc);
    const strip = await stripFormActiveContent(bytes);
    expect(strip.changed).toBe(false);
    expect(strip.bytes).toBe(bytes);
    expect(await problemOf(pipeline.acceptRemovingAttachments(bytes))).toBe('scripts');
  });

  it('T-A8: a file with neither a form nor attachments comes back byte-for-byte', async () => {
    const bytes = await save(await base());
    const strip = await stripFormActiveContent(bytes);
    expect(strip).toEqual({ bytes, changed: false, stripped: [] });
    const gated = await pipeline.acceptRemovingAttachments(bytes);
    expect(gated).toEqual({ bytes, attachments_removed: 0 });
    expect(gated.bytes).toBe(bytes);
  });

  it('T-A9: the upload strip is the import’s strip (one rule, one place)', async () => {
    const doc = await base();
    fillableWithScripts(doc);
    const bytes = await save(doc);
    const [strip, imported] = [await stripFormActiveContent(bytes), await importPdfForm(bytes)];
    expect(strip.changed).toBe(true);
    expect(strip.stripped).toEqual(imported.stripped);
    expect(Buffer.from(strip.bytes).equals(Buffer.from(imported.bytes))).toBe(true);
  });
});
