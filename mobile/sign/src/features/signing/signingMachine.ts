// The signing page state machine (handoff §4.4; directive §6, §9). Pure and synchronous.
//
//   - Values are saved to the server as the signer goes (web / app consistency, PO 2026-11-25):
//     each changed answer is sent with the fill call (fillsToSubmit; markSaved records it), so
//     leaving and reopening the link shows what was saved, on any device. Offline, answers stay
//     on the device and are sent with the next save or at Finish, which sends anything still
//     pending, then completes. A failed send keeps every value. FIELD-PARITY-2 B-6 follow-up: a value the server holds that
//     the signer emptied (a dropdown back to empty, a text emptied) is sent as a clear (value
//     null) when the shared rule allows it (@aramo/sign-client signerClearRefusal), in the same
//     trigger-first order as the fills, so the server and the app agree on what is shown.
//   - Every engine field type is completed as received (FIELD-PARITY-1 P1-2: the catalog's
//     `engine_passthrough` projection — SIGNATURE, INITIALS, SIGN_DATE, SIGNER_NAME, TEXT,
//     CHECKBOX, ACKNOWLEDGEMENT and the M-A12 profile types). PAYMENT is paid, not filled.
//   - Only the signer's own fields are returned by /v1/sign/signing/document, so only they
//     render or can be tapped (other signers' values are never shown, C-2).
//   - M-A6 §2: a check box toggles 'true' / 'false' (unchecking is sent as 'false'); a
//     SELECT_ONE group keeps at most one box checked; Finish mirrors the server's
//     completion rules (required box checked; a required group has min_selected boxes,
//     exactly one for SELECT_ONE). A SIGNER_PROFILE name is filled by the server: it is
//     shown read-only and never sent. Any other name is typed by the signer — it is
//     never prefilled from the signed-in account.
//   - M-A12 W1-C.4, as amended by field-test batch 1 SIG-11 + A1: FIRST_NAME, LAST_NAME, EMAIL,
//     COMPANY and TITLE are text fields the signer fills. On a signed-in (SELF / INBOX) session
//     the server returns `profile_prefill` (the one rule, @aramo/sign-client profilePrefill):
//     EMAIL — the recipient email the sender typed — is pre-filled when the document opens
//     (initialState); the profile values are OFFERS (state.prefill), never placed in a field
//     until the signer takes them ("Fill from my profile": takeProfileOffers; one field's hint:
//     takeProfileOffer). A taken offer is an ordinary answer (saved as you go); an offer not
//     taken is never in `values`, so neither save-as-you-go nor Finish ever sends it (A1-4).
//   - FIELD-PARITY-1 P3 §6: DATE, DROPDOWN, NUMBER and MULTILINE_TEXT open the field editor
//     (never cleared by a tap); a RADIO option is chosen (its group's other options cleared,
//     a chosen option of a required set stays chosen; FIELD-PARITY-2 A-2: one of an optional
//     set is cleared by tapping it again); a field's label setting names it; a read-only /
//     sender-filled field shows the sender's value, is never tapped, sent or required; a
//     value is checked with the server's own rule (@aramo/sign-client signerValueProblem)
//     before it is kept.
//   - FIELD-PARITY-2 B-6: a field with a condition ("show only when") is shown only while the
//     signer's answers meet it — the ONE visibility rule (@aramo/sign-client shownFields, the
//     server's own; no copy here). A hidden field is not drawn, not tappable, not required,
//     not counted and never sent; an answer that hides fields clears their local values (the
//     server clears its own at once, ruling C-3), and Finish sends triggers before the fields
//     they show.

import {
  CHECK_FIELD_TYPES,
  FIELD_CATALOG,
  PROFILE_TEXT_FIELD_TYPES,
  checkboxGroupOf,
  profileOfferFor,
  profileOffers,
  senderHeldPrefills,
  fieldConditionOf,
  fieldTypesFor,
  fieldValueDisplay,
  hiddenFilledFields,
  isFieldTypeKey,
  isSignerEditorKind,
  isSignerLocked,
  normalizeSignerInput,
  radioChoiceClearable,
  shownFields,
  signerClearRefusal,
  signDatePreview,
  signerFieldCaption,
  signerFieldUnits,
  signerInputKind,
  signerUnitMessage,
  signerValueProblem,
  type FieldOptions,
  type FieldTypeOn,
  type PrefillMatch,
  type ProfilePrefill,
  type SignerFieldLike,
  type SignerFieldUnit,
  withOptionalMark,
} from '@aramo/sign-client';

import { SIGN_DATE_PREVIEW_NOTE } from './signDate';

export const FIELD_TYPES: readonly FieldTypeOn<'engine_passthrough'>[] = fieldTypesFor('engine_passthrough');

/** M-A12 W1-C.4 — the profile auto-fill types (text-valued; the catalog's prefill types). */
export const PROFILE_TEXT_TYPES: ReadonlySet<string> = new Set(PROFILE_TEXT_FIELD_TYPES);
export type FieldType = FieldTypeOn<'engine_passthrough'>;

/** One field of POST /v1/sign/signing/document. */
export interface SigningField {
  readonly field_id: string;
  readonly document_id: string;
  readonly field_type: string;
  readonly page_number: number;
  readonly x: number;
  readonly y: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly required: boolean;
  readonly filled?: boolean;
  readonly value?: string | null;
  /** M-A6 §2.4 — field configuration (absent from older servers). */
  readonly label?: string | null;
  readonly group_key?: string | null;
  readonly group_rule?: string | null;
  readonly min_selected?: number | null;
  readonly name_mode?: string | null;
  /** M-A6 §2.2 — the server fills this field (a SIGNER_PROFILE name). */
  readonly server_filled?: boolean;
  /** FIELD-PARITY-1 P3 §6.2 — the settings the signing page applies (absent from older servers). */
  readonly tooltip?: string | null;
  readonly placeholder?: string | null;
  readonly read_only?: boolean;
  readonly sender_filled?: boolean;
  readonly validation?: string | null;
  readonly options?: FieldOptions | null;
  /** FIELD-PARITY-1 P3 — the field's own font size (points); TEMPLATES-PARITY-1 7a sizes the value by it. */
  readonly font_size?: number | null;
  /** FIELD-PARITY-2 B-1 — the field's key (a condition names its trigger by it). */
  readonly field_key?: string | null;
  /** FIELD-PARITY-2 B-2 / B-5 — "show only when" (null = always shown; absent: an older server). */
  readonly condition?: {
    readonly trigger_key: string;
    readonly when: string;
    readonly values?: readonly string[];
  } | null;
}

export interface SigningDocument {
  readonly document_id: string;
  readonly title: string;
  readonly ordinal: number;
}

export type SignatureMethod = 'TYPED' | 'DRAWN';

export interface FieldValue {
  /** What the fill call sends: PNG data URL, ISO date, text, or 'true' / 'false'. */
  readonly value: string;
  readonly method?: SignatureMethod;
  /** M-A13 #1 — what the page shows when it differs from the value (a TYPED mark's script image). */
  readonly display?: string;
  /** Already stored server-side from an earlier visit (no need to resubmit unchanged). */
  readonly fromServer?: boolean;
}

export interface AdoptedMark {
  /** The PNG shown on the page and saved as the default (the script rendering for TYPED). */
  readonly dataUrl: string;
  readonly method: SignatureMethod;
  /** M-A13 #1 (R-1a) — what the fill call sends: the typed text for TYPED, the PNG for DRAWN. */
  readonly value: string;
}

/** The field value an adopted mark fills: send `value`, show the PNG. */
export function markValue(mark: AdoptedMark): FieldValue {
  return mark.value === mark.dataUrl
    ? { value: mark.value, method: mark.method }
    : { value: mark.value, method: mark.method, display: mark.dataUrl };
}

export interface SigningState {
  /**
   * C0-2 — the envelope's stamped SIGN_DATE format (signer view date_format; null = the
   * server default). Only the on-screen preview uses it: the server stamps the stored value.
   */
  readonly dateFormat?: string | null;
  readonly fields: readonly SigningField[];
  readonly values: Readonly<Record<string, FieldValue>>;
  readonly currentId: string | null;
  readonly adopted: { readonly SIGNATURE?: AdoptedMark; readonly INITIALS?: AdoptedMark };
  /**
   * FIELD-PARITY-2 B-6 follow-up — the fields whose value the server holds (stored on an earlier
   * visit, or sent by this Finish). Emptying one sends a clear. Absent: none.
   */
  readonly held?: Readonly<Record<string, true>>;
  /**
   * SIG-11 (+A1) — the server's `profile_prefill` for a signed-in session (null: an emailed
   * link, a hosted session or a guest). Its profile values are offers only: never sent untaken.
   */
  readonly prefill?: ProfilePrefill | null;
}

/** What a tap asks the UI to do next. */
export type TapEffect =
  | { readonly kind: 'none' }
  | { readonly kind: 'adopt'; readonly fieldId: string; readonly target: 'SIGNATURE' | 'INITIALS' }
  | { readonly kind: 'text'; readonly fieldId: string; readonly initial: string };

export const FIELD_LABEL: Record<FieldType, string> = {
  SIGNATURE: 'Signature',
  INITIALS: 'Initials',
  SIGN_DATE: 'Date signed',
  SIGNER_NAME: 'Name',
  TEXT: 'Text',
  CHECKBOX: 'Checkbox',
  ACKNOWLEDGEMENT: 'Acknowledgement',
  FIRST_NAME: 'First name',
  LAST_NAME: 'Last name',
  EMAIL: 'Email',
  COMPANY: 'Company',
  TITLE: 'Title',
  // FIELD-PARITY-1 P3 — the new catalog types (labels only; the signer UI for them is a later slice).
  DATE: 'Date',
  DROPDOWN: 'Dropdown',
  RADIO: 'Radio button',
  NUMBER: 'Number',
  MULTILINE_TEXT: 'Multi-line text',
};

export const ACK_TEXT = '✓ I acknowledge and agree';

export function fieldLabel(type: string): string {
  return (FIELD_LABEL as Record<string, string>)[type] ?? 'Field';
}

/** Reading order: document ordinal, page, top to bottom (PDF y is bottom-up), left to right. */
export function orderFields(
  fields: readonly SigningField[],
  documents: readonly SigningDocument[] = [],
): SigningField[] {
  const ord = new Map(documents.map((d) => [d.document_id, d.ordinal]));
  return [...fields].sort(
    (a, b) =>
      (ord.get(a.document_id) ?? 0) - (ord.get(b.document_id) ?? 0) ||
      a.page_number - b.page_number ||
      b.y + (b.height ?? 0) - (a.y + (a.height ?? 0)) ||
      a.x - b.x,
  );
}

export function initialState(
  fields: readonly SigningField[],
  documents: readonly SigningDocument[] = [],
  dateFormat: string | null = null,
  prefill: ProfilePrefill | null = null,
): SigningState {
  const ordered = orderFields(fields, documents);
  const values: Record<string, FieldValue> = {};
  const held: Record<string, true> = {};
  for (const f of ordered) {
    if (f.filled === true) held[f.field_id] = true;
    // FIELD-PARITY-1 P3 S-4 / S-5 — the sender's value is shown as it is (stored: never sent).
    if ((f.filled || isLocked(f)) && typeof f.value === 'string' && f.value.length > 0)
      values[f.field_id] = { value: f.value, fromServer: true };
  }
  const s: SigningState = { dateFormat, fields: ordered, values, currentId: null, adopted: {}, held, prefill };
  // SIG-11 A1-2 — the sender-held value (the recipient email) is pre-filled on open, on the
  // shown, empty, signer-editable EMAIL fields (an editable answer, saved as you go).
  const open = senderHeldPrefills(shownSigningFields(s), prefill, (f) => values[f.field_id] !== undefined);
  for (const m of open) values[m.field.field_id] = { value: m.value };
  return s;
}

const CHECK_TYPES: ReadonlySet<string> = CHECK_FIELD_TYPES;

/** M-A6 §2.2 — a name the server fills (shown read-only, never sent). */
export function isServerFilled(f: SigningField): boolean {
  return (
    f.server_filled === true || (f.field_type === 'SIGNER_NAME' && f.name_mode === 'SIGNER_PROFILE')
  );
}

/** FIELD-PARITY-1 P3 S-4 / S-5 — the sender's value: shown, never tapped, sent or required. */
export function isLocked(f: SigningField): boolean {
  return isSignerLocked(f);
}

/** FIELD-PARITY-1 P3 T-5 — one option of a radio group. */
export function isRadio(f: Pick<SigningField, 'field_type'>): boolean {
  return f.field_type === 'RADIO';
}

/** FIELD-PARITY-1 P3 — a field filled in the field editor (text, date, choice, number, multi-line). */
export function isEditorField(f: Pick<SigningField, 'field_type'>): boolean {
  return isSignerEditorKind(signerInputKind(f.field_type));
}

/** The box a field without its own size takes (the catalog's default for its type). */
export function defaultBox(type: string): readonly [number, number] {
  return isFieldTypeKey(type) ? [FIELD_CATALOG[type].width, FIELD_CATALOG[type].height] : [160, 24];
}

/** A check box that belongs to a group. */
function groupOf(f: SigningField): string | null {
  return checkboxGroupOf(f);
}

/** True when a check box holds 'true'. */
export function isChecked(s: SigningState, id: string): boolean {
  return s.values[id]?.value === 'true';
}

/** The field shows a value (an unchecked box shows as empty). */
export function isFilled(s: SigningState, id: string): boolean {
  const v = s.values[id];
  if (v === undefined) return false;
  const f = s.fields.find((x) => x.field_id === id);
  return f !== undefined && CHECK_TYPES.has(f.field_type) ? v.value === 'true' : true;
}

/**
 * The units Finish needs. Client Rule Consolidation C3 (audit row 38) — the rule is
 * @aramo/sign-client's signerFieldUnits, the same function the server's completion check uses
 * (a group counts once; a server-filled name is never a unit; a PAYMENT is always one).
 */
function requiredUnits(s: SigningState): readonly SignerFieldUnit<SigningField>[] {
  return signerFieldUnits(s.fields as readonly (SigningField & SignerFieldLike)[], {
    filled: (f) => isFilled(s, f.field_id),
    checked: (f) => isChecked(s, f.field_id),
    value: answerOf(s),
  });
}

/** FIELD-PARITY-2 B-6 — a field's current answer as the visibility rule reads it. */
function answerOf(s: SigningState): (f: SigningField) => string | null {
  return (f) => s.values[f.field_id]?.value ?? null;
}

/**
 * FIELD-PARITY-2 B-6 — the fields the signer's answers show, in reading order: the only ones
 * drawn, tapped, focused or sent (the one visibility rule, @aramo/sign-client shownFields).
 */
export function shownSigningFields(s: SigningState): SigningField[] {
  const shown = shownFields(s.fields, answerOf(s));
  return s.fields.filter((f) => shown.has(f));
}

/** FIELD-PARITY-2 B-6 — whether one field is shown for the signer's answers. */
export function isShown(s: SigningState, id: string): boolean {
  return shownSigningFields(s).some((f) => f.field_id === id);
}

/**
 * FIELD-PARITY-2 B-6 / ruling C-3 — after an answer changes, the values of every field it hides
 * are cleared (the server clears its own in the same step; it stays the authority).
 */
function withoutHiddenValues(s: SigningState): SigningState {
  const hidden = hiddenFilledFields(s.fields, answerOf(s), (f) => s.values[f.field_id] !== undefined);
  if (hidden.length === 0) return s;
  const values = { ...s.values };
  for (const f of hidden) delete values[f.field_id];
  return { ...s, values, currentId: hidden.some((f) => f.field_id === s.currentId) ? null : s.currentId };
}

/** One representative field per required unit (a group counts once). */
export function requiredFields(s: SigningState): SigningField[] {
  return requiredUnits(s).flatMap((u) => (u.fields[0] ? [u.fields[0]] : []));
}

export function requiredDone(s: SigningState): number {
  return requiredUnits(s).filter((u) => u.done).length;
}

export function requiredRemaining(s: SigningState): number {
  const units = requiredUnits(s);
  return units.length - units.filter((u) => u.done).length;
}

export function canFinish(s: SigningState): boolean {
  return requiredRemaining(s) === 0;
}

/** The next empty required field after `afterId` (wrapping), else the first empty one. */
export function nextEmptyRequired(
  s: SigningState,
  afterId: string | null = null,
): SigningField | null {
  const open = new Set(
    requiredUnits(s)
      .filter((u) => !u.done)
      .flatMap((u) => u.fields.map((f) => f.field_id)),
  );
  const empty = (f: SigningField) => open.has(f.field_id) && !isChecked(s, f.field_id);
  const start = afterId ? s.fields.findIndex((f) => f.field_id === afterId) : -1;
  for (let i = 1; i <= s.fields.length; i += 1) {
    const f = s.fields[(start + i + s.fields.length) % s.fields.length];
    if (f && empty(f)) return f;
  }
  return null;
}

/**
 * FIELD-PARITY-1 P3 — what a blocked Finish says: the first open group rule in plain words (a
 * radio group needs one choice), or null for "complete the required fields".
 */
export function blockedMessage(s: SigningState): string | null {
  const open = requiredUnits(s).find((u) => !u.done);
  if (open === undefined || open.group_key === undefined) return null;
  const checked = open.fields.filter((f) => isChecked(s, f.field_id)).length;
  const min_selected = Math.max(1, ...open.fields.map((f) => f.min_selected ?? 1));
  return signerUnitMessage(open.reason, { checked, min_selected });
}

/** Bottom bar button: Start → Next field → Finish (handoff §4.4). */
export function primaryAction(s: SigningState): 'start' | 'next' | 'finish' {
  if (canFinish(s)) return 'finish';
  return s.currentId === null ? 'start' : 'next';
}

// C0-2 — the SIGN_DATE preview is today in the envelope's format (signDatePreview); the
// server stamps the stored value at completion. The value is shown exactly as formatted.

/** What a filled field shows on the page. */
export function displayOf(
  f: SigningField,
  v: FieldValue | undefined,
  dateFormat: string | null = null,
): { kind: 'image' | 'text' | 'mark' | 'script'; text: string } | null {
  if (!v) return null;
  if (v.display?.startsWith('data:image/')) return { kind: 'image', text: v.display };
  if (v.value.startsWith('data:image/')) return { kind: 'image', text: v.value };
  switch (f.field_type) {
    case 'SIGNATURE':
    case 'INITIALS':
      // M-A13 #1 — a typed mark (e.g. stored on an earlier visit) shows in the script face.
      return { kind: 'script', text: v.value };
    case 'CHECKBOX':
      return v.value === 'true' ? { kind: 'mark', text: '✓' } : null;
    case 'ACKNOWLEDGEMENT':
      return v.value === 'true' ? { kind: 'mark', text: ACK_TEXT } : null;
    case 'SIGN_DATE':
      return { kind: 'text', text: v.value };
    // FIELD-PARITY-1 P3 T-5 — a chosen option shows a filled circle (as on the executed PDF).
    case 'RADIO':
      return v.value === 'true' ? { kind: 'mark', text: RADIO_MARK } : null;
    default:
      // FIELD-PARITY-1 P3 — a chosen date in the envelope's format, a number as printed (money
      // with its currency), a dropdown as its choice's label.
      return { kind: 'text', text: fieldValueDisplay(f, v.value, { date_format: dateFormat }) };
  }
}

export const RADIO_MARK = '●';

/** FIELD-PARITY-1 P3 S-1 — a field's name: its label setting, else its type's name. */
export function fieldCaption(f: SigningField): string {
  return signerFieldCaption(f) ?? fieldLabel(f.field_type);
}

/** VoiceOver / TalkBack: "{Type}, for {signer}, {required|optional}, {empty|filled}" (§7). */
export function fieldAnnouncement(s: SigningState, f: SigningField, signerName: string): string {
  const who = signerName.trim() ? signerName.trim() : 'you';
  // FIELD-PARITY-1 P3 S-1 — any field's label setting names it (a radio option's is its text).
  const caption = signerFieldCaption(f);
  const label = caption !== null ? ` "${caption}"` : '';
  if (isLocked(f)) {
    const shown = displayOf(f, s.values[f.field_id], s.dateFormat ?? null);
    const value = shown?.kind === 'text' ? ` ${shown.text},` : shown?.kind === 'mark' ? (isRadio(f) ? ' chosen,' : ' checked,') : '';
    return `${fieldLabel(f.field_type)}${label},${value} filled in by the sender`;
  }
  const state = isRadio(f)
    ? isChecked(s, f.field_id)
      ? 'chosen'
      : 'not chosen'
    : CHECK_TYPES.has(f.field_type)
      ? isChecked(s, f.field_id)
        ? 'checked'
        : 'not checked'
      : isServerFilled(f)
        ? 'filled for you'
        : isFilled(s, f.field_id)
          ? 'filled'
          : 'empty';
  return `${fieldLabel(f.field_type)}${label}, for ${who}, ${f.required ? 'required' : 'optional'}, ${state}`;
}

/** The empty-field caption (handoff §4.4 "The user's fields"). */
export function emptyCaption(f: SigningField): string {
  if (f.field_type === 'ACKNOWLEDGEMENT') return 'Tap to acknowledge';
  // C0-2 — the date is the server's, filled in at signing.
  if (f.field_type === 'SIGN_DATE')
    return `${fieldLabel(f.field_type)} · ${f.required ? '' : 'optional · '}${SIGN_DATE_PREVIEW_NOTE}`;
  // The one wording for a field the signer may skip (@aramo/sign-client), as on the web page.
  if (f.field_type === 'CHECKBOX' && f.label) return withOptionalMark(f.label, f.required);
  // FIELD-PARITY-1 P3 S-1 / S-2 — the placeholder hint, else the label, else the type's name.
  const name =
    (typeof f.placeholder === 'string' && f.placeholder.length > 0 ? f.placeholder : null) ??
    signerFieldCaption(f) ??
    fieldLabel(f.field_type);
  return withOptionalMark(name, f.required);
}

function withValue(s: SigningState, id: string, v: FieldValue | null): SigningState {
  const values = { ...s.values };
  if (v === null) delete values[id];
  else values[id] = v;
  const next: SigningState = withoutHiddenValues({ ...s, values });
  // After a fill, the current field moves to the next empty required field.
  if (v !== null) return { ...next, currentId: nextEmptyRequired(next, id)?.field_id ?? null };
  return { ...next, currentId: id };
}

export interface TapContext {
  readonly signerName: string;
  readonly today?: Date;
}

/**
 * Tap on one of the signer's own fields. Returns the new state and what the UI must open.
 * Tapping a filled field clears it (local only); TEXT always opens the text sheet.
 */
export function tapField(
  s: SigningState,
  fieldId: string,
  ctx: TapContext,
): { state: SigningState; effect: TapEffect } {
  const f = s.fields.find((x) => x.field_id === fieldId);
  // FIELD-PARITY-2 B-6 — a hidden field cannot be tapped.
  if (!f || !isShown(s, fieldId)) return { state: s, effect: { kind: 'none' } };
  const focused = { ...s, currentId: fieldId };
  // M-A6 §2.2 — the server fills this name; the signer cannot change it.
  if (isServerFilled(f)) return { state: focused, effect: { kind: 'none' } };
  // FIELD-PARITY-1 P3 S-4 / S-5 — the sender's value; the signer cannot change it.
  if (isLocked(f)) return { state: focused, effect: { kind: 'none' } };
  // M-A6 §2.3 — a check box toggles; unchecking is sent as 'false'.
  if (CHECK_TYPES.has(f.field_type)) return { state: toggleCheck(s, f), effect: { kind: 'none' } };
  // A name the signer types (never prefilled from the signed-in account).
  if (f.field_type === 'TEXT' || f.field_type === 'SIGNER_NAME') {
    return {
      state: focused,
      effect: { kind: 'text', fieldId, initial: s.values[fieldId]?.value ?? '' },
    };
  }
  // FIELD-PARITY-1 P3 — DATE, DROPDOWN, NUMBER, MULTILINE_TEXT open the field editor with the
  // current value (never cleared by a tap: the editor clears it).
  if (f.field_type !== 'TEXT' && !PROFILE_TEXT_TYPES.has(f.field_type) && isEditorField(f)) {
    return { state: focused, effect: { kind: 'text', fieldId, initial: s.values[fieldId]?.value ?? '' } };
  }
  // SIG-11 A1-3 — a profile field opens with its current value only: an offer is never placed
  // in the field until the signer takes it (the sheet shows it as a hint, profileOfferOf).
  if (PROFILE_TEXT_TYPES.has(f.field_type)) {
    return { state: focused, effect: { kind: 'text', fieldId, initial: s.values[fieldId]?.value ?? '' } };
  }
  const filled = isFilled(s, fieldId);
  if (filled) return { state: withValue(s, fieldId, null), effect: { kind: 'none' } };
  switch (f.field_type) {
    case 'SIGNATURE':
    case 'INITIALS': {
      const mark = s.adopted[f.field_type];
      if (!mark)
        return { state: focused, effect: { kind: 'adopt', fieldId, target: f.field_type } };
      return {
        state: withValue(s, fieldId, markValue(mark)),
        effect: { kind: 'none' },
      };
    }
    case 'SIGN_DATE':
      return {
        state: withValue(s, fieldId, { value: signDatePreview(s.dateFormat, ctx.today) }),
        effect: { kind: 'none' },
      };
    default:
      return { state: focused, effect: { kind: 'text', fieldId, initial: '' } };
  }
}

/**
 * SIG-11 A1-3 — the offers "Fill from my profile" takes: every shown, empty, signer-editable
 * profile field with a profile value (the shared rule). Empty: no banner.
 */
export function profileOffersOf(s: SigningState): PrefillMatch<SigningField>[] {
  return profileOffers(shownSigningFields(s), s.prefill, (f) => s.values[f.field_id] !== undefined);
}

/** SIG-11 A1-3 — one field's offer (its hint: "Use from my profile: …"), or null. */
export function profileOfferOf(s: SigningState, fieldId: string): string | null {
  const f = shownSigningFields(s).find((x) => x.field_id === fieldId);
  return f === undefined ? null : profileOfferFor(f, s.prefill, s.values[fieldId] !== undefined);
}

/**
 * SIG-11 A1-3 — the signer tapped "Fill from my profile": every offer fills its field at once.
 * The values are ordinary answers from here on (editable, saved as you go). `count` feeds the
 * notice ("Filled {n} fields from your profile. …").
 */
export function takeProfileOffers(s: SigningState): { readonly state: SigningState; readonly count: number } {
  const offers = profileOffersOf(s);
  if (offers.length === 0) return { state: s, count: 0 };
  const values = { ...s.values };
  for (const o of offers) values[o.field.field_id] = { value: o.value };
  const next = withoutHiddenValues({ ...s, values });
  return { state: { ...next, currentId: nextEmptyRequired(next, null)?.field_id ?? null }, count: offers.length };
}

/**
 * SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — the signer chose "Use" on the offer to fill in from
 * their last copy: each value the server returned fills its field when that field is this
 * signer's, shown and still empty here (never an answer the signer already gave). The values are
 * ordinary answers from here on (editable, saved as you go: triggers are sent first). `filled`
 * names the field ids and values set, for the "from your last copy" mark.
 */
export function takeReuseValues(
  s: SigningState,
  values: readonly { readonly field_id: string; readonly value: string }[],
): { readonly state: SigningState; readonly filled: Readonly<Record<string, string>> } {
  const next: Record<string, FieldValue> = { ...s.values };
  const filled: Record<string, string> = {};
  for (const v of values) {
    const f = s.fields.find((x) => x.field_id === v.field_id);
    if (f === undefined || next[v.field_id] !== undefined || isLocked(f) || isServerFilled(f)) continue;
    next[v.field_id] = { value: v.value };
    filled[v.field_id] = v.value;
  }
  if (Object.keys(filled).length === 0) return { state: s, filled };
  const shown = withoutHiddenValues({ ...s, values: next });
  for (const id of Object.keys(filled)) if (shown.values[id] === undefined) delete filled[id];
  return { state: { ...shown, currentId: nextEmptyRequired(shown, null)?.field_id ?? null }, filled };
}

/** SIG-11 A1-3 — the signer tapped one field's hint: only that field is filled. */
export function takeProfileOffer(s: SigningState, fieldId: string): SigningState {
  const value = profileOfferOf(s, fieldId);
  return value === null ? s : withValue(s, fieldId, { value });
}

/**
 * Check or uncheck a box. Checking a box of a SELECT_ONE group unchecks the others. A
 * box the server never stored goes back to empty when unchecked; one the server holds is
 * set to 'false' so the uncheck reaches the server.
 */
export function toggleCheck(s: SigningState, f: SigningField): SigningState {
  const off = (id: string): FieldValue | null =>
    s.values[id]?.fromServer || s.fields.find((x) => x.field_id === id)?.filled === true
      ? { value: 'false' }
      : null;
  // FIELD-PARITY-1 P3 T-5 — a chosen radio option of a required set stays chosen (choose another
  // to change it). FIELD-PARITY-2 A-2 — one of an OPTIONAL set is cleared (the shared rule,
  // radioChoiceClearable); a stored choice is cleared with 'false'.
  if (isChecked(s, f.field_id)) {
    if (!isRadio(f)) return withValue(s, f.field_id, off(f.field_id));
    return radioChoiceClearable(f, s.fields) ? withValue(s, f.field_id, off(f.field_id)) : { ...s, currentId: f.field_id };
  }
  let next = s;
  const g = groupOf(f);
  if (g !== null && (f.group_rule === 'SELECT_ONE' || isRadio(f))) {
    for (const other of s.fields) {
      if (
        other.field_id !== f.field_id &&
        groupOf(other) === g &&
        isChecked(next, other.field_id)
      ) {
        const values = { ...next.values };
        const v = off(other.field_id);
        if (v === null) delete values[other.field_id];
        else values[other.field_id] = v;
        next = { ...next, values };
      }
    }
  }
  return withValue(next, f.field_id, { value: 'true' });
}

/** Save from the text sheet; saving empty clears the field. */
export function setText(s: SigningState, fieldId: string, text: string): SigningState {
  const t = text.trim();
  return withValue(s, fieldId, t ? { value: t } : null);
}

/**
 * FIELD-PARITY-1 P3 — the editor's typing as the value to keep (normalised: "$1,250.5" → "1250.5"),
 * and the reason the server would refuse it (null: it may be kept; empty clears the field).
 */
export function checkEditorValue(f: SigningField, raw: string): { readonly value: string; readonly problem: string | null } {
  const value = normalizeSignerInput(f, raw);
  return { value, problem: value.length === 0 ? null : signerValueProblem(f, value) };
}

/** Adopted in the sheet: reused for the rest of the session, and fills the waiting field. */
export function adopt(
  s: SigningState,
  target: 'SIGNATURE' | 'INITIALS',
  mark: AdoptedMark,
  fieldId: string | null,
): SigningState {
  const next: SigningState = { ...s, adopted: { ...s.adopted, [target]: mark } };
  return fieldId ? withValue(next, fieldId, markValue(mark)) : next;
}

/** Start / Next field: focus the next empty required field. */
export function advance(s: SigningState): SigningState {
  const n = nextEmptyRequired(s, s.currentId);
  return n ? { ...s, currentId: n.field_id } : s;
}

/** Finish pressed: blocked (jump to the next required field) or ready to submit. */
export function attemptFinish(
  s: SigningState,
): { readonly blocked: true; readonly state: SigningState } | { readonly blocked: false } {
  if (canFinish(s)) return { blocked: false };
  const n = nextEmptyRequired(s, s.currentId);
  return { blocked: true, state: n ? { ...s, currentId: n.field_id } : s };
}

/** One fill call of Finish: a value to store, or null to clear the stored one. */
export interface FillToSubmit {
  readonly fieldId: string;
  readonly value: string | null;
  readonly method?: SignatureMethod;
}

/**
 * The fill calls Finish makes: every filled field, except unchanged server-held values, and a
 * clear (value null) for a server-held value the signer emptied (FIELD-PARITY-2 B-6 follow-up;
 * only where the shared rule allows a clear: a box or a choice is unchecked with 'false').
 */
export function fillsToSubmit(s: SigningState): FillToSubmit[] {
  const out: FillToSubmit[] = [];
  // FIELD-PARITY-2 B-6 — only shown fields are sent (the server refuses a hidden one with
  // field_hidden), and a trigger before the fields it shows: by the depth of each field's
  // chain, then reading order, so every fill finds its trigger already answered.
  for (const f of submitOrder(s)) {
    const v = s.values[f.field_id];
    if (!v) {
      if (s.held?.[f.field_id] === true && signerClearRefusal(f) === null) out.push({ fieldId: f.field_id, value: null });
      continue;
    }
    if (v.fromServer || isServerFilled(f) || isLocked(f)) continue;
    out.push(
      v.method
        ? { fieldId: f.field_id, value: v.value, method: v.method }
        : { fieldId: f.field_id, value: v.value },
    );
  }
  return out;
}

/** The shown fields, triggers first (chain depth), else in reading order. */
function submitOrder(s: SigningState): SigningField[] {
  const byKey = new Map<string, SigningField>();
  for (const f of s.fields) if (typeof f.field_key === 'string' && !byKey.has(f.field_key)) byKey.set(f.field_key, f);
  const depth = (f: SigningField): number => {
    let d = 0;
    const seen = new Set<SigningField>([f]);
    for (let c = fieldConditionOf(f); c !== null; ) {
      const t = byKey.get(c.trigger_key);
      if (t === undefined || seen.has(t)) break;
      seen.add(t);
      d += 1;
      c = fieldConditionOf(t);
    }
    return d;
  };
  const shown = shownSigningFields(s);
  return shown
    .map((f, i) => ({ f, i, d: depth(f) }))
    .sort((a, b) => a.d - b.d || a.i - b.i)
    .map((x) => x.f);
}

/** After a successful fill call, keep the value but mark it stored (retry won't resend). */
export function markStored(s: SigningState, fieldId: string): SigningState {
  const v = s.values[fieldId];
  if (!v) return s;
  return { ...s, values: { ...s.values, [fieldId]: { ...v, fromServer: true } }, held: { ...s.held, [fieldId]: true } };
}

/** FIELD-PARITY-2 B-6 follow-up — after a successful clear, the server holds no value (retry won't resend). */
export function markCleared(s: SigningState, fieldId: string): SigningState {
  if (s.held?.[fieldId] !== true) return s;
  const held = { ...s.held };
  delete held[fieldId];
  return { ...s, held };
}

/**
 * Save as you go (web / app consistency, PO 2026-11-25): record one fill the server accepted
 * while the signer kept working. It is recorded only if the answer is still the one that was
 * sent — an answer changed during the send stays pending and goes with the next save (or at
 * Finish), so a quick edit is never lost or overwritten.
 */
export function markSaved(s: SigningState, fill: FillToSubmit): SigningState {
  const v = s.values[fill.fieldId];
  if (fill.value === null) return v ? s : markCleared(s, fill.fieldId);
  return v && !v.fromServer && v.value === fill.value ? markStored(s, fill.fieldId) : s;
}
