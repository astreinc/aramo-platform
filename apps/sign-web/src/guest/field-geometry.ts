import { FIELD_CATALOG, isFieldTypeKey } from '@aramo/sign-client';

import type { SignField } from './sign-api';

// PX-2 — pure field geometry (no renderer). Fields arrive PDF-native: page_number
// 0-based, points, origin bottom-left, (x, y) the box's lower-left corner.

export const DEFAULT_SIZE: Record<string, [number, number]> = {
  SIGNATURE: [220, 48],
  INITIALS: [60, 30],
  SIGN_DATE: [150, 22],
  SIGNER_NAME: [220, 22],
  TEXT: [220, 22],
  CHECKBOX: [16, 16],
  ACKNOWLEDGEMENT: [400, 26],
  // M-A12 W1-C.4 — profile text fields.
  FIRST_NAME: [150, 22],
  LAST_NAME: [150, 22],
  EMAIL: [220, 22],
  COMPANY: [220, 22],
  TITLE: [180, 22],
};

export interface PageSize {
  width: number;
  height: number;
}

/** The field's box size in PDF points (its own size, else the type's default box). */
export function fieldSizePoints(f: Pick<SignField, 'field_type' | 'width' | 'height'>): { width: number; height: number } {
  // FIELD-PARITY-1 P3 — a type without its own entry takes the catalog's default box.
  const [dw, dh] = DEFAULT_SIZE[f.field_type] ?? (isFieldTypeKey(f.field_type) ? [FIELD_CATALOG[f.field_type].width, FIELD_CATALOG[f.field_type].height] : [160, 24]);
  return { width: f.width ?? dw, height: f.height ?? dh };
}

// PDF bottom-left box → CSS percentages of the page (top-left origin).
export function fieldBox(f: Pick<SignField, 'field_type' | 'x' | 'y' | 'width' | 'height'>, page: PageSize): { left: string; top: string; width: string; height: string } {
  const { width: w, height: h } = fieldSizePoints(f);
  const top = page.height - f.y - h;
  const pct = (v: number, of: number) => `${Math.max(0, Math.min(100, (v / of) * 100))}%`;
  return { left: pct(f.x, page.width), top: pct(top, page.height), width: pct(w, page.width), height: pct(h, page.height) };
}

