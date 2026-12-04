// TEXT-FIT-1 (LOCKED) TF-1 — the shared fit rule (@aramo/sign-fields) measures exactly as this
// stamper prints: its Helvetica width table equals pdf-lib's for every character the font draws,
// its sanitising equals sanitizeWinAnsi, and "fits" equals "the stamper cut nothing".
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { HELVETICA_WIDTHS, helveticaWidth, sanitizeForStamp, textFit } from '@aramo/sign-fields';

import { sanitizeWinAnsi, stampTextInBox } from '../index.js';

async function helvetica() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  return { doc, font, page: doc.addPage([612, 792]) };
}

describe('TEXT-FIT-1 parity with the stamper', () => {
  it('the width table is pdf-lib Helvetica, character for character', async () => {
    const { font } = await helvetica();
    const drawable = [...font.getCharacterSet()].filter((c) => c >= 0x20).sort((a, b) => a - b);
    expect(HELVETICA_WIDTHS.map(([c]) => c)).toEqual(drawable);
    for (const [c, w] of HELVETICA_WIDTHS) {
      expect(font.widthOfTextAtSize(String.fromCodePoint(c), 1000)).toBeCloseTo(w, 0);
    }
    // Kerning included (pdf-lib applies Helvetica's KPX pairs): whole phrases measure the same.
    for (const s of ['The quick brown fox', 'AVAWAY Tokyo, LT.', 'Discussion notes: “Yes” – 4,000 V.A.T.']) {
      expect(helveticaWidth(sanitizeForStamp(s), 11)).toBeCloseTo(font.widthOfTextAtSize(sanitizeWinAnsi(s, font), 11), 6);
    }
  });

  it('sanitising matches sanitizeWinAnsi', async () => {
    const { font } = await helvetica();
    for (const s of ['plain', 'tab\there', 'line\r\nbreak', 'emoji 😀 and ✓', 'café – “quotes” €5']) {
      expect(sanitizeForStamp(s)).toBe(sanitizeWinAnsi(s, font));
    }
  });

  it('fits === the stamper cut nothing, across short, shrinking and overflowing values', async () => {
    const { page, font } = await helvetica();
    const box = { x: 72, y: 400, width: 300, height: 90 };
    const many = (n: number) => Array.from({ length: n }, (_, i) => `Discussion line ${i + 1} with some words`).join('\n');
    for (const value of ['Short', many(6), many(9), many(11), many(14), many(40), 'word '.repeat(800)]) {
      for (const fixed of [undefined, 9]) {
        const stamped = stampTextInBox(page, font, box, value, fixed);
        const fit = textFit({ value, box, fixedSize: fixed ?? null });
        expect(fit.fits).toBe(!stamped.truncated);
        expect(fit.size).toBe(stamped.size);
      }
    }
  });
});
