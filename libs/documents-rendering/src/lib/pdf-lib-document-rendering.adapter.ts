import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';

import {
  isFieldRun,
  type DocumentRenderingPort,
  type InlineFieldPlacement,
  type PrepareFromSourceOptions,
  type PreparedField,
  type RenderModel,
  type RenderProvenance,
  type RenderedOutput,
  type RichBlock,
  type RichRun,
  type SignatureBlockModel,
  type SignatureFieldPlacement,
  type SignatureRoleBlockModel,
} from './document-rendering.port.js';
import { InlineFieldTooWideError, RenderFailedError } from './errors.js';
import { SIGNATURE_SCRIPT_FONT_BASE64 } from './fonts/signature-script.font.js';
import { flattenPdfForm } from './pdf-form-flatten.js';

// DOC-2 boundary 5 — the pdf-lib implementation of DocumentRenderingPort. pdf-lib
// is the initial engine and is confined to THIS file. Determinism is DESIGNED:
// all nondeterministic PDF metadata (producer/creator/creation+mod dates) is
// pinned to constants and object streams are disabled, so identical inputs yield
// byte-identical output. The provenance manifest is the authoritative
// reproducibility proof (R-2-4). No LLM, no network, no filesystem access.

const RENDERER_VERSION = '1.17.1'; // pdf-lib version pinned in package.json
// Fixed epoch for PDF metadata dates — normalizes an otherwise nondeterministic
// field so the output hash is stable across renders of the same input.
const FIXED_DATE = new Date('2000-01-01T00:00:00.000Z');
const PRODUCER = 'Aramo Documents (pdf-lib)';

// GENERATED-path page geometry (US Letter, points).
const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN_X = 54;
const TOP_Y = 740;
const BOTTOM_MARGIN = 54;
const CONTENT_WIDTH = PAGE_WIDTH - 2 * MARGIN_X;
const TITLE_SIZE = 18;
const HEADING_SIZE = 14;
const BODY_SIZE = 11;
const LINE_HEIGHT_FACTOR = 1.4;
const BLOCK_GAP = 6;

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

// ── Text in a box (FIELD-PARITY-1 P0-2) ────────────────────────────────────────
// The ONE text stamper for values drawn into a field box on a final PDF: the signer's
// typed text, profile values and the fixed-form prefill. In order:
//   1. characters the standard font can't draw are replaced with "?" (WinAnsi);
//   2. the value wraps to the box width over as many lines as fit at 11pt;
//   3. if it doesn't fit, the font shrinks 1pt at a time down to 7pt, re-wrapping;
//   4. if it still doesn't fit at 7pt, only the lines that fit are drawn and the
//      result says `truncated: true` (the caller records it in the audit trail).
// The text block is centred vertically in the box with 2pt side padding, so every
// glyph (ascender to descender) stays inside the box. Pure + deterministic.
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
const TEXT_BOX_PADDING = 2;
const TEXT_BOX_LINE_HEIGHT = 1.15; // × font size
// Helvetica (AFM) ascender / descender, as a fraction of the font size.
const HELVETICA_ASCENT = 0.718;
const HELVETICA_DESCENT = 0.207;

// pdf-lib's own drawText handling (cleanText / lineSplit) removes or splits on these,
// so they never reach the encoder.
const PDF_LIB_HANDLED = /[\t\n\f\r\v\b\u0085\u2028\u2029]/;
const charsetCache = new WeakMap<PDFFont, ReadonlySet<number>>();
function charsetOf(font: PDFFont): ReadonlySet<number> {
  let set = charsetCache.get(font);
  if (set === undefined) {
    set = new Set(font.getCharacterSet());
    charsetCache.set(font, set);
  }
  return set;
}

// WinAnsi rule — the one place: a character the font can't encode prints as "?", so a
// value never breaks the render. Line breaks become "\n" and tabs a space.
export function sanitizeWinAnsi(text: string, font: PDFFont): string {
  const charset = charsetOf(font);
  let out = '';
  for (const ch of text.replace(/\r\n?|[\u0085\u2028\u2029\f\v]/g, '\n').replace(/\t/g, ' ')) {
    out += ch === '\n' || charset.has(ch.codePointAt(0) ?? -1) ? ch : '?';
  }
  return out;
}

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

// Draw `value` inside `box` on `page` (sanitise → wrap → shrink → clip).
export function stampTextInBox(page: PDFPage, font: PDFFont, box: TextBox, value: string, fixedSize?: number): TextBoxLayout {
  const layout = layoutTextInBox(sanitizeWinAnsi(value, font), (s, size) => font.widthOfTextAtSize(s, size), box, fixedSize);
  const color = rgb(0, 0, 0);
  for (const line of layout.lines) {
    if (line.text.length > 0) page.drawText(line.text, { x: line.x, y: line.y, size: layout.size, font, color });
  }
  return layout;
}

// A placement with no box size (legacy rows / engine fields): drawn exactly as before —
// one unbounded run at (x, y) — except that a character the font can't encode prints as
// "?" instead of failing the render. Every value that rendered before renders the same.
export function stampTextUnbounded(page: PDFPage, font: PDFFont, at: { x: number; y: number }, value: string, size = TEXT_BOX_MAX_SIZE): void {
  const charset = charsetOf(font);
  let text = '';
  for (const ch of value) text += PDF_LIB_HANDLED.test(ch) || charset.has(ch.codePointAt(0) ?? -1) ? ch : '?';
  page.drawText(text, { x: at.x, y: at.y, size, font, color: rgb(0, 0, 0) });
}

// ── Fixed signature block (B2, spec §9.3 / Amendment A1 §2.3) ──────────────────
// Three equal columns across the content width: TALENT SIGNATURE (signature area) ·
// PRINTED NAME (the bound talent name, wrapped to the column) · DATE SIGNED (blank;
// stamped at signing). Geometry is computed by the PURE layoutSignatureBlock so any
// GENERATED renderer (rtr-generated-v1 today, rtr-html-v1 next) appends the identical
// block via PdfLibDocumentRenderingAdapter.appendSignatureBlock.
const SIG_COLUMN_GAP = 18;
const SIG_TOP_GAP = 28; // space between the content and the block
const SIG_AREA_HEIGHT = 40; // writable area above each rule
const SIG_LABEL_SIZE = 8;
const SIG_NAME_SIZE = 10;
const SIG_LABEL_GAP = 11; // rule → label baseline
const SIG_DATE_FIELD_HEIGHT = 16;
export const SIGNATURE_BLOCK_HEIGHT = SIG_TOP_GAP + SIG_AREA_HEIGHT + SIG_LABEL_GAP + SIG_LABEL_SIZE;

export interface SignatureBlockLayout {
  // true when the block does not fit above the bottom margin and must start a new page
  // (the block is never split across pages).
  new_page: boolean;
  rule_y: number;
  label_y: number;
  columns: ReadonlyArray<{ x: number; width: number; label: string }>;
  printed_name_lines: ReadonlyArray<{ text: string; y: number }>;
  fields: ReadonlyArray<Omit<SignatureFieldPlacement, 'page_number'>>;
  // cursor after the block (same page as the block).
  next_y: number;
}

export function layoutSignatureBlock(
  cursorY: number,
  printedName: string,
  measureName: (s: string) => number,
): SignatureBlockLayout {
  const newPage = cursorY - SIGNATURE_BLOCK_HEIGHT < BOTTOM_MARGIN;
  const top = newPage ? TOP_Y : cursorY;
  const colWidth = (CONTENT_WIDTH - 2 * SIG_COLUMN_GAP) / 3;
  const colX = [0, 1, 2].map((i) => MARGIN_X + i * (colWidth + SIG_COLUMN_GAP));
  const ruleY = top - SIG_TOP_GAP - SIG_AREA_HEIGHT;
  // Printed name: wrapped to the column, bottom line sits just above the rule; at most
  // as many lines as fit in the area (extra lines are dropped from the TOP — never drawn
  // over the label). Deterministic.
  const lineHeight = SIG_NAME_SIZE * LINE_HEIGHT_FACTOR;
  const maxLines = Math.max(1, Math.floor((SIG_AREA_HEIGHT - 4) / lineHeight));
  const wrapped = wrapTextToWidth(printedName, measureName, colWidth).filter((l) => l.length > 0);
  const kept = wrapped.slice(Math.max(0, wrapped.length - maxLines));
  const printed = kept.map((text, i) => ({ text, y: ruleY + 4 + (kept.length - 1 - i) * lineHeight }));
  const x0 = colX[0] as number;
  const x1 = colX[1] as number;
  const x2 = colX[2] as number;
  return {
    new_page: newPage,
    rule_y: ruleY,
    label_y: ruleY - SIG_LABEL_GAP,
    columns: [
      { x: x0, width: colWidth, label: 'TALENT SIGNATURE' },
      { x: x1, width: colWidth, label: 'PRINTED NAME' },
      { x: x2, width: colWidth, label: 'DATE SIGNED' },
    ],
    printed_name_lines: printed,
    fields: [
      { field_type: 'SIGNATURE', x: x0, y: ruleY + 2, width: colWidth, height: SIG_AREA_HEIGHT - 4 },
      { field_type: 'SIGNER_NAME', x: x1, y: ruleY + 2, width: colWidth, height: SIG_AREA_HEIGHT - 4 },
      { field_type: 'SIGN_DATE', x: x2, y: ruleY + 2, width: colWidth, height: SIG_DATE_FIELD_HEIGHT },
    ],
    next_y: ruleY - SIG_LABEL_GAP - SIG_LABEL_SIZE,
  };
}

// ── Per-role signature blocks (Amendment M-A6 §3.3) ─────────────────────────────
// The SAME three columns as the fixed block, under a bold role-label line. The printed
// name column is left empty (a SIGNER_NAME placement Sign fills at signing). Blocks are
// stacked with a gap; each block is kept whole on one page.
const ROLE_LABEL_SIZE = 9;
const ROLE_LABEL_GAP = 6; // role label baseline → top of the signature area
const ROLE_BLOCK_GAP = 10; // between consecutive role blocks
export const ROLE_SIGNATURE_BLOCK_HEIGHT = SIGNATURE_BLOCK_HEIGHT + ROLE_LABEL_SIZE + ROLE_LABEL_GAP;

export interface RoleSignatureBlockLayout {
  new_page: boolean;
  role_key: string;
  label_text: string;
  label_y: number;
  rule_y: number;
  column_label_y: number;
  columns: ReadonlyArray<{ x: number; width: number; label: string }>;
  fields: ReadonlyArray<Omit<SignatureFieldPlacement, 'page_number'>>;
  next_y: number;
}

export function layoutRoleSignatureBlock(
  cursorY: number,
  block: SignatureRoleBlockModel,
  measureLabel: (s: string) => number,
): RoleSignatureBlockLayout {
  const newPage = cursorY - ROLE_SIGNATURE_BLOCK_HEIGHT < BOTTOM_MARGIN;
  const top = newPage ? TOP_Y : cursorY;
  const colWidth = (CONTENT_WIDTH - 2 * SIG_COLUMN_GAP) / 3;
  const colX = [0, 1, 2].map((i) => MARGIN_X + i * (colWidth + SIG_COLUMN_GAP));
  const labelY = top - SIG_TOP_GAP;
  const ruleY = labelY - ROLE_LABEL_GAP - SIG_AREA_HEIGHT;
  // The role label is one line: an over-long label is cut (deterministically) to the width.
  const lines = wrapTextToWidth(block.label, measureLabel, CONTENT_WIDTH).filter((l) => l.length > 0);
  const label_text = lines[0] ?? block.role_key;
  const x0 = colX[0] as number;
  const x1 = colX[1] as number;
  const x2 = colX[2] as number;
  return {
    new_page: newPage,
    role_key: block.role_key,
    label_text,
    label_y: labelY,
    rule_y: ruleY,
    column_label_y: ruleY - SIG_LABEL_GAP,
    columns: [
      { x: x0, width: colWidth, label: 'SIGNATURE' },
      { x: x1, width: colWidth, label: 'PRINTED NAME' },
      { x: x2, width: colWidth, label: 'DATE SIGNED' },
    ],
    fields: [
      { field_type: 'SIGNATURE', x: x0, y: ruleY + 2, width: colWidth, height: SIG_AREA_HEIGHT - 4, role_key: block.role_key },
      { field_type: 'SIGNER_NAME', x: x1, y: ruleY + 2, width: colWidth, height: SIG_DATE_FIELD_HEIGHT, role_key: block.role_key },
      { field_type: 'SIGN_DATE', x: x2, y: ruleY + 2, width: colWidth, height: SIG_DATE_FIELD_HEIGHT, role_key: block.role_key },
    ],
    next_y: ruleY - SIG_LABEL_GAP - SIG_LABEL_SIZE - ROLE_BLOCK_GAP,
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function manifestSha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// The manifest projection of a model: identical to the model except letterhead bytes are
// replaced by their sha256 (bytes do not JSON-serialise meaningfully). A model without a
// letterhead is returned unchanged, so v1 manifests hash exactly as before.
export function manifestProjection(model: RenderModel): unknown {
  if (model.letterhead === undefined) return model;
  const { image_format, image_sha256, name, rule_color } = model.letterhead;
  // Feature-Parity §1.10 — the rule colour enters the manifest only when present.
  return { ...model, letterhead: { image_format, image_sha256, name, ...(rule_color !== undefined ? { rule_color } : {}) } };
}

// ── Rich (rtr-html-v1) run layout ──────────────────────────────────────────────────
// Greedy line fill over styled words. Each word is measured in its own font; a single
// space separates words (runs of whitespace collapse); '\n' forces a break; a word wider
// than the line is hard-broken via wrapTextToWidth. Pure + deterministic.
interface RunStyle {
  bold: boolean;
  italic: boolean;
  underline: boolean;
}
export interface LaidOutSegment {
  text: string;
  style: RunStyle;
  // leading space before this segment (0 for the first segment on a line)
  space_before: boolean;
  space_underline: boolean;
  // TEMPLATE-FIELDS-1 F-8 — an inline field box (text is ''); absent for text.
  box?: { field_key: string; width: number; height: number };
}
type Measure = (text: string, style: RunStyle) => number;

// F-8 — a box sits this far below the text baseline (its bottom edge), like an underline.
const BOX_DROP = 3;

// F-8 — how far a line holding boxes moves its baseline down so its tallest box clears the line
// above (0 for a line without boxes: the layout is exactly as before).
function boxLineExtra(segs: readonly LaidOutSegment[], size: number): number {
  let tallest = 0;
  for (const seg of segs) if (seg.box !== undefined && seg.box.height > tallest) tallest = seg.box.height;
  return tallest === 0 ? 0 : Math.max(0, tallest - BOX_DROP - size);
}

export function layoutRuns(runs: readonly RichRun[], measure: Measure, maxWidth: number): LaidOutSegment[][] {
  type Tok =
    | { kind: 'word'; text: string; style: RunStyle }
    | { kind: 'space'; style: RunStyle }
    | { kind: 'break' }
    | { kind: 'box'; field_key: string; width: number; height: number };
  const toks: Tok[] = [];
  for (const r of runs) {
    if (isFieldRun(r)) {
      // F-9 — a box wider than its line never shrinks: refused (the domain refuses it at save).
      if (r.width > maxWidth) throw new InlineFieldTooWideError(r.field_key, r.width, maxWidth);
      toks.push({ kind: 'box', field_key: r.field_key, width: r.width, height: r.height });
      continue;
    }
    const style: RunStyle = { bold: r.bold === true, italic: r.italic === true, underline: r.underline === true };
    const parts = r.text.replace(/\r\n?/g, '\n').split(/(\n|[ \t]+)/);
    for (const part of parts) {
      if (part === '') continue;
      if (part === '\n') toks.push({ kind: 'break' });
      else if (/^[ \t]+$/.test(part)) toks.push({ kind: 'space', style });
      else toks.push({ kind: 'word', text: part, style });
    }
  }
  const lines: LaidOutSegment[][] = [];
  let line: LaidOutSegment[] = [];
  let width = 0;
  let pendingSpace: RunStyle | null = null;
  const spaceW = (st: RunStyle): number => measure(' ', st);
  const pushLine = (): void => {
    lines.push(line);
    line = [];
    width = 0;
    pendingSpace = null;
  };
  for (const t of toks) {
    if (t.kind === 'break') {
      pushLine();
      continue;
    }
    if (t.kind === 'space') {
      if (line.length > 0) pendingSpace = t.style;
      continue;
    }
    if (t.kind === 'box') {
      // F-8 — atomic: a box that does not fit moves whole to the next line.
      const bsp: RunStyle | null = line.length > 0 ? pendingSpace : null;
      const bextra = bsp !== null ? spaceW(bsp) : 0;
      if (line.length > 0 && width + bextra + t.width > maxWidth) pushLine();
      const spaced = line.length > 0 && bsp !== null;
      line.push({ text: '', style: bsp ?? { bold: false, italic: false, underline: false }, space_before: spaced, space_underline: false, box: { field_key: t.field_key, width: t.width, height: t.height } });
      width += (spaced ? bextra : 0) + t.width;
      pendingSpace = null;
      continue;
    }
    const w = measure(t.text, t.style);
    const sp: RunStyle | null = line.length > 0 ? pendingSpace : null;
    const extra = sp !== null ? spaceW(sp) : 0;
    if (line.length > 0 && width + extra + w > maxWidth) pushLine();
    if (w > maxWidth) {
      const pieces = wrapTextToWidth(t.text, (s) => measure(s, t.style), maxWidth);
      pieces.forEach((piece, i) => {
        if (i > 0) pushLine();
        line.push({ text: piece, style: t.style, space_before: false, space_underline: false });
        width = measure(piece, t.style);
      });
      pendingSpace = null;
      continue;
    }
    const hasSpace = line.length > 0 && sp !== null;
    line.push({ text: t.text, style: t.style, space_before: hasSpace, space_underline: hasSpace && sp !== null && sp.underline && t.style.underline });
    width += (hasSpace ? extra : 0) + w;
    pendingSpace = null;
  }
  if (line.length > 0 || lines.length === 0 || toks[toks.length - 1]?.kind === 'break') lines.push(line);
  return lines;
}

const LIST_INDENT = 18;
// TEMPLATE-CONTENT-2 C-9 — v2 heading levels, table and rule geometry.
const HEADING_SIZE_H3 = 12.5;
const HEADING_SIZE_H4 = 11.5;
const TABLE_CELL_PADDING = 4;
const TABLE_BORDER = 0.5;
const RULE_SPACE = BODY_SIZE * LINE_HEIGHT_FACTOR;
const LIST_ITEM_GAP = 2;
const LETTERHEAD_TOP = 762;

// TEMPLATE-FIELDS-1 F-9 — the width an inline field box may use where it sits, in points: the
// content width in a paragraph, a list item's text width at its nesting level (0 = top level),
// or a table cell's text width for a table of `columns` columns. The same geometry the renderer
// lays out with, so the domain's save-time check (field_too_wide) and the render agree.
export type InlineFieldPlace = { in: 'paragraph' } | { in: 'list'; level: number } | { in: 'table'; columns: number };

export function inlineFieldMaxWidth(place: InlineFieldPlace): number {
  if (place.in === 'paragraph') return CONTENT_WIDTH;
  if (place.in === 'list') {
    const textX = MARGIN_X + place.level * LIST_INDENT + LIST_INDENT;
    return PAGE_WIDTH - MARGIN_X - textX;
  }
  return CONTENT_WIDTH / Math.max(1, place.columns) - 2 * TABLE_CELL_PADDING;
}

// `#RRGGBB` → pdf-lib rgb components (0..1), or null when not a 6-digit hex colour.
function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  if (!/^#[0-9A-Fa-f]{6}$/.test(hex)) return null;
  const c = (i: number) => parseInt(hex.slice(i, i + 2), 16) / 255;
  return { r: c(1), g: c(3), b: c(5) };
}
const LETTERHEAD_MAX_HEIGHT = 44;
const LETTERHEAD_MAX_WIDTH = 170;
const LETTERHEAD_NAME_SIZE = 13;

@Injectable()
export class PdfLibDocumentRenderingAdapter implements DocumentRenderingPort {
  private pinMetadata(doc: PDFDocument): void {
    doc.setProducer(PRODUCER);
    doc.setCreator(PRODUCER);
    doc.setCreationDate(FIXED_DATE);
    doc.setModificationDate(FIXED_DATE);
  }

  private async save(doc: PDFDocument): Promise<Uint8Array> {
    // useObjectStreams: false → stable, deterministic serialization.
    return doc.save({ useObjectStreams: false });
  }

  async renderGenerated(model: RenderModel): Promise<RenderedOutput> {
    try {
      const doc = await PDFDocument.create();
      this.pinMetadata(doc);
      doc.setTitle(model.title);
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const bold = await doc.embedFont(StandardFonts.HelveticaBold);

      let page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]); // US Letter
      let cursorY = TOP_Y;
      // TEMPLATE-FIELDS-1 F-8 — the inline field boxes the rich path drew (none elsewhere).
      let inlineFields: InlineFieldPlacement[] = [];
      // A1 §2.4 — letterhead (rich path only): the frozen logo + organisation name.
      if (model.letterhead !== undefined) {
        const lh = model.letterhead;
        const img = lh.image_format === 'PNG' ? await doc.embedPng(lh.image_bytes) : await doc.embedJpg(lh.image_bytes);
        const scale = Math.min(LETTERHEAD_MAX_HEIGHT / img.height, LETTERHEAD_MAX_WIDTH / img.width, 1);
        const w = img.width * scale;
        const h = img.height * scale;
        page.drawImage(img, { x: MARGIN_X, y: LETTERHEAD_TOP - h, width: w, height: h });
        if (lh.name !== null && lh.name.trim().length > 0) {
          const nameX = MARGIN_X + w + 12;
          const nameLines = wrapTextToWidth(lh.name.trim(), (s) => bold.widthOfTextAtSize(s, LETTERHEAD_NAME_SIZE), PAGE_WIDTH - MARGIN_X - nameX).slice(0, 2);
          const blockH = nameLines.length * LETTERHEAD_NAME_SIZE * LINE_HEIGHT_FACTOR;
          let ny = LETTERHEAD_TOP - h / 2 + blockH / 2 - LETTERHEAD_NAME_SIZE;
          for (const l of nameLines) {
            page.drawText(l, { x: nameX, y: ny, size: LETTERHEAD_NAME_SIZE, font: bold, color: rgb(0, 0, 0) });
            ny -= LETTERHEAD_NAME_SIZE * LINE_HEIGHT_FACTOR;
          }
        }
        cursorY = Math.min(TOP_Y, LETTERHEAD_TOP - h - 24);
        // Feature-Parity §1.10 (Sign branding) — an optional brand-coloured rule under the
        // letterhead. Absent ⇒ nothing drawn (byte-identical to before).
        const rule = lh.rule_color !== undefined ? hexToRgb(lh.rule_color) : null;
        if (rule !== null) {
          const ruleY = LETTERHEAD_TOP - h - 10;
          page.drawLine({ start: { x: MARGIN_X, y: ruleY }, end: { x: PAGE_WIDTH - MARGIN_X, y: ruleY }, thickness: 2, color: rgb(rule.r, rule.g, rule.b) });
        }
      }
      // Word-wrap each block to the content width; a line that would cross the bottom
      // margin starts a new page. Long paragraphs therefore flow instead of running off
      // the page edge.
      const drawWrapped = (text: string, size: number, useBold: boolean) => {
        const f = useBold ? bold : font;
        const lines = wrapTextToWidth(text, (s) => f.widthOfTextAtSize(s, size), CONTENT_WIDTH);
        const lineHeight = size * LINE_HEIGHT_FACTOR;
        for (const line of lines) {
          if (cursorY - size < BOTTOM_MARGIN) {
            page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
            cursorY = TOP_Y;
          }
          if (line.length > 0) {
            page.drawText(line, { x: MARGIN_X, y: cursorY, size, font: f, color: rgb(0, 0, 0) });
          }
          cursorY -= lineHeight;
        }
        cursorY -= BLOCK_GAP;
      };

      drawWrapped(model.title, TITLE_SIZE, true);
      cursorY -= BLOCK_GAP;
      if (model.rich_blocks !== undefined) {
        // A1 §2.3 — rich content. Oblique faces are embedded ONLY on this path so the
        // rtr-generated-v1 output stays byte-identical.
        const italic = await doc.embedFont(StandardFonts.HelveticaOblique);
        const boldItalic = await doc.embedFont(StandardFonts.HelveticaBoldOblique);
        const fontFor = (st: RunStyle): PDFFont => (st.bold ? (st.italic ? boldItalic : bold) : st.italic ? italic : font);
        const ensureRoom = (size: number): void => {
          if (cursorY - size < BOTTOM_MARGIN) {
            page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
            cursorY = TOP_Y;
          }
        };
        // TEMPLATE-CONTENT-2 C-9 — the WinAnsi rule applies on the rich path too: a character the
        // standard fonts can't encode prints as "?" instead of failing the render (it used to throw
        // while measuring). Text the fonts can encode is unchanged, so v1 output is byte-identical.
        const safeRuns = (runs: readonly RichRun[]): RichRun[] => runs.map((r) => (isFieldRun(r) ? r : { ...r, text: sanitizeWinAnsi(r.text, font) }));
        // TEMPLATE-FIELDS-1 F-8 — every inline field box drawn, in drawing order.
        const inlinePlaced: InlineFieldPlacement[] = [];
        inlineFields = inlinePlaced;
        // One laid-out line at (x0, cursorY): the same draw calls in the same order as before.
        const drawSegs = (segs: ReturnType<typeof layoutRuns>[number], x0: number, size: number): void => {
          let x = x0;
          for (const seg of segs) {
            const f = fontFor(seg.style);
            if (seg.box !== undefined) {
              // F-8 — a light outline where Sign will place the field; the position is recorded.
              if (seg.space_before) x += f.widthOfTextAtSize(' ', size);
              const bx = { x, y: cursorY - BOX_DROP, width: seg.box.width, height: seg.box.height };
              page.drawRectangle({ ...bx, borderColor: rgb(0.62, 0.66, 0.7), borderWidth: 0.5 });
              inlinePlaced.push({ field_key: seg.box.field_key, page_number: doc.getPages().indexOf(page), ...bx });
              x += seg.box.width;
              continue;
            }
            if (seg.space_before) {
              const sw = f.widthOfTextAtSize(' ', size);
              if (seg.space_underline) {
                page.drawLine({ start: { x, y: cursorY - 1.5 }, end: { x: x + sw, y: cursorY - 1.5 }, thickness: 0.6, color: rgb(0, 0, 0) });
              }
              x += sw;
            }
            const w = f.widthOfTextAtSize(seg.text, size);
            page.drawText(seg.text, { x, y: cursorY, size, font: f, color: rgb(0, 0, 0) });
            if (seg.style.underline) {
              page.drawLine({ start: { x, y: cursorY - 1.5 }, end: { x: x + w, y: cursorY - 1.5 }, thickness: 0.6, color: rgb(0, 0, 0) });
            }
            x += w;
          }
        };
        const layout = (runs: readonly RichRun[], size: number, width: number) => {
          const measure: Measure = (t, st) => fontFor(st).widthOfTextAtSize(t, size);
          return layoutRuns(safeRuns(runs), measure, width);
        };
        const drawRuns = (runs: readonly RichRun[], size: number, x0: number, width: number, marker?: { text: string; x: number }) => {
          const lines = layout(runs, size, width);
          const lineHeight = size * LINE_HEIGHT_FACTOR;
          lines.forEach((segs, li) => {
            // F-8 — a line holding a box grows to its tallest box; the whole line (box included)
            // moves to the next page when it does not fit. Without boxes extra is 0 (unchanged).
            const extra = boxLineExtra(segs, size);
            ensureRoom(size + extra);
            cursorY -= extra;
            if (li === 0 && marker !== undefined) {
              page.drawText(marker.text, { x: marker.x, y: cursorY, size, font, color: rgb(0, 0, 0) });
            }
            drawSegs(segs, x0, size);
            cursorY -= lineHeight;
          });
        };
        const newPage = (): void => {
          page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
          cursorY = TOP_Y;
        };
        const headingSize = (level: 3 | 4 | undefined): number => (level === 3 ? HEADING_SIZE_H3 : level === 4 ? HEADING_SIZE_H4 : HEADING_SIZE);
        // C-9 tables: equal column widths, padded cells wrapped at their width, thin borders. A row
        // that does not fit starts a new page (the header row repeats there); a row taller than a
        // page splits between lines.
        const drawTable = (b: Extract<RichBlock, { kind: 'table' }>): void => {
          const cols = Math.max(1, ...b.rows.map((r) => r.length));
          const colW = CONTENT_WIDTH / cols;
          const lineHeight = BODY_SIZE * LINE_HEIGHT_FACTOR;
          const laidOut = b.rows.map((row, ri) =>
            Array.from({ length: cols }, (_v, ci) => {
              const runs = row[ci] ?? [];
              return layout(b.header && ri === 0 ? runs.map((r) => ({ ...r, bold: true })) : runs, BODY_SIZE, colW - 2 * TABLE_CELL_PADDING);
            }),
          );
          const rowLines = (ri: number): number => Math.max(1, ...(laidOut[ri] ?? []).map((c) => c.length));
          // F-8 — the extra height boxes add to lines [from, to) of row `ri`: the largest over its
          // cells (0 without boxes, so a row is exactly as tall as before).
          const rowExtra = (ri: number, from: number, to: number): number => {
            let most = 0;
            for (const cell of laidOut[ri] ?? []) {
              let sum = 0;
              for (let l = from; l < Math.min(to, cell.length); l += 1) sum += boxLineExtra(cell[l] ?? [], BODY_SIZE);
              if (sum > most) most = sum;
            }
            return most;
          };
          const rowHeight = (ri: number, from: number, to: number): number => (to - from) * lineHeight + rowExtra(ri, from, to) + 2 * TABLE_CELL_PADDING;
          const border = (x1: number, y1: number, x2: number, y2: number): void => {
            page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: TABLE_BORDER, color: rgb(0, 0, 0) });
          };
          // Draw lines [from, to) of row `ri` as one bordered band at the cursor.
          const drawBand = (ri: number, from: number, to: number): void => {
            const top = cursorY + BODY_SIZE;
            const h = (to - from) * lineHeight + rowExtra(ri, from, to) + 2 * TABLE_CELL_PADDING;
            border(MARGIN_X, top, MARGIN_X + CONTENT_WIDTH, top);
            border(MARGIN_X, top - h, MARGIN_X + CONTENT_WIDTH, top - h);
            for (let c = 0; c <= cols; c += 1) border(MARGIN_X + c * colW, top, MARGIN_X + c * colW, top - h);
            const saved = cursorY;
            for (let c = 0; c < cols; c += 1) {
              cursorY = saved - TABLE_CELL_PADDING;
              const lines = (laidOut[ri] ?? [])[c] ?? [];
              for (let l = from; l < Math.min(to, lines.length); l += 1) {
                cursorY -= boxLineExtra(lines[l] ?? [], BODY_SIZE);
                drawSegs(lines[l] ?? [], MARGIN_X + c * colW + TABLE_CELL_PADDING, BODY_SIZE);
                cursorY -= lineHeight;
              }
            }
            cursorY = saved - h;
          };
          const roomFor = (ri: number, from: number, to: number): boolean => cursorY + BODY_SIZE - rowHeight(ri, from, to) >= BOTTOM_MARGIN;
          const pageRoom = TOP_Y + BODY_SIZE - BOTTOM_MARGIN;
          // The header repeats only when it is a modest part of a page (an enormous header row
          // would leave no room for the rows it heads).
          const headerRepeats = b.header && b.rows.length > 1 && rowHeight(0, 0, rowLines(0)) <= pageRoom / 3;
          const breakPage = (ri: number): void => {
            newPage();
            if (ri > 0 && headerRepeats) drawBand(0, 0, rowLines(0));
          };
          for (let ri = 0; ri < b.rows.length; ri += 1) {
            const total = rowLines(ri);
            const headerH = ri > 0 && headerRepeats ? rowHeight(0, 0, rowLines(0)) : 0;
            // A row that fits on a fresh page never splits: it moves there whole.
            if (!roomFor(ri, 0, total) && rowHeight(ri, 0, total) + headerH <= pageRoom) breakPage(ri);
            let from = 0;
            while (from < total) {
              let fit = total - from;
              while (fit > 1 && !roomFor(ri, from, from + fit)) fit -= 1;
              // Not even one line fits here: continue on a new page (one line always fits on a
              // fresh page, so this never loops).
              if (!roomFor(ri, from, from + fit) && cursorY < TOP_Y) {
                breakPage(ri);
                continue;
              }
              drawBand(ri, from, from + fit);
              from += fit;
              if (from < total) breakPage(ri);
            }
          }
          cursorY -= BLOCK_GAP;
        };
        const drawBlocks = (blocks: readonly RichBlock[], level: number): void => {
          for (const [bi, b] of blocks.entries()) {
            if (b.kind === 'heading') {
              const size = headingSize(b.level);
              const runs = b.runs.map((r) => ({ ...r, bold: true }));
              if (model.heading_keep_with_next === true && bi < blocks.length - 1 && cursorY < TOP_Y) {
                // C-9 keep-with-next (v2 only): the heading and the first line after it share a page.
                const needed = layout(runs, size, CONTENT_WIDTH).length * size * LINE_HEIGHT_FACTOR + BLOCK_GAP + BODY_SIZE * LINE_HEIGHT_FACTOR;
                if (cursorY - needed < BOTTOM_MARGIN) newPage();
              }
              drawRuns(runs, size, MARGIN_X, CONTENT_WIDTH);
              cursorY -= BLOCK_GAP;
            } else if (b.kind === 'paragraph') {
              drawRuns(b.runs, BODY_SIZE, MARGIN_X, CONTENT_WIDTH);
              cursorY -= BLOCK_GAP;
            } else if (b.kind === 'list') {
              const markerX = MARGIN_X + level * LIST_INDENT;
              const textX = markerX + LIST_INDENT;
              b.items.forEach((item, i) => {
                const marker = b.ordered ? `${i + 1}.` : '•';
                drawRuns(item.runs, BODY_SIZE, textX, PAGE_WIDTH - MARGIN_X - textX, { text: marker, x: markerX });
                if (item.children.length > 0) drawBlocks(item.children, level + 1);
                cursorY -= LIST_ITEM_GAP;
              });
              if (level === 0) cursorY -= BLOCK_GAP;
            } else if (b.kind === 'table') {
              drawTable(b);
            } else if (b.kind === 'rule') {
              ensureRoom(RULE_SPACE);
              page.drawLine({ start: { x: MARGIN_X, y: cursorY + BODY_SIZE / 2 }, end: { x: MARGIN_X + CONTENT_WIDTH, y: cursorY + BODY_SIZE / 2 }, thickness: TABLE_BORDER, color: rgb(0, 0, 0) });
              cursorY -= RULE_SPACE;
            } else {
              // page_break: a new page, unless the cursor is already at the top of one.
              if (cursorY < TOP_Y) newPage();
            }
          }
        };
        drawBlocks(model.rich_blocks, 0);
      } else {
        for (const block of model.blocks) {
          const isHeading = block.type === 'HEADING';
          drawWrapped(block.text, isHeading ? HEADING_SIZE : BODY_SIZE, isHeading);
        }
      }

      let signature_fields: SignatureFieldPlacement[] | undefined;
      if (model.signature_blocks !== undefined && model.signature_blocks.length > 0) {
        // M-A6 §3.3 — one block per SIGNER role (replaces the single fixed block).
        signature_fields = [];
        for (const role of model.signature_blocks) {
          const appended = this.appendRoleSignatureBlock(doc, page, cursorY, role, bold);
          page = appended.page;
          cursorY = appended.cursorY;
          signature_fields.push(...appended.fields);
        }
      } else if (model.signature_block !== undefined) {
        const appended = this.appendSignatureBlock(doc, page, cursorY, model.signature_block, font, bold);
        page = appended.page;
        cursorY = appended.cursorY;
        signature_fields = appended.fields;
      }

      const bytes = await this.save(doc);
      const output_sha256 = sha256Hex(bytes);
      const provenance: RenderProvenance = {
        renderer: 'PDF_LIB',
        renderer_version: RENDERER_VERSION,
        template_version_id: model.template_version_id,
        // F-10 — with inline field boxes the manifest hash covers their recorded positions too;
        // without them it is exactly the model projection's hash, as before.
        render_manifest_sha256: manifestSha256(
          inlineFields.length > 0 ? { model: manifestProjection(model), inline_fields: inlineFields } : manifestProjection(model),
        ),
        output_sha256,
      };
      return {
        bytes,
        sha256: output_sha256,
        page_count: doc.getPageCount(),
        provenance,
        ...(signature_fields !== undefined ? { signature_fields } : {}),
        ...(inlineFields.length > 0 ? { inline_fields: inlineFields } : {}),
      };
    } catch (e) {
      if (e instanceof RenderFailedError) throw e;
      throw new RenderFailedError(e instanceof Error ? e.message : String(e));
    }
  }

  // M-A6 §3.3 — append one SIGNER role's block at the cursor (new page when it does not
  // fit; never split). Placements carry the role_key.
  appendRoleSignatureBlock(
    doc: PDFDocument,
    page: PDFPage,
    cursorY: number,
    block: SignatureRoleBlockModel,
    bold: PDFFont,
  ): { page: PDFPage; cursorY: number; fields: SignatureFieldPlacement[] } {
    const layout = layoutRoleSignatureBlock(cursorY, block, (s) => bold.widthOfTextAtSize(s, ROLE_LABEL_SIZE));
    let target = page;
    if (layout.new_page) target = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    const pageIndex = doc.getPages().indexOf(target);
    const ink = rgb(0, 0, 0);
    const muted = rgb(0.35, 0.35, 0.35);
    target.drawText(layout.label_text, { x: MARGIN_X, y: layout.label_y, size: ROLE_LABEL_SIZE, font: bold, color: ink });
    for (const col of layout.columns) {
      target.drawLine({ start: { x: col.x, y: layout.rule_y }, end: { x: col.x + col.width, y: layout.rule_y }, thickness: 0.75, color: ink });
      target.drawText(col.label, { x: col.x, y: layout.column_label_y, size: SIG_LABEL_SIZE, font: bold, color: muted });
    }
    return { page: target, cursorY: layout.next_y, fields: layout.fields.map((f) => ({ ...f, page_number: pageIndex })) };
  }

  // B2 / A1 §2.3 — append the fixed signature block at the cursor (new page when it does
  // not fit; never split). Shared by every GENERATED content renderer. Returns the page +
  // cursor after the block and the field placements (0-based page index).
  appendSignatureBlock(
    doc: PDFDocument,
    page: PDFPage,
    cursorY: number,
    block: SignatureBlockModel,
    font: PDFFont,
    bold: PDFFont,
  ): { page: PDFPage; cursorY: number; fields: SignatureFieldPlacement[] } {
    const layout = layoutSignatureBlock(cursorY, block.printed_name, (s) => font.widthOfTextAtSize(s, SIG_NAME_SIZE));
    let target = page;
    if (layout.new_page) target = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    const pageIndex = doc.getPages().indexOf(target);
    const ink = rgb(0, 0, 0);
    const muted = rgb(0.35, 0.35, 0.35);
    for (const col of layout.columns) {
      target.drawLine({
        start: { x: col.x, y: layout.rule_y },
        end: { x: col.x + col.width, y: layout.rule_y },
        thickness: 0.75,
        color: ink,
      });
      target.drawText(col.label, { x: col.x, y: layout.label_y, size: SIG_LABEL_SIZE, font: bold, color: muted });
    }
    const nameCol = layout.columns[1];
    if (nameCol !== undefined) {
      for (const line of layout.printed_name_lines) {
        target.drawText(line.text, { x: nameCol.x, y: line.y, size: SIG_NAME_SIZE, font, color: ink });
      }
    }
    return {
      page: target,
      cursorY: layout.next_y,
      fields: layout.fields.map((f) => ({ ...f, page_number: pageIndex })),
    };
  }

  async prepareFromSource(
    sourcePdf: Uint8Array,
    placements: PreparedField[],
    opts?: PrepareFromSourceOptions,
  ): Promise<RenderedOutput> {
    const source_artifact_sha256 = sha256Hex(sourcePdf);
    try {
      // FORM-FLATTEN-1 FF-2 — a fillable source's live form is drawn into its pages FIRST, so a
      // viewer never paints an empty field over the signatures and values drawn below. A
      // source without a form is used exactly as given (byte-identical output as before).
      const { bytes: base } = await flattenPdfForm(sourcePdf);
      // NEVER ignoreEncryption — an encrypted source throws here (defence in
      // depth atop the safe-upload pipeline).
      const doc = await PDFDocument.load(base);
      this.pinMetadata(doc);
      const font = await doc.embedFont(StandardFonts.Helvetica);
      // PX-2 — the handwriting font is embedded only when a placement asks for it,
      // so documents without typed signatures are byte-identical to before.
      let script: PDFFont | null = null;
      const bold = placements.some((p) => p.stamp !== undefined) ? await doc.embedFont(StandardFonts.HelveticaBold) : font;
      if (placements.some((p) => p.font === 'SCRIPT')) {
        doc.registerFontkit(fontkit);
        script = await doc.embedFont(Buffer.from(SIGNATURE_SCRIPT_FONT_BASE64, 'base64'), { subset: true });
      }
      const pages = doc.getPages();
      const truncated: string[] = [];
      for (const p of placements) {
        const page = pages[p.page_number];
        if (page === undefined) throw new RenderFailedError(`placement page ${p.page_number} out of range`);
        const { width, height } = page.getSize();
        if (p.x < 0 || p.y < 0 || p.x > width || p.y > height) {
          throw new RenderFailedError(`placement ${p.field_key} out of page bounds`);
        }
        if (p.kind === 'MARK') {
          if (p.checked === undefined) throw new RenderFailedError(`mark placement ${p.field_key} missing checked`);
          if (p.shape === 'CIRCLE') drawRadio(page, p, p.checked);
          else drawMark(page, p, p.checked);
        } else if (p.kind === 'IMAGE') {
          // DOC-4 B1 — DRAWN/UPLOADED signature image. Embed is deterministic
          // (identical bytes → identical embedded object), preserving hash-stability.
          if (p.image_bytes === undefined || p.image_format === undefined) {
            throw new RenderFailedError(`image placement ${p.field_key} missing image_bytes/image_format`);
          }
          const img =
            p.image_format === 'PNG'
              ? await doc.embedPng(p.image_bytes)
              : await doc.embedJpg(p.image_bytes);
          if (p.stamp !== undefined) {
            const box = stampBox(p);
            drawStamp(page, box, p.stamp, font, bold);
            const inner = { x: box.x + 8, y: box.y + 6, w: box.w - 10, h: box.h - 10 };
            const k = Math.min(inner.w / img.width, inner.h / img.height);
            page.drawImage(img, { x: inner.x, y: inner.y + (inner.h - img.height * k) / 2, width: img.width * k, height: img.height * k });
          } else {
            page.drawImage(img, { x: p.x, y: p.y, width: p.width ?? img.width, height: p.height ?? img.height });
          }
        } else {
          if (p.value === undefined) {
            throw new RenderFailedError(`text placement ${p.field_key} missing value`);
          }
          if (p.font === 'SCRIPT' && script !== null) {
            const box = stampBox(p);
            if (p.stamp !== undefined) drawStamp(page, box, p.stamp, font, bold);
            const inner = p.stamp !== undefined ? { x: box.x + 8, y: box.y + 6, w: box.w - 10, h: box.h - 10 } : { x: box.x, y: box.y, w: box.w, h: box.h };
            const size = Math.max(6, Math.min(inner.h * 0.62, (inner.w / Math.max(1, script.widthOfTextAtSize(p.value, 1))) * 0.98));
            page.drawText(p.value, { x: inner.x, y: inner.y + (inner.h - size) / 2 + size * 0.22, size, font: script, color: rgb(0.08, 0.12, 0.32) });
          } else if (p.width !== undefined && p.height !== undefined) {
            // FIELD-PARITY-1 P0-2 — a value with a box is drawn inside it.
            const layout = stampTextInBox(page, font, { x: p.x, y: p.y, width: p.width, height: p.height }, p.value, p.font_size);
            if (layout.truncated) truncated.push(p.field_key);
          } else {
            stampTextUnbounded(page, font, { x: p.x, y: p.y }, p.value, p.size ?? TEXT_BOX_MAX_SIZE);
          }
        }
      }
      const bytes = await this.save(doc);
      const output_sha256 = sha256Hex(bytes);
      const provenance: RenderProvenance = {
        renderer: 'PDF_LIB',
        renderer_version: RENDERER_VERSION,
        template_version_id: opts?.template_version_id,
        // Uint8Array does not JSON-serialize; project image bytes to a sha256 so
        // the manifest hash stays stable + collision-resistant for IMAGE placements.
        render_manifest_sha256: manifestSha256(placements.map((p) => ({
          field_key: p.field_key,
          page_number: p.page_number,
          x: p.x,
          y: p.y,
          kind: p.kind ?? 'TEXT',
          value: p.value,
          size: p.size,
          width: p.width,
          height: p.height,
          image_format: p.image_format,
          image_sha256: p.image_bytes ? sha256Hex(p.image_bytes) : undefined,
          font: p.font,
          stamp: p.stamp,
          checked: p.checked,
          // FIELD-PARITY-1 P3 — undefined for every earlier placement (JSON drops it), so
          // existing manifests hash exactly as before.
          shape: p.shape,
          font_size: p.font_size,
        }))),
        source_artifact_sha256,
        output_sha256,
      };
      return {
        bytes,
        sha256: output_sha256,
        page_count: doc.getPageCount(),
        provenance,
        ...(truncated.length > 0 ? { truncated_field_keys: truncated } : {}),
      };
    } catch (e) {
      if (e instanceof RenderFailedError) throw e;
      throw new RenderFailedError(e instanceof Error ? e.message : String(e));
    }
  }
}

// PX-2 — the field box of a signature placement (PDF points, bottom-left origin).
function stampBox(p: PreparedField): { x: number; y: number; w: number; h: number } {
  return { x: p.x, y: p.y, w: p.width ?? 220, h: p.height ?? 48 };
}

// M-A6 §1 — a vector check box: a square border, plus a vector check stroke when
// checked. Pure vector drawing (no font, no glyph), so a checkbox value is never
// printed as text on the executed PDF. The square sits at the field box's
// lower-left corner, sized to the box's shorter side.
function drawMark(page: PDFPage, p: PreparedField, checked: boolean): void {
  const side = Math.max(6, Math.min(p.width ?? 12, p.height ?? 12));
  const ink = rgb(0, 0, 0);
  page.drawRectangle({ x: p.x, y: p.y, width: side, height: side, borderColor: ink, borderWidth: Math.max(0.6, side * 0.07) });
  if (!checked) return;
  // SVG path in a y-down frame anchored at the square's top-left corner.
  const path = `M ${side * 0.2} ${side * 0.52} L ${side * 0.42} ${side * 0.74} L ${side * 0.8} ${side * 0.24}`;
  page.drawSvgPath(path, { x: p.x, y: p.y + side, borderColor: ink, borderWidth: Math.max(1, side * 0.12) });
}

// FIELD-PARITY-1 P3 T-5 — a radio button: a circle at the box's lower-left corner, sized to
// the box's shorter side, with a filled dot when chosen. Vector only (no glyph).
function drawRadio(page: PDFPage, p: PreparedField, checked: boolean): void {
  const side = Math.max(6, Math.min(p.width ?? 12, p.height ?? 12));
  const r = side / 2;
  const ink = rgb(0, 0, 0);
  page.drawCircle({ x: p.x + r, y: p.y + r, size: r, borderColor: ink, borderWidth: Math.max(0.6, side * 0.07) });
  if (checked) page.drawCircle({ x: p.x + r, y: p.y + r, size: r * 0.5, color: ink });
}

// PX-2 — DocuSign-style signature frame: a rounded left bracket whose top and
// bottom arms carry the "Signed by:" label (bold) and the Signature ID — the
// signer's ledger entry hash, also printed in the execution certificate.
function drawStamp(page: PDFPage, box: { x: number; y: number; w: number; h: number }, stamp: { label: string; id: string }, font: PDFFont, bold: PDFFont): void {
  const blue = rgb(0.23, 0.29, 0.86);
  const r = Math.min(6, box.h / 4);
  const arm = Math.min(box.w * 0.42, 86);
  const topY = box.y + box.h - 2; // PDF y of the top arm
  const botY = box.y + 4; // PDF y of the bottom arm
  const h = topY - botY;
  // SVG path in a y-down frame anchored at the top-left (box.x, topY).
  const path = `M ${arm} 0 L ${r} 0 Q 0 0 0 ${r} L 0 ${h - r} Q 0 ${h} ${r} ${h} L ${arm} ${h}`;
  page.drawSvgPath(path, { x: box.x, y: topY, borderColor: blue, borderWidth: 1.1 });
  page.drawText(stamp.label, { x: box.x + r + 1.5, y: topY + 1.8, size: 5.8, font: bold, color: rgb(0.12, 0.12, 0.16) });
  if (stamp.id.length > 0) page.drawText(stamp.id, { x: box.x + r + 1.5, y: botY - 6.3, size: 5.2, font, color: rgb(0.3, 0.3, 0.36) });
}
