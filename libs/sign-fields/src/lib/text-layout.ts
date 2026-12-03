// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7a, ruling L-4 — the ONE text-in-a-box layout
// rule: the constants and the pure layout the final-PDF stamper uses (libs/documents-rendering
// imports them from here) and that both signer views (sign-web, the app) follow on screen.
// Moved verbatim from libs/documents-rendering/src/lib/pdf-lib-document-rendering.adapter.ts
// (FIELD-PARITY-1 P0-2). Pure TypeScript: no pdf-lib, no DOM — the caller passes the
// font's width measure.

import { helveticaWidth, sanitizeForStamp } from './helvetica-widths.js';

// Greedy word-wrap of `text` to `maxWidth` using the supplied width measure (the
// embedded font's widthOfTextAtSize). Explicit newlines start a new line (an empty
// source line is kept as a blank line); runs of spaces collapse to one; a single
// word wider than the line is broken by character so nothing overflows the margin.
// Pure + deterministic (same input → same lines), so render hash-stability holds.
export function wrapTextToWidth(text: string, measure: (s: string) => number, maxWidth: number): string[] {
  const out: string[] = [];
  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    const words = rawLine.split(/[ \t]+/).filter((w) => w.length > 0);
    if (words.length === 0) {
      out.push('');
      continue;
    }
    let current = '';
    for (const word of words) {
      const trial = current.length === 0 ? word : `${current} ${word}`;
      if (measure(trial) <= maxWidth) {
        current = trial;
        continue;
      }
      if (current.length > 0) out.push(current);
      if (measure(word) <= maxWidth) {
        current = word;
        continue;
      }
      // Hard-break an over-long word.
      let chunk = '';
      for (const ch of word) {
        if (chunk.length > 0 && measure(chunk + ch) > maxWidth) {
          out.push(chunk);
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      current = chunk;
    }
    out.push(current);
  }
  return out;
}

export interface TextBox {
  x: number;
  y: number; // bottom edge (PDF points, bottom-left origin)
  width: number;
  height: number;
}

export interface TextBoxLine {
  text: string;
  x: number;
  y: number; // baseline
}

export interface TextBoxLayout {
  size: number;
  lines: TextBoxLine[];
  truncated: boolean;
}

export const TEXT_BOX_MAX_SIZE = 11;
export const TEXT_BOX_MIN_SIZE = 7;
export const TEXT_BOX_PADDING = 2;
export const TEXT_BOX_LINE_HEIGHT = 1.15; // × font size
// Helvetica (AFM) ascender / descender, as a fraction of the font size.
export const HELVETICA_ASCENT = 0.718;
export const HELVETICA_DESCENT = 0.207;

// The pure layout of `text` (already sanitised) in `box`. `measure(s, size)` is the
// font's widthOfTextAtSize.
// FIELD-PARITY-1 P3 S-7 — `fixedSize` (points): wrap at that size and clip, never shrink.
export function layoutTextInBox(text: string, measure: (s: string, size: number) => number, box: TextBox, fixedSize?: number): TextBoxLayout {
  const value = text.replace(/^\s+|\s+$/g, '');
  if (value.length === 0) return { size: fixedSize ?? TEXT_BOX_MAX_SIZE, lines: [], truncated: false };
  const maxWidth = Math.max(1, box.width - 2 * TEXT_BOX_PADDING);
  const largest = fixedSize ?? TEXT_BOX_MAX_SIZE;
  const smallest = fixedSize ?? TEXT_BOX_MIN_SIZE;
  let size = largest;
  let wrapped: string[] = [];
  let capacity = 0;
  for (size = largest; size >= smallest; size -= 1) {
    const s = size;
    wrapped = wrapTextToWidth(value, (t) => measure(t, s), maxWidth);
    capacity = Math.floor(box.height / (size * TEXT_BOX_LINE_HEIGHT));
    if (capacity >= 1 && wrapped.length <= capacity) break;
  }
  if (size < smallest) size = smallest; // loop ran out: clip at the smallest size (7pt, or the fixed size)
  const keep = Math.max(1, capacity);
  const truncated = wrapped.length > keep;
  const lines = truncated ? wrapped.slice(0, keep) : wrapped;
  const lineHeight = size * TEXT_BOX_LINE_HEIGHT;
  const top = box.y + box.height - (box.height - lines.length * lineHeight) / 2;
  const glyph = (HELVETICA_ASCENT + HELVETICA_DESCENT) * size;
  return {
    size,
    truncated,
    lines: lines.map((t, i) => ({
      text: t,
      x: box.x + TEXT_BOX_PADDING,
      y: top - (i + 1) * lineHeight + (lineHeight - glyph) / 2 + HELVETICA_DESCENT * size,
    })),
  };
}

// ── On screen (TEMPLATES-PARITY-1 item 7a) ─────────────────────────────────────
// Both signer views (sign-web, the app) size a typed value by the PDF rule above: at most
// 11pt and at least 7pt, scaled to the rendered page (px per PDF point). A multi-line field
// wraps inside its box (as the stamper does); a single-line value stays on one line with the
// same cap. Screens have no PDF font, so the width is estimated (a conservative average
// glyph width); the screen still clips anything that would overflow.

/** The estimated average glyph width of the screen font, as a fraction of its size. */
export const SCREEN_TEXT_EM_WIDTH = 0.55;

/** The estimated width of `s` at `size` (same unit as size). */
export function estimatedTextWidth(s: string, size: number): number {
  return s.length * size * SCREEN_TEXT_EM_WIDTH;
}

/** Whether a field type's value wraps inside its box (MULTILINE_TEXT; catalog T-7). */
export function fieldTextWraps(fieldType: string): boolean {
  return fieldType === 'MULTILINE_TEXT';
}

export interface ScreenTextFit {
  /** The font size on screen (px): the PDF size × px per point. */
  readonly fontSize: number;
  /** The PDF size in points (TEXT_BOX_MIN_SIZE..TEXT_BOX_MAX_SIZE, or the fixed size). */
  readonly pointSize: number;
  /** Whether the value wraps (multi-line) or stays on one line. */
  readonly wraps: boolean;
  /** The lines the value takes (1 for a single-line value). */
  readonly lines: number;
}

/**
 * The on-screen size of a typed value in its field box (box in PDF points). `fixedSize` is the
 * field's own font_size setting (wrap at that size, never shrink), as on the PDF.
 */
export function signerTextFit(input: {
  readonly value: string;
  readonly fieldType: string;
  readonly box: { readonly width: number; readonly height: number };
  readonly pxPerPoint: number;
  readonly fixedSize?: number | null;
}): ScreenTextFit {
  const scale = Number.isFinite(input.pxPerPoint) && input.pxPerPoint > 0 ? input.pxPerPoint : 1;
  const fixed = typeof input.fixedSize === 'number' && input.fixedSize > 0 ? input.fixedSize : undefined;
  const box = { x: 0, y: 0, width: Math.max(1, input.box.width), height: Math.max(1, input.box.height) };
  if (fieldTextWraps(input.fieldType)) {
    // TEXT-FIT-1 TF-1 — the stamper's own font widths (no longer an estimate).
    const layout = layoutTextInBox(sanitizeForStamp(input.value), helveticaWidth, box, fixed);
    return { fontSize: layout.size * scale, pointSize: layout.size, wraps: true, lines: Math.max(1, layout.lines.length) };
  }
  const one = input.value.replace(/\s+/g, ' ').trim();
  const smallest = fixed ?? TEXT_BOX_MIN_SIZE;
  const maxWidth = Math.max(1, box.width - 2 * TEXT_BOX_PADDING);
  let size = fixed ?? TEXT_BOX_MAX_SIZE;
  while (size > smallest && (helveticaWidth(sanitizeForStamp(one), size) > maxWidth || size * TEXT_BOX_LINE_HEIGHT > box.height)) size -= 1;
  return { fontSize: size * scale, pointSize: size, wraps: false, lines: 1 };
}
