import { PDFDocument, StandardFonts } from 'pdf-lib';

import { stampTextInBox } from './pdf-lib-document-rendering.adapter.js';

// TEMPLATE-PRODUCT-1 (Implementation Directive v1.0 LOCKED) §7.4 — fixed-form prefill stamping.
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-3 — moved
// unchanged from apps/documents-service (documents/fixed-form-pdf.ts) into this shared rendering
// library, so Aramo Sign stamps its fixed forms with the SAME code documents-service ran.

export interface FixedFormStamp {
  readonly page_number: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly text: string;
}

/**
 * §7.4 — print the prefilled values (variables of TEXT fields) on the official PDF with the
 * shared text-in-box stamper (FIELD-PARITY-1 P0-2, the same one the executed PDF uses):
 * WinAnsi replacement, wrap to the box width, shrink 11pt → 7pt, then clip. With no stamp
 * the bytes are returned unchanged (the stored PDF is the document).
 */
export async function stampFixedFormValues(bytes: Uint8Array, stamps: readonly FixedFormStamp[]): Promise<Uint8Array> {
  if (stamps.length === 0) return bytes;
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = doc.getPages();
  for (const s of stamps) {
    const page = pages[s.page_number];
    if (page === undefined) continue;
    stampTextInBox(page, font, { x: s.x, y: s.y, width: s.width, height: s.height }, s.text);
  }
  return doc.save({ useObjectStreams: false });
}
