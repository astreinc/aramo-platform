// FIXED-PREVIEW-1 (v1.0 FP-3 + Amendment A1-3, LOCKED) — the one wording every UI shows under
// an Aramo fixed form's preview pages (web and app): read-only, fields come next.
export const FIXED_FORM_PREVIEW_NOTE = "This is an Aramo form. Its wording can't be changed. Signature fields are placed in the next step.";

/** Whether a preview answer is an Aramo fixed form (the server's template_kind). */
export function isFixedFormPreview(preview: { readonly template_kind?: unknown } | null | undefined): boolean {
  return preview?.template_kind === 'FIXED_FORM';
}

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 1, ruling L-1 — the ONE template grouping rule (the
// server emits it as `ownership`; web and app show the same two sections).
export type TemplateSection = 'mine' | 'shared';

/** The section labels, the same words on web and in the app. */
export const TEMPLATE_SECTION_LABELS: Readonly<Record<TemplateSection, string>> = {
  mine: 'My templates',
  shared: 'Aramo templates',
};

/**
 * Which section a usable template belongs to. The account's own templates (owner_scope TENANT)
 * are always "My templates". For a PERSONAL account an Aramo fixed form (template_kind
 * FIXED_FORM, used as it is) is "My templates" too; every other Aramo template is "Aramo
 * templates". A Business account keeps owner_scope alone (L-1).
 */
export function templateSection(
  t: { readonly owner_scope?: unknown; readonly template_kind?: unknown },
  accountKind: string | null | undefined,
): TemplateSection {
  if (t.owner_scope === 'TENANT') return 'mine';
  if (accountKind === 'PERSONAL' && t.template_kind === 'FIXED_FORM') return 'mine';
  return 'shared';
}
