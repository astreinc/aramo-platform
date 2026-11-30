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
