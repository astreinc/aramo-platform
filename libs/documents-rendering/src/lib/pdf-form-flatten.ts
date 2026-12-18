import { PdfFormImportError, importPdfForm } from './pdf-form-import.js';

// FORM-FLATTEN-1 (Aramo-Sign-Form-Flatten-1-Directive-v1_0-LOCKED) FF-1 — the ONE helper that
// turns a fillable PDF's live form into plain page content: each visible widget's appearance
// is drawn into its page, every widget is removed and /AcroForm (with the form's actions) is
// stripped (importPdfForm, the same flatten the opt-in field import uses). A viewer then can
// never paint a form field's empty appearance over what Sign draws (envelope 11bb8166).
//
//   - A PDF without a form, one pdf-lib cannot load, or an XFA-only form: the SAME bytes back
//     (`changed: false`), so such documents stay byte-identical.
//   - `keepSigned` (uploads, FF-3): a form that already carries a digital signature is left
//     as it is — flattening would break that signature. The executed render (FF-2) always
//     flattens: it rewrites the file anyway.
export interface FlattenedPdfForm {
  readonly bytes: Uint8Array;
  readonly changed: boolean;
  /** Widgets drawn into the page (0 when unchanged). */
  readonly widgets: number;
}

export async function flattenPdfForm(bytes: Uint8Array, opts: { keepSigned?: boolean } = {}): Promise<FlattenedPdfForm> {
  let form;
  try {
    form = await importPdfForm(bytes);
  } catch (e) {
    if (e instanceof PdfFormImportError) return { bytes, changed: false, widgets: 0 };
    throw e;
  }
  if (!form.changed) return { bytes, changed: false, widgets: 0 };
  if (opts.keepSigned === true && form.widgets.some((w) => w.signed)) return { bytes, changed: false, widgets: 0 };
  return { bytes: form.bytes, changed: true, widgets: form.widgets.length };
}

/**
 * FORM-FLATTEN-1 FF-4 — READ-ONLY: how many live form widgets a PDF carries (0 for a PDF
 * without a form, one pdf-lib cannot load, or an XFA-only form) and whether any is a signed
 * signature field. Nothing is written; the flattened copy is discarded.
 */
export async function formWidgetCount(bytes: Uint8Array): Promise<{ widgets: number; signed: boolean }> {
  try {
    const form = await importPdfForm(bytes);
    return { widgets: form.changed ? form.widgets.length : 0, signed: form.widgets.some((w) => w.signed) };
  } catch (e) {
    if (e instanceof PdfFormImportError) return { widgets: 0, signed: false };
    throw e;
  }
}

/** PDF-ATTACH-1 A1 ATT-2a — the result of removing a fillable form's own scripts at upload. */
export interface StrippedFormActiveContent {
  /** The PDF without its live form and the form's scripts (the input bytes when `changed` is false). */
  readonly bytes: Uint8Array;
  readonly changed: boolean;
  /** What was removed, by PDF key (importPdfForm's `stripped`); [] when unchanged. */
  readonly stripped: string[];
}

/**
 * PDF-ATTACH-1 A1 ATT-2a — a fillable form's own scripts are removed at upload, not only on the
 * opt-in import. Runs only when the PDF has an AcroForm with at least one widget and no signed
 * signature field (a real signature is never rewritten, as FF-3 `keepSigned`). The strip is
 * importPdfForm's — the one place the form's active content is removed (FIELD-PARITY-1 P2-5
 * step 2) — which also draws the form into its pages: the upload flattens the form right after
 * the gate anyway (FORM-FLATTEN-1 FF-3), so the stored PDF is the same. Anything else (a PDF
 * without a form, an XFA-only form, a file pdf-lib cannot load): the SAME bytes back, so the
 * gate decides exactly as before (ATT-3).
 */
export async function stripFormActiveContent(bytes: Uint8Array): Promise<StrippedFormActiveContent> {
  const unchanged: StrippedFormActiveContent = { bytes, changed: false, stripped: [] };
  let form;
  try {
    form = await importPdfForm(bytes);
  } catch (e) {
    if (e instanceof PdfFormImportError) return unchanged;
    throw e;
  }
  if (!form.changed || form.widgets.length === 0 || form.widgets.some((w) => w.signed)) return unchanged;
  return { bytes: form.bytes, changed: true, stripped: form.stripped };
}
