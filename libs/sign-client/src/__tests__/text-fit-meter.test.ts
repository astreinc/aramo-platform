// TEXT-FIT-1 (LOCKED) TF-4 / TF-6 — the shared meter, edit rule and sender hint.
import { TEXT_FIT_COPY, acceptTextEdit, boxFitHint, signerValueProblem, textFit, textFitFill, textFitInputCap, textFitMeter } from '../index.js';

const box = { field_type: 'MULTILINE_TEXT', width: 200, height: 40 };
// The fullest value: the meter's own room estimate, filled in one step (no per-character loop).
const fullValue = (): string => `Start${textFitFill('Start', textFit({ value: 'Start', box }).remaining)}`;
const lines = (n: number) => Array.from({ length: n }, (_, i) => `Point ${i + 1}`).join('\n');

describe('TEXT-FIT-1 meter', () => {
  it('shows room, then full, then over', () => {
    expect(textFitMeter(box, 'Hi')).toMatchObject({ state: 'room' });
    expect(textFitMeter(box, 'Hi')!.text).toMatch(/^Room for about \d+ more characters$/);
    expect(textFitMeter(box, lines(30))).toEqual({ state: 'over', text: TEXT_FIT_COPY.over, remaining: 0 });
  });

  it('reaches "The box is full" exactly at the limit', () => {
    const v = fullValue();
    expect(textFitMeter(box, v)).toEqual({ state: 'full', text: TEXT_FIT_COPY.full, remaining: 0 });
  });

  it('no box or a non-text type: no meter', () => {
    expect(textFitMeter({ field_type: 'MULTILINE_TEXT' }, 'x')).toBeNull();
    expect(textFitMeter({ field_type: 'DATE', width: 100, height: 20 }, '2026-12-03')).toBeNull();
  });
});

describe('UAT TPL-05 — the estimate counts words, and the box stops where it is full', () => {
  const prose = 'Every mistake can offer a lesson, and every new attempt can build confidence. ';
  const nearFull = (): string => {
    // The longest prefix of real prose that still fits (found by halving).
    const text = prose.repeat(20);
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const m = Math.ceil((lo + hi) / 2);
      if (textFitMeter(box, text.slice(0, m))!.state !== 'over') lo = m;
      else hi = m - 1;
    }
    return text.slice(0, lo);
  };

  it('never promises more room than real words get, on a nearly full box', () => {
    const full = nearFull();
    for (const back of [40, 24, 12, 6]) {
      const v = full.slice(0, full.length - back);
      const m = textFitMeter(box, v)!;
      expect(m.remaining).toBeLessThanOrEqual(back + 1);
    }
  });

  it('the input cap is the text plus its room; none once the text is too long', () => {
    expect(textFitInputCap(box, 'Hi')).toBe(2 + textFitMeter(box, 'Hi')!.remaining);
    const v = fullValue();
    expect(textFitInputCap(box, v)).toBe(v.length);
    expect(textFitInputCap(box, lines(30))).toBeNull();
    expect(textFitInputCap({ field_type: 'DATE', width: 100, height: 20 }, 'x')).toBeNull();
  });
});

describe('TEXT-FIT-1 edit rule (D-4)', () => {
  it('one more typed character into a full box is not accepted', () => {
    const v = fullValue();
    expect(acceptTextEdit(box, v, `${v}e`)).toBe(v);
  });

  it('a paste that is too long is kept (never cut), and deleting is always accepted', () => {
    expect(acceptTextEdit(box, 'Hi', lines(30))).toBe(lines(30));
    expect(acceptTextEdit(box, lines(30), lines(30).slice(0, -1))).toBe(lines(30).slice(0, -1));
  });

  it('the client check refuses what the server would (text_does_not_fit)', () => {
    expect(signerValueProblem(box, lines(30))).toBe('text_does_not_fit');
    expect(signerValueProblem(box, 'Hi')).toBeNull();
  });
});

describe('TEXT-FIT-1 sender hint (TF-6)', () => {
  it('names the lines a text box holds', () => {
    expect(boxFitHint({ field_type: 'MULTILINE_TEXT', width: 300, height: 80.5 })).toBe('Fits about 10 lines');
    expect(boxFitHint({ field_type: 'TEXT', width: 300, height: 9 })).toBe('Fits about 1 line');
    expect(boxFitHint({ field_type: 'SIGNATURE', width: 300, height: 80 })).toBeNull();
  });
});
