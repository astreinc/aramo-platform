import {
  TEXT_BOX_MAX_SIZE,
  TEXT_BOX_MIN_SIZE,
  estimatedTextWidth,
  fieldTextWraps,
  layoutTextInBox,
  signerTextFit,
  wrapTextToWidth,
} from '../index.js';

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7a, L-4 — the one text-in-a-box rule, now in
// @aramo/sign-fields: the PDF stamper (documents-rendering) and both signer views use it.
const measure = (s: string, size: number) => s.length * size * 0.5;

describe('the PDF text-in-a-box rule (moved verbatim)', () => {
  it('keeps the 11 / 7 point bounds', () => {
    expect(TEXT_BOX_MAX_SIZE).toBe(11);
    expect(TEXT_BOX_MIN_SIZE).toBe(7);
  });

  it('wraps to the width and fits at 11pt when it can', () => {
    const out = layoutTextInBox('one two three four', measure, { x: 0, y: 0, width: 60, height: 60 });
    expect(out.size).toBe(11);
    expect(out.lines.length).toBeGreaterThan(1);
    expect(out.truncated).toBe(false);
  });

  it('shrinks to 7pt then clips', () => {
    const out = layoutTextInBox('word '.repeat(200), measure, { x: 0, y: 0, width: 60, height: 20 });
    expect(out.size).toBe(7);
    expect(out.truncated).toBe(true);
  });

  it('wrapTextToWidth hard-breaks an over-long word', () => {
    expect(wrapTextToWidth('abcdefghij', (s) => s.length, 4)).toEqual(['abcd', 'efgh', 'ij']);
  });
});

describe('signerTextFit — the signer views follow the PDF rule', () => {
  const tall = { width: 230, height: 200 };
  it('a tall multi-line box wraps at most 11pt, scaled to the page (never sized from the box height)', () => {
    const fit = signerTextFit({ value: 'Discussion notes about the agreement', fieldType: 'MULTILINE_TEXT', box: tall, pxPerPoint: 1.5 });
    expect(fit).toMatchObject({ wraps: true, pointSize: 11, fontSize: 16.5 });
    expect(fieldTextWraps('MULTILINE_TEXT')).toBe(true);
  });

  it('a long multi-line value wraps over several lines', () => {
    const fit = signerTextFit({ value: 'word '.repeat(60), fieldType: 'MULTILINE_TEXT', box: tall, pxPerPoint: 1 });
    expect(fit.wraps).toBe(true);
    expect(fit.lines).toBeGreaterThan(1);
    expect(fit.pointSize).toBeLessThanOrEqual(11);
  });

  it('single-line text uses the same cap and stays on one line, shrinking to 7pt at the least', () => {
    const big = signerTextFit({ value: 'Jane', fieldType: 'TEXT', box: { width: 220, height: 120 }, pxPerPoint: 2 });
    expect(big).toEqual({ fontSize: 22, pointSize: 11, wraps: false, lines: 1 });
    const long = signerTextFit({ value: 'x'.repeat(300), fieldType: 'TEXT', box: { width: 100, height: 22 }, pxPerPoint: 1 });
    expect(long).toMatchObject({ pointSize: 7, wraps: false, lines: 1 });
    expect(fieldTextWraps('TEXT')).toBe(false);
  });

  it("the field's own font size is kept (never shrunk), as on the PDF", () => {
    expect(signerTextFit({ value: 'x'.repeat(300), fieldType: 'TEXT', box: { width: 100, height: 22 }, pxPerPoint: 1, fixedSize: 9 }).pointSize).toBe(9);
  });

  it('estimatedTextWidth is linear in length and size', () => {
    expect(estimatedTextWidth('abcd', 10)).toBeCloseTo(22);
  });
});
