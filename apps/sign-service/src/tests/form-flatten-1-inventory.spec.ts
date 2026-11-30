import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';

import { parseFormCoveredArgs, scanFormCovered, type FormCoveredRow } from '../ops/form-covered-inventory.js';

// FORM-FLATTEN-1 (LOCKED) FF-4 — the READ-ONLY re-issue list: every executed document whose
// stored source still carries a live form (its signed copy was drawn under the widgets).

async function fillable(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  doc.getForm().createTextField('a').addToPage(page, { x: 50, y: 680, width: 220, height: 20 });
  doc.getForm().createTextField('b').addToPage(page, { x: 50, y: 640, width: 220, height: 20 });
  return doc.save();
}

async function plain(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  return doc.save();
}

const cand = (envelope_id: string, document: string): FormCoveredRow => ({
  tenant_id: '01a1d5ca-d307-72f3-8696-a48f87492424',
  envelope_id,
  envelope_document_id: document,
  completed_at: new Date('2026-11-30T05:52:00Z'),
  source: { source_mode: 'OWNED', document_ref: null, document_revision_ref: null, source_object_key: `k/${document}` },
});

describe('FF-4 scanFormCovered', () => {
  it('lists only sources with widgets (with their count), reports an unreadable source, reads each once', async () => {
    const sources: Record<string, () => Promise<Uint8Array>> = {
      d1: fillable,
      d2: plain,
      d3: async () => {
        throw new Error('object missing');
      },
    };
    const read = vi.fn((c: FormCoveredRow) => sources[c.envelope_document_id]!());
    const out = await scanFormCovered([cand('e1', 'd1'), cand('e2', 'd2'), cand('e3', 'd3')], read);
    expect(out.checked).toBe(3);
    expect(out.affected.map((f) => [f.envelope_id, f.envelope_document_id, f.widgets, f.signed])).toEqual([['e1', 'd1', 2, false]]);
    expect(out.failed.map((f) => [f.envelope_id, f.error])).toEqual([['e3', 'object missing']]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('arguments: optional --tenant and repeated --envelope, UUIDs only; anything else is refused', () => {
    const t = '01a1d5ca-d307-72f3-8696-a48f87492424';
    const e = '11bb8166-710f-4347-bd54-0ebb0af4bab5';
    expect(parseFormCoveredArgs([])).toEqual({ envelope_ids: [] });
    expect(parseFormCoveredArgs(['--tenant', t, '--envelope', e])).toEqual({ tenant_id: t, envelope_ids: [e] });
    expect(() => parseFormCoveredArgs(['--envelope', 'nope'])).toThrow(/UUID/);
    expect(() => parseFormCoveredArgs(['--apply'])).toThrow(/unknown argument/);
  });
});
