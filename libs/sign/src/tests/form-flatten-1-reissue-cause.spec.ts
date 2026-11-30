import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';

import { ExecutionService } from '../lib/execution.service.js';

// FORM-FLATTEN-1 Amendment A1 (LOCKED) RA-1 — a form_covered reissue picks only the executed
// documents whose stored source still carries a live PDF form (read-only).

async function fillable(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.getForm().createTextField('a').addToPage(doc.addPage([612, 792]), { x: 50, y: 680, width: 200, height: 20 });
  return doc.save();
}
async function plain(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  return doc.save();
}

describe('FORM-FLATTEN-1 A1 — form_covered documents', () => {
  it('only executed documents whose source has a live form; each source read once', async () => {
    const sources: Record<string, Uint8Array> = { d1: await fillable(), d2: await plain(), d3: await fillable() };
    const source = { getSourcePdf: vi.fn(async (i: { source_object_key: string | null }) => sources[i.source_object_key ?? '']!) };
    const svc = new ExecutionService({} as never, {} as never, {} as never, source as never);
    const doc = (id: string) => ({ id, source_mode: 'OWNED', document_ref: null, document_revision_ref: null, source_object_key: id });
    const full = { documents: [doc('d1'), doc('d2'), doc('d3')] };
    // d3 was never executed (not in the originals): it is not read.
    const out = await (svc as unknown as { formCoveredDocs: (t: string, f: unknown, o: unknown) => Promise<Set<string>> }).formCoveredDocs('t', full, [
      { envelope_document_id: 'd1' },
      { envelope_document_id: 'd2' },
    ]);
    expect([...out]).toEqual(['d1']);
    expect(source.getSourcePdf).toHaveBeenCalledTimes(2);
    expect(source.getSourcePdf).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: 't', source_mode: 'OWNED', source_object_key: 'd1' }));
  });
});
