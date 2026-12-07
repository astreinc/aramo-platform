// TEXT-FIT-1 (LOCKED) TF-1 / TF-2 / TF-3 / TF-6 — typed text must fit its box as the PDF prints it
// (runs under vitest and mobile Jest: globals only). The width table's parity with pdf-lib is
// checked in libs/documents-rendering.
import {
  textFitFill,
  MULTILINE_TEXT_MAX,
  boxLineCapacity,
  fieldTextFit,
  fieldValueRefusal,
  helveticaWidth,
  sanitizeForStamp,
  textFit,
} from '../index.js';

const lines = (n: number, word = 'Minutes') => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`).join('\n');

describe('TF-1 textFit', () => {
  it('measures with Helvetica widths (pdf-lib units)', () => {
    expect(helveticaWidth('a', 1000)).toBe(556);
    expect(helveticaWidth('i', 1000)).toBe(222);
    expect(helveticaWidth('W', 10)).toBeCloseTo(9.44, 2);
  });

  it('sanitises like the stamper: tabs to spaces, characters Helvetica cannot draw to "?"', () => {
    expect(sanitizeForStamp('a\tb\r\nc')).toBe('a b\nc');
    expect(sanitizeForStamp('ok ✓')).toBe('ok ?');
  });

  it('a short value fits at 11pt and reports room left', () => {
    const r = textFit({ value: 'Hello', box: { width: 300, height: 100 } });
    expect(r).toMatchObject({ fits: true, size: 11, lines: 1 });
    expect(r.remaining).toBeGreaterThan(100);
  });

  it('a value that only fits by shrinking still fits, at a smaller size', () => {
    const r = textFit({ value: lines(9), box: { width: 300, height: 90 } });
    expect(r.fits).toBe(true);
    expect(r.size).toBeLessThan(11);
  });

  it('more lines than the box holds at 7pt does not fit (nothing is cut silently)', () => {
    const r = textFit({ value: lines(40), box: { width: 300, height: 90 } });
    expect(r).toMatchObject({ fits: false, remaining: 0 });
  });

  it('remaining is honest: adding that many characters of words still fits, a few more do not', () => {
    const box = { width: 200, height: 40 };
    const r = textFit({ value: 'Start', box });
    expect(textFit({ value: 'Start' + textFitFill('Start', r.remaining), box }).fits).toBe(true);
    expect(textFit({ value: 'Start' + textFitFill('Start', r.remaining + 6), box }).fits).toBe(false);
  });

  // UAT TPL-05 — the estimate counts words (a space, then a word that may need a new line).
  it('textFitFill is words: a space first after a word, none after a space', () => {
    expect(textFitFill('Start', 8)).toBe(' eeeee e');
    expect(textFitFill('Start ', 8)).toBe('eeeee ee');
    expect(textFitFill('', 0)).toBe('');
  });

  it('a fixed font size (S-7) never shrinks', () => {
    expect(textFit({ value: lines(9), box: { width: 300, height: 90 }, fixedSize: 11 }).fits).toBe(false);
  });
});

describe('TF-2 / TF-3 fieldValueRefusal', () => {
  const box = { width: 300, height: 60 };
  it('a typed text too long for its box is refused with text_does_not_fit', () => {
    for (const field_type of ['TEXT', 'MULTILINE_TEXT', 'TITLE', 'COMPANY', 'FIRST_NAME', 'LAST_NAME', 'SIGNER_NAME']) {
      expect(fieldValueRefusal({ field_type, ...box }, lines(30))).toBe('text_does_not_fit');
    }
  });

  it('the same value passes in a box that holds it', () => {
    expect(fieldValueRefusal({ field_type: 'MULTILINE_TEXT', width: 500, height: 400 }, lines(30))).toBeNull();
  });

  it('a 4000-character value: refused in a small box, kept in a page-sized one', () => {
    const long = 'word '.repeat(MULTILINE_TEXT_MAX / 5).trim();
    expect(fieldValueRefusal({ field_type: 'MULTILINE_TEXT', width: 300, height: 120 }, long)).toBe('text_does_not_fit');
    expect(fieldValueRefusal({ field_type: 'MULTILINE_TEXT', width: 520, height: 700 }, long)).toBeNull();
  });

  it('no box (a legacy row), a non-text type or an empty value: no fit rule', () => {
    expect(fieldValueRefusal({ field_type: 'MULTILINE_TEXT' }, lines(300))).toBeNull();
    expect(fieldValueRefusal({ field_type: 'CHECKBOX', ...box }, 'true')).toBeNull();
    expect(fieldValueRefusal({ field_type: 'TEXT', ...box }, '   ')).toBeNull();
  });

  it('a format refusal still wins over the fit rule', () => {
    expect(fieldValueRefusal({ field_type: 'MULTILINE_TEXT', ...box }, 'x'.repeat(MULTILINE_TEXT_MAX + 1))).toBe('multiline_text_too_long');
  });

  it('fieldTextFit is null for a field the rule does not cover', () => {
    expect(fieldTextFit({ field_type: 'DATE', ...box }, '2026-12-03')).toBeNull();
    expect(fieldTextFit({ field_type: 'TEXT', width: null, height: 20 }, 'x')).toBeNull();
  });
});

describe('TF-6 boxLineCapacity', () => {
  it('counts 7pt lines (or the fixed size) a box holds', () => {
    expect(boxLineCapacity({ width: 300, height: 80.5 })).toBe(10);
    expect(boxLineCapacity({ width: 300, height: 80.5 }, 14)).toBe(5);
    expect(boxLineCapacity({ width: 300, height: 0 })).toBe(0);
  });
});
