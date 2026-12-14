import type { TemplateFieldSettings } from '@aramo/sign-fields';

// TEMPLATE-FIELDS-1 (Aramo-Template-Fields-1-Directive-v1_0-LOCKED) — one row of a field an editable
// template places INSIDE its text (rtr-html-v3 marker): type, role and settings, never geometry.
//
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-3 (D-9) — moved
// unchanged from libs/documents (inline-fields.ts, which re-exports them) so the shared fill-in code
// and Aramo Sign read these shapes without importing the `documents` Prisma library.

/** One inline field row as a draft save writes it (no geometry). */
export interface InlineFieldRowInput {
  readonly field_key: string;
  readonly field_type: string;
  readonly signer_role: string | null;
  readonly required: boolean;
  readonly ordinal: number;
  readonly settings: TemplateFieldSettings;
}

/** A stored TemplateFieldDefinition row, as far as the inline rules read it. */
export interface StoredFieldRow {
  readonly field_key: string;
  readonly field_type: string;
  readonly signer_role: string | null;
  readonly required: boolean;
  readonly ordinal: number;
  readonly page_number?: number | null;
  readonly x?: number | null;
  readonly y?: number | null;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly label?: string | null;
  readonly group_key?: string | null;
  readonly group_rule?: string | null;
  readonly min_selected?: number | null;
  readonly name_mode?: string | null;
  readonly tooltip?: string | null;
  readonly placeholder?: string | null;
  readonly read_only?: boolean;
  readonly sender_filled?: boolean;
  readonly validation?: string | null;
  readonly font_size?: number | null;
  readonly data_name?: string | null;
  readonly options?: unknown;
  readonly condition?: unknown;
}

/** A stored row as an inline row input (its settings as stored). */
export function inlineRowOf(r: StoredFieldRow): InlineFieldRowInput {
  return {
    field_key: r.field_key,
    field_type: r.field_type,
    signer_role: r.signer_role,
    required: r.required,
    ordinal: r.ordinal,
    settings: {
      label: r.label ?? null,
      group_key: r.group_key ?? null,
      group_rule: (r.group_rule ?? null) as TemplateFieldSettings['group_rule'],
      min_selected: r.min_selected ?? null,
      name_mode: (r.name_mode ?? null) as TemplateFieldSettings['name_mode'],
      tooltip: r.tooltip ?? null,
      placeholder: r.placeholder ?? null,
      read_only: r.read_only === true,
      sender_filled: r.sender_filled === true,
      validation: (r.validation ?? null) as TemplateFieldSettings['validation'],
      font_size: r.font_size ?? null,
      data_name: r.data_name ?? null,
      options: (r.options ?? null) as TemplateFieldSettings['options'],
      condition: (r.condition ?? null) as TemplateFieldSettings['condition'],
    },
  };
}
