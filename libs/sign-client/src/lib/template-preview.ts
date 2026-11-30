// FIXED-PREVIEW-1 (v1.0 FP-3 + Amendment A1-3, LOCKED) — the one wording every UI shows under
// an Aramo fixed form's preview pages (web and app): read-only, fields come next.
export const FIXED_FORM_PREVIEW_NOTE = "This is an Aramo form. Its wording can't be changed. Signature fields are placed in the next step.";

/** Whether a preview answer is an Aramo fixed form (the server's template_kind). */
export function isFixedFormPreview(preview: { readonly template_kind?: unknown } | null | undefined): boolean {
  return preview?.template_kind === 'FIXED_FORM';
}
