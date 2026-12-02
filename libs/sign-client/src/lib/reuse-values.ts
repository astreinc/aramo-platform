// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — a signed-in signer is offered the values they entered
// on their most recent completed envelope made from the same template. ONE copy for the server
// (which picks the source envelope and computes the offer) and the two signing screens (which
// only render it: the banner, Use / Start blank and the "from your last copy" mark).
//
//   reusableValues   L-1 — a source field and a target field match by field_key AND field_type
//                    (a field without a key, or whose key or type changed, is never offered).
//                    Only the types in REUSABLE_FIELD_TYPES; never a signature, initials, the
//                    signing date, the signer-name field, an acknowledgement, a payment, a
//                    sender-filled or read-only field (on either side), a server-filled field,
//                    or a target field that already holds a value. Each value passes the target
//                    field's current value rules (@aramo/sign-fields fieldValueRefusal and the
//                    profile-text rule) — a DROPDOWN value must still be one of its choices —
//                    and the target field must be shown once the offered values are in place
//                    (the one visibility rule). Triggers come first (condition depth), so each
//                    fill finds its trigger already answered.
//   Callers pass ONE signer's fields on each side (the source signer's and the caller's own);
//   another recipient's fields are never passed, so never offered.
//
// Pure TypeScript ESM (type:client-shared).
import { fieldConditionOf, fieldValueRefusal, shownFields, type FieldOptions } from '@aramo/sign-fields';

import { isServerFilledName, isSignerLocked, profileTextValueRefusal } from './field-rules.js';

/** P-1 / §3 — the field types whose earlier values may be offered again (catalog type keys). */
export const REUSABLE_FIELD_TYPES = [
  'TEXT',
  'MULTILINE_TEXT',
  'NUMBER',
  'DATE',
  'DROPDOWN',
  'RADIO',
  'CHECKBOX',
  'EMAIL',
  'COMPANY',
  'TITLE',
  'FIRST_NAME',
  'LAST_NAME',
] as const;

export type ReusableFieldType = (typeof REUSABLE_FIELD_TYPES)[number];

const REUSABLE: ReadonlySet<string> = new Set(REUSABLE_FIELD_TYPES);
const BOOLEAN_TYPES: ReadonlySet<string> = new Set(['CHECKBOX', 'RADIO']);

/** A field of the source envelope (the source signer's own), with its stored value. */
export interface ReuseSourceField {
  readonly field_key?: string | null;
  readonly field_type: string;
  /** The stored value; null when the field was never filled. */
  readonly value: string | null;
  readonly sender_filled?: boolean | null;
  readonly read_only?: boolean | null;
}

/** A field of the current envelope (the caller's own). */
export interface ReuseTargetField {
  readonly field_id: string;
  readonly field_key?: string | null;
  readonly field_type: string;
  readonly name_mode?: string | null;
  readonly server_filled?: boolean | null;
  readonly sender_filled?: boolean | null;
  readonly read_only?: boolean | null;
  readonly validation?: string | null;
  readonly options?: FieldOptions | Readonly<Record<string, unknown>> | null;
  readonly condition?: unknown;
  /** The value it holds now (null / undefined: empty). */
  readonly value?: string | null;
}

/** One offered value: the target field it fills, its key and the value. */
export interface ReusableValue {
  readonly field_id: string;
  readonly field_key: string;
  readonly value: string;
}

const keyOf = (f: { readonly field_key?: string | null }): string | null => (typeof f.field_key === 'string' && f.field_key.length > 0 ? f.field_key : null);

const hasValue = (v: string | null | undefined): v is string => typeof v === 'string' && v.length > 0;

/** The source value worth offering, or null (empty, an unchecked box / radio option). */
function sourceValue(f: ReuseSourceField): string | null {
  if (!hasValue(f.value)) return null;
  if (BOOLEAN_TYPES.has(f.field_type)) return f.value === 'true' ? 'true' : null;
  return f.value.trim().length > 0 ? f.value : null;
}

/** Whether a target field may take an earlier value at all (type and guards; not its value). */
export function isReuseTarget(f: ReuseTargetField): boolean {
  return REUSABLE.has(f.field_type) && keyOf(f) !== null && f.server_filled !== true && !isServerFilledName(f) && !isSignerLocked(f);
}

/** Whether a value passes the target field's current rules (format, presets, choices). */
export function reuseValueAccepted(f: ReuseTargetField, value: string): boolean {
  if (profileTextValueRefusal(f.field_type, value) !== null) return false;
  return fieldValueRefusal({ field_type: f.field_type, validation: f.validation ?? null, options: f.options ?? null }, value) === null;
}

/** L-1 — the values to offer, triggers first. Empty: nothing to offer (no banner). */
export function reusableValues(source: readonly ReuseSourceField[], target: readonly ReuseTargetField[]): ReusableValue[] {
  // A key present more than once on the source side is ambiguous: never offered.
  const byKey = new Map<string, ReuseSourceField | null>();
  for (const f of source) {
    const k = keyOf(f);
    if (k === null) continue;
    byKey.set(k, byKey.has(k) ? null : f);
  }
  const offered = new Map<ReuseTargetField, string>();
  for (const t of target) {
    const k = keyOf(t);
    if (k === null || hasValue(t.value) || !isReuseTarget(t)) continue;
    const s = byKey.get(k);
    if (s === undefined || s === null || s.field_type !== t.field_type || isSignerLocked(s)) continue;
    const v = sourceValue(s);
    if (v === null || !reuseValueAccepted(t, v)) continue;
    offered.set(t, v);
  }
  if (offered.size === 0) return [];
  // The one visibility rule over the caller's fields with the offered values in place: a field
  // still hidden would be refused by the fill (field_hidden), so it is left out.
  const shown = shownFields(target, (f) => offered.get(f) ?? f.value ?? null);
  const targetByKey = new Map<string, ReuseTargetField>();
  for (const t of target) {
    const k = keyOf(t);
    if (k !== null && !targetByKey.has(k)) targetByKey.set(k, t);
  }
  const depth = (f: ReuseTargetField): number => {
    let d = 0;
    const seen = new Set<ReuseTargetField>([f]);
    for (let c = fieldConditionOf(f); c !== null; ) {
      const t = targetByKey.get(c.trigger_key);
      if (t === undefined || seen.has(t)) break;
      seen.add(t);
      d += 1;
      c = fieldConditionOf(t);
    }
    return d;
  };
  return target
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => offered.has(t) && shown.has(t))
    .map(({ t, i }) => ({ t, i, d: depth(t) }))
    .sort((a, b) => a.d - b.d || a.i - b.i)
    .map(({ t }) => ({ field_id: t.field_id, field_key: keyOf(t) as string, value: offered.get(t) as string }));
}

/** The signer document's `reuse_offer` (null: nothing qualifies). */
export interface ReuseOffer {
  readonly source_envelope_id: string;
  /** ISO 8601. */
  readonly source_completed_at: string;
  /** The form's name as the signer sees it (the current envelope's first document title), or null. */
  readonly template_name: string | null;
  readonly values: readonly ReusableValue[];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** "12 Nov 2026" (UTC calendar date of an ISO instant); the ISO text itself when unparsable. */
export function reuseOfferDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** The one wording for both signing screens. */
export const REUSE_OFFER_COPY = {
  banner: (templateName: string | null, completedAt: string): string => `Fill in from your last ${templateName !== null && templateName.trim().length > 0 ? templateName.trim() : 'copy of this form'} (${reuseOfferDate(completedAt)})?`,
  use: 'Use',
  start_blank: 'Start blank',
  /** The mark on a value filled from the last copy, until the signer changes it. */
  marked: 'From your last copy',
  filled: (n: number): string => `Filled ${n} ${n === 1 ? 'field' : 'fields'} from your last copy. Check them before you finish.`,
  unavailable: 'Your last copy can’t be used any more. Fill in the fields yourself.',
} as const;

/** The offered values still worth filling now: the target field is empty on the screen. */
export function pendingReuseValues(offer: ReuseOffer | null | undefined, isEmpty: (field_id: string) => boolean): ReusableValue[] {
  if (offer === null || offer === undefined) return [];
  return offer.values.filter((v) => isEmpty(v.field_id));
}

/** The banner shows while the offer has a value for an empty field and the signer has not chosen. */
export function reuseBannerShown(offer: ReuseOffer | null | undefined, dismissed: boolean, isEmpty: (field_id: string) => boolean): boolean {
  return !dismissed && pendingReuseValues(offer, isEmpty).length > 0;
}

/** A field filled from the last copy keeps its mark while it still holds that value. */
export function isFromLastCopy(reused: Readonly<Record<string, string>>, field_id: string, current: string | null | undefined): boolean {
  const v = reused[field_id];
  return v !== undefined && current === v;
}

/** The signer route that records the choice and returns the values to fill. */
export const REUSE_VALUES_ROUTE = '/v1/sign/signing/reuse-values';
