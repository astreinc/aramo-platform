// TEXT-FIT-1 (LOCKED) TF-1 / TF-2 — the ONE "does this text fit its box" rule. It is the PDF
// stamper's own layout (layoutTextInBox: 11pt down to 7pt, wrap, then clip) measured with the
// stamper's own font widths (Helvetica, helvetica-widths.ts) after the stamper's own sanitising
// (sanitizeWinAnsi), so "fits" here means nothing is cut on the signed PDF. Web, app and the
// server's fill check all use it. Pure TypeScript.
import { helveticaWidth, sanitizeForStamp } from './helvetica-widths.js';
import { MULTILINE_TEXT_MAX } from './field-settings.js';
import { layoutTextInBox, TEXT_BOX_MIN_SIZE, TEXT_BOX_LINE_HEIGHT } from './text-layout.js';

/** TF-2 — the signer-typed types the stamper draws as text inside their box. */
export const TEXT_FIT_FIELD_TYPES: ReadonlySet<string> = new Set([
  'TEXT',
  'MULTILINE_TEXT',
  'NUMBER',
  'EMAIL',
  'TITLE',
  'COMPANY',
  'FIRST_NAME',
  'LAST_NAME',
  'SIGNER_NAME',
]);

export interface TextFitBox {
  readonly width: number;
  readonly height: number;
}

export interface TextFit {
  /** Nothing would be cut on the PDF. */
  readonly fits: boolean;
  /** The font size the PDF uses (points). */
  readonly size: number;
  /** The lines the value takes (capped at what the box holds when it does not fit). */
  readonly lines: number;
  /** About how many more characters fit (0 when full or over). */
  readonly remaining: number;
}

function layout(value: string, box: TextFitBox, fixedSize: number | undefined) {
  return layoutTextInBox(sanitizeForStamp(value), helveticaWidth, { x: 0, y: 0, width: box.width, height: box.height }, fixedSize);
}

const fixedOf = (n: number | null | undefined): number | undefined => (typeof n === 'number' && n > 0 ? n : undefined);

/**
 * TF-1 — whether `value` fits `box` (PDF points) the way the stamper draws it. `fixedSize` is the
 * field's own font_size (S-7): no shrinking then. `remaining` is an estimate for the meter.
 */
export function textFit(input: { readonly value: string; readonly box: TextFitBox; readonly fixedSize?: number | null }): TextFit {
  const fixed = fixedOf(input.fixedSize);
  const box = { width: Math.max(1, input.box.width), height: Math.max(1, input.box.height) };
  const now = layout(input.value, box, fixed);
  if (now.truncated) return { fits: false, size: now.size, lines: now.lines.length, remaining: 0 };
  // About how many more characters the box takes after the value, found by halving. The added
  // text is typical words (textFitFill), not one glued run of letters: a glued run fills the tail
  // of the last line, while real typing adds a space and a word that may need a new line the box
  // doesn't have (UAT TPL-05, 2026-12-08 — the meter said "about 17" on a box that was full).
  let lo = 0;
  let hi = Math.max(0, MULTILINE_TEXT_MAX - input.value.length);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (layout(input.value + textFitFill(input.value, mid), box, fixed).truncated) hi = mid - 1;
    else lo = mid;
  }
  return { fits: true, size: now.size, lines: now.lines.length, remaining: lo };
}

/**
 * The `n` characters `remaining` counts after `value`: typical 5-letter words separated by spaces
 * (a space first when the value doesn't end with one). Tests build a full box with it.
 */
export function textFitFill(value: string, n: number): string {
  if (n <= 0) return '';
  const lead = value.length === 0 || /\s$/.test(value) ? '' : ' ';
  return (lead + 'eeeee '.repeat(Math.ceil(n / 6) + 1)).slice(0, n);
}

/** The parts of a field the fit rule reads (a stored row and both signer views have them). */
export interface TextFitField {
  readonly field_type: string;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly font_size?: number | null;
}

/** TF-2 — whether a field's typed value is held to its box (a TF-2 type with a box size). */
export function fieldHasTextFit(f: TextFitField): boolean {
  return TEXT_FIT_FIELD_TYPES.has(f.field_type) && typeof f.width === 'number' && f.width > 0 && typeof f.height === 'number' && f.height > 0;
}

/** TF-1 for a field and the text the stamper would print for it; null when the rule doesn't apply. */
export function fieldTextFit(f: TextFitField, printed: string): TextFit | null {
  if (!fieldHasTextFit(f)) return null;
  return textFit({ value: printed, box: { width: f.width as number, height: f.height as number }, fixedSize: f.font_size ?? null });
}

/** TF-6 — about how many lines a box holds at the smallest size (or its fixed size). */
export function boxLineCapacity(box: TextFitBox, fixedSize?: number | null): number {
  const size = fixedOf(fixedSize) ?? TEXT_BOX_MIN_SIZE;
  return Math.max(0, Math.floor(Math.max(0, box.height) / (size * TEXT_BOX_LINE_HEIGHT)));
}

/** TF-6 — the sender's hint for a text box of this size (both field editors), or null for other types. */
export function boxFitHint(f: { readonly field_type: string; readonly width: number; readonly height: number; readonly font_size?: number | null }): string | null {
  if (f.field_type !== 'MULTILINE_TEXT' && f.field_type !== 'TEXT') return null;
  const n = Math.max(1, boxLineCapacity({ width: f.width, height: f.height }, f.font_size ?? null));
  return `Fits about ${n} ${n === 1 ? 'line' : 'lines'}`;
}
