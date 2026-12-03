// TEXT-FIT-1 (LOCKED) TF-4 / TF-6 — the shared meter, edit rule and sender hint.
import { TEXT_FIT_COPY, acceptTextEdit, boxFitHint, signerValueProblem, textFitMeter } from '../index.js';

const box = { field_type: 'MULTILINE_TEXT', width: 200, height: 40 };
const lines = (n: number) => Array.from({ length: n }, (_, i) => `Point ${i + 1}`).join('\n');

describe('TEXT-FIT-1 meter', () => {
  it('shows room, then full, then over', () => {
    expect(textFitMeter(box, 'Hi')).toMatchObject({ state: 'room' });
    expect(textFitMeter(box, 'Hi')!.text).toMatch(/^Room for about \d+ more characters$/);
    expect(textFitMeter(box, lines(30))).toEqual({ state: 'over', text: TEXT_FIT_COPY.over });
  });

  it('reaches "The box is full" exactly at the limit', () => {
    let v = 'Start';
    for (let i = 0; i < 2000 && textFitMeter(box, v)!.state === 'room'; i += 1) v += 'e';
    expect(textFitMeter(box, v)).toEqual({ state: 'full', text: TEXT_FIT_COPY.full });
  });

  it('no box or a non-text type: no meter', () => {
    expect(textFitMeter({ field_type: 'MULTILINE_TEXT' }, 'x')).toBeNull();
    expect(textFitMeter({ field_type: 'DATE', width: 100, height: 20 }, '2026-12-03')).toBeNull();
  });
});

describe('TEXT-FIT-1 edit rule (D-4)', () => {
  it('one more typed character into a full box is not accepted', () => {
    let v = 'Start';
    while (textFitMeter(box, v)!.state !== 'full') v += 'e';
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
