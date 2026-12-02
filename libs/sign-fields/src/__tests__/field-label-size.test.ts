import { FIELD_LABEL_FONT_MAX, FIELD_LABEL_FONT_MIN, fieldLabelFontSize } from '../index.js';

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 6 — a field label fits its box in both editors.
describe('fieldLabelFontSize', () => {
  it('a roomy box keeps the full size', () => {
    expect(fieldLabelFontSize(40, 300, 'Signature')).toBe(FIELD_LABEL_FONT_MAX);
  });

  it('a short box shrinks the label to its height', () => {
    expect(fieldLabelFontSize(12, 300, 'Signature')).toBe(8);
  });

  it('a narrow box shrinks the label to its width', () => {
    expect(fieldLabelFontSize(40, 50, 'Signature')).toBe(8);
  });

  it('never goes below the minimum of 7 (the web ends it with an ellipsis)', () => {
    expect(fieldLabelFontSize(4, 10, 'Multi-line text *')).toBe(FIELD_LABEL_FONT_MIN);
    expect(fieldLabelFontSize(Number.NaN, Number.NaN, 'x')).toBe(FIELD_LABEL_FONT_MIN);
  });
});
