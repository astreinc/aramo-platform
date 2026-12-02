// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 6 — the ONE rule for a field's label inside its box
// in the field editors (sign-web / field-placement-web and the app): the label shrinks to fit
// the box (height and width), from 11 down to a minimum of 7; below that the web editor ends
// it with an ellipsis and the app truncates it. Units are the caller's on-screen units (px / dp).

export const FIELD_LABEL_FONT_MAX = 11;
export const FIELD_LABEL_FONT_MIN = 7;
/** Line height of the label, as a multiple of its size. */
export const FIELD_LABEL_LINE_HEIGHT = 1.2;
/** The label's estimated average glyph width (semibold), as a fraction of its size. */
export const FIELD_LABEL_EM_WIDTH = 0.6;
/** Horizontal room the box keeps around the label (padding + border). */
export const FIELD_LABEL_INSET_X = 6;
/** Vertical room the box keeps around the label (border). */
export const FIELD_LABEL_INSET_Y = 2;

/** The label's font size for a box of `boxHeight` × `boxWidth` (FIELD_LABEL_FONT_MIN..MAX). */
export function fieldLabelFontSize(boxHeight: number, boxWidth: number, label: string): number {
  const h = Number.isFinite(boxHeight) ? boxHeight : 0;
  const w = Number.isFinite(boxWidth) ? boxWidth : 0;
  const byHeight = (h - FIELD_LABEL_INSET_Y) / FIELD_LABEL_LINE_HEIGHT;
  const chars = Math.max(1, label.trim().length);
  const byWidth = (w - FIELD_LABEL_INSET_X) / (chars * FIELD_LABEL_EM_WIDTH);
  const size = Math.min(FIELD_LABEL_FONT_MAX, byHeight, byWidth);
  // Half-pixel steps keep the size stable while a box is dragged.
  return Math.max(FIELD_LABEL_FONT_MIN, Math.floor(size * 2) / 2);
}
