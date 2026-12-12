// SIGN-CORRECT-1 (LOCKED 6cb97ccd) — correct a sent envelope's recipients before they act.
// The ONE rule for the server (EsignService.correctEnvelope runs it under the envelope row lock)
// and both Sign clients (the correction editor checks it before sending; the server re-checks).
// Pure: no database or UI types.
//
//   change  a recipient who has not acted (PENDING / VIEWED): new name and/or email
//   remove  a recipient who has not acted; a removed principal takes its witness with it
//   add     a new recipient, always after every existing one (no re-ordering in v1)
//
// The envelope must be open for signing (SENT / IN_PROGRESS) and not a self-sign envelope. At
// least one signing recipient remains; the M-A5 limits apply; no two remaining recipients share
// an email; a witness is added only for a remaining signer that has none.
import { SIGNABLE_ENVELOPE_STATUSES } from './envelope-lifecycle.js';
import { MAX_COPY_RECIPIENTS, type RecipientKind } from './recipients.js';
import { isRemovedRecipient, isSigningRecipient, recipientKindOf } from './turn-rules.js';
import { DELEGATE_NAME_MAX, MAX_SIGNERS, isValidEmail } from './validation.js';

/** At most this many operations in one correction. */
export const MAX_CORRECTION_OPERATIONS = 20;

export interface CorrectionRow {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
  readonly status: string;
  readonly signing_order: number;
  readonly recipient_kind?: string | null;
  readonly witness_for_signer_id?: string | null;
}

export interface CorrectionEnvelope {
  readonly status: string;
  readonly envelope_mode?: string | null;
}

export interface NewRecipientInput {
  readonly name: string;
  readonly email?: string | null;
  readonly recipient_kind?: RecipientKind | null;
  /** WITNESS only — the remaining signer it witnesses. */
  readonly witness_for_signer_id?: string | null;
  /** RECEIVES_COPY only — ON_SEND | ON_COMPLETION | BOTH (default ON_COMPLETION). */
  readonly copy_delivery?: string | null;
  /**
   * SIGN-CORRECT-1 A1 (LOCKED 6bd04541) — the new signing recipient's fields, placed by the
   * sender in the correction (the server validates each with the draft field rules). A signing
   * recipient needs at least one SIGNATURE field; a copy recipient has none.
   */
  readonly fields?: ReadonlyArray<{ readonly field_type: string }>;
}

export type CorrectionOperation =
  | { readonly op: 'change'; readonly signer_id: string; readonly name?: string; readonly email?: string | null }
  | { readonly op: 'remove'; readonly signer_id: string }
  | { readonly op: 'add'; readonly recipient: NewRecipientInput };

export type CorrectionRefusalReason =
  | 'envelope_not_correctable'
  | 'self_sign_envelope'
  | 'no_changes'
  | 'too_many_operations'
  | 'recipient_not_found'
  | 'recipient_has_acted'
  | 'recipient_invalid'
  | 'duplicate_email'
  | 'no_signing_recipient'
  | 'too_many_recipients'
  | 'witness_invalid'
  | 'added_signer_needs_signature'
  | 'copy_recipient_has_fields'
  | 'nothing_left_to_sign';

export interface CorrectionRefusal {
  readonly reason: CorrectionRefusalReason;
  readonly signer_id?: string;
  readonly index?: number;
}

/** What the server applies, in order, once the rule passes. */
export interface CorrectionPlan {
  readonly changed: ReadonlyArray<{ readonly signer_id: string; readonly name: string; readonly email: string | null }>;
  /** Includes the witnesses of a removed principal. */
  readonly removed: readonly string[];
  readonly added: ReadonlyArray<NewRecipientInput & { readonly name: string; readonly email: string | null; readonly recipient_kind: RecipientKind; readonly signing_order: number }>;
}

/** A recipient may be corrected or removed only before they act. */
export function recipientMayBeCorrected(row: { readonly status: string }): boolean {
  return row.status === 'PENDING' || row.status === 'VIEWED';
}

/** The envelope state that allows a correction (the action and the route share it). */
export function correctionStateRefusal(env: CorrectionEnvelope): CorrectionRefusalReason | null {
  if (env.envelope_mode === 'SELF') return 'self_sign_envelope';
  if (!SIGNABLE_ENVELOPE_STATUSES.includes(env.status)) return 'envelope_not_correctable';
  return null;
}

const norm = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase();
const cleanName = (s: string): string => s.trim().replace(/\s+/g, ' ');

function emailRequired(kind: RecipientKind): boolean {
  // An in-person signer signs on the host's device: email optional (it then receives the copy).
  return kind !== 'IN_PERSON_SIGNER';
}

function validPerson(name: string, email: string | null, kind: RecipientKind): boolean {
  if (name.length === 0 || name.length > DELEGATE_NAME_MAX) return false;
  if (email === null || email.length === 0) return !emailRequired(kind);
  return isValidEmail(email);
}

/** The refusal, or the plan to apply. */
export function planCorrection(env: CorrectionEnvelope, rows: readonly CorrectionRow[], ops: readonly CorrectionOperation[]): { refusal: CorrectionRefusal } | { plan: CorrectionPlan } {
  const state = correctionStateRefusal(env);
  if (state !== null) return { refusal: { reason: state } };
  if (ops.length === 0) return { refusal: { reason: 'no_changes' } };
  if (ops.length > MAX_CORRECTION_OPERATIONS) return { refusal: { reason: 'too_many_operations' } };

  const live = rows.filter((r) => !isRemovedRecipient(r));
  const byId = new Map(live.map((r) => [r.id, r]));
  const touched = new Set<string>();
  const changed: Array<{ signer_id: string; name: string; email: string | null }> = [];
  const removed = new Set<string>();
  const added: Array<NewRecipientInput & { name: string; email: string | null; recipient_kind: RecipientKind; signing_order: number }> = [];
  let nextOrder = rows.reduce((m, r) => Math.max(m, r.signing_order), 0) + 1;

  for (const [index, op] of ops.entries()) {
    if (op.op === 'add') {
      const kind = recipientKindOf({ recipient_kind: op.recipient.recipient_kind ?? 'SIGNER' });
      const name = cleanName(op.recipient.name ?? '');
      const email = (op.recipient.email ?? '').trim() || null;
      if (!validPerson(name, email, kind)) return { refusal: { reason: 'recipient_invalid', index } };
      const fields = op.recipient.fields ?? [];
      if (kind === 'RECEIVES_COPY' && fields.length > 0) return { refusal: { reason: 'copy_recipient_has_fields', index } };
      if (kind !== 'RECEIVES_COPY' && !fields.some((f) => f.field_type === 'SIGNATURE')) return { refusal: { reason: 'added_signer_needs_signature', index } };
      added.push({ ...op.recipient, name, email, recipient_kind: kind, signing_order: nextOrder });
      nextOrder += 1;
      continue;
    }
    const row = byId.get(op.signer_id);
    if (row === undefined) return { refusal: { reason: 'recipient_not_found', signer_id: op.signer_id, index } };
    if (touched.has(row.id)) return { refusal: { reason: 'recipient_invalid', signer_id: row.id, index } };
    touched.add(row.id);
    if (!recipientMayBeCorrected(row)) return { refusal: { reason: 'recipient_has_acted', signer_id: row.id, index } };
    if (op.op === 'remove') {
      removed.add(row.id);
      continue;
    }
    const kind = recipientKindOf(row);
    const name = op.name === undefined ? row.name : cleanName(op.name);
    const email = op.email === undefined ? row.email : (op.email ?? '').trim() || null;
    if (!validPerson(name, email, kind)) return { refusal: { reason: 'recipient_invalid', signer_id: row.id, index } };
    if (name === row.name && norm(email) === norm(row.email)) return { refusal: { reason: 'no_changes', signer_id: row.id, index } };
    changed.push({ signer_id: row.id, name, email });
  }

  // A removed principal takes its witnesses with it (they can no longer attest anything).
  for (const r of live) if (r.witness_for_signer_id != null && removed.has(r.witness_for_signer_id)) removed.add(r.id);

  // The envelope after the correction.
  const after = [
    ...live
      .filter((r) => !removed.has(r.id))
      .map((r) => {
        const c = changed.find((x) => x.signer_id === r.id);
        return { id: r.id, email: c === undefined ? r.email : c.email, recipient_kind: r.recipient_kind, witness_for_signer_id: r.witness_for_signer_id ?? null, status: r.status };
      }),
    ...added.map((a, i) => ({ id: `new:${i}`, email: a.email, recipient_kind: a.recipient_kind, witness_for_signer_id: a.witness_for_signer_id ?? null, status: 'PENDING' })),
  ];

  const signing = after.filter((r) => isSigningRecipient(r));
  const copies = after.filter((r) => !isSigningRecipient(r));
  if (signing.length === 0) return { refusal: { reason: 'no_signing_recipient' } };
  // Typed divergence D-2 (reported): a correction never completes the envelope — someone who
  // has not signed must remain (to finish now, the sender voids and sends again).
  if (signing.every((r) => r.status === 'SIGNED')) return { refusal: { reason: 'nothing_left_to_sign' } };
  if (signing.length > MAX_SIGNERS || copies.length > MAX_COPY_RECIPIENTS) return { refusal: { reason: 'too_many_recipients' } };

  const seen = new Set<string>();
  for (const r of after) {
    const e = norm(r.email);
    if (e.length === 0) continue;
    if (seen.has(e)) return { refusal: { reason: 'duplicate_email' } };
    seen.add(e);
  }

  // An added witness: for a remaining (not removed) SIGNER that has no other witness.
  for (const [i, a] of added.entries()) {
    if (a.recipient_kind !== 'WITNESS') continue;
    const target = after.find((r) => r.id === a.witness_for_signer_id);
    if (target === undefined || recipientKindOf(target) !== 'SIGNER') return { refusal: { reason: 'witness_invalid', index: i } };
    if (after.filter((r) => r.witness_for_signer_id === a.witness_for_signer_id).length > 1) return { refusal: { reason: 'witness_invalid', index: i } };
  }

  return { plan: { changed, removed: [...removed], added } };
}

/** Plain words for each refusal (web and app show the same text). */
export const CORRECTION_REFUSAL_COPY: Readonly<Record<CorrectionRefusalReason, string>> = {
  envelope_not_correctable: 'This envelope can no longer be corrected.',
  self_sign_envelope: 'A document you sign yourself has no recipients to correct.',
  no_changes: 'Nothing has changed yet.',
  too_many_operations: `Make at most ${MAX_CORRECTION_OPERATIONS} changes at a time.`,
  recipient_not_found: 'That recipient is no longer on this envelope. Reload and try again.',
  recipient_has_acted: 'This person has already signed or declined, so they can’t be changed.',
  recipient_invalid: 'Enter a name and a valid email address.',
  duplicate_email: 'Each recipient needs a different email address.',
  no_signing_recipient: 'At least one person must still sign.',
  too_many_recipients: `An envelope can have at most ${MAX_SIGNERS} signers and ${MAX_COPY_RECIPIENTS} copy recipients.`,
  witness_invalid: 'A witness must be for a signer on this envelope who has no other witness.',
  added_signer_needs_signature: 'Place at least one signature field for each person you add.',
  copy_recipient_has_fields: 'Someone who only receives a copy has no fields.',
  nothing_left_to_sign: 'Someone still has to sign after this change. To finish now, void the envelope instead.',
};

// ── SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — pause signing while the sender corrects ──

/** D-2 — a pause ends by itself this long after the editor's last heartbeat. */
export const CORRECTION_PAUSE_MINUTES = 15;
/** How often an open correction editor keeps its pause alive. */
export const CORRECTION_HEARTBEAT_SECONDS = 60;
/**
 * SIGN-CORRECT-1 A3 (LOCKED eeefb38c) A3-1 — the pause is held by the sender's ACTIVITY, not by the
 * editor being open: on each tick a client sends a heartbeat only when the sender did something in
 * the editor since the last one. Times are epoch milliseconds.
 */
export function correctionHeartbeatDue(lastActivityAt: number, lastHeartbeatAt: number): boolean {
  return lastActivityAt > lastHeartbeatAt;
}

/** A3-6 — idle this long, the editor warns that signing resumes soon. */
export const CORRECTION_IDLE_WARNING_MINUTES = 13;

/** A3-6 — true once the sender has been idle in the editor for the warning time. */
export function correctionIdleWarningDue(lastActivityAt: number, now: number): boolean {
  return now - lastActivityAt >= CORRECTION_IDLE_WARNING_MINUTES * 60_000;
}

/** A3-6 — the warning and its action (web + app). */
export const CORRECTION_IDLE_WARNING_COPY = 'Signing resumes in about 2 minutes unless you keep correcting.';
export const CORRECTION_KEEP_COPY = 'Keep correcting';

/** D-4 — a saved correction leaves the signers at least this long before the envelope expires. */
export const CORRECTION_EXPIRY_GRACE_HOURS = 24;

/** When a pause started or kept alive at `now` ends by itself. */
export function correctionPauseEnd(now: Date): Date {
  return new Date(now.getTime() + CORRECTION_PAUSE_MINUTES * 60_000);
}

/**
 * D-4 — the end date after a correction is SAVED at `now`: when the current end is less than
 * 24 hours away, or already passed during the pause, it moves to 24 hours after the save. A later
 * end date is never shortened or moved. Null (no end date) stays null.
 */
export function expiryAfterCorrection(expiresAt: Date | null, now: Date): Date | null {
  if (expiresAt === null) return null;
  const floor = new Date(now.getTime() + CORRECTION_EXPIRY_GRACE_HOURS * 3_600_000);
  return expiresAt.getTime() < floor.getTime() ? floor : expiresAt;
}

/** The title of the signer's paused page (web + app; UAT PR #1203, LIST-STATUS-1 L-6a). */
export const CORRECTION_IN_PROGRESS_TITLE = 'This document is being updated';

/** The one message a signer sees while the sender is correcting (web + app). */
export const CORRECTION_IN_PROGRESS_COPY = 'The sender is updating this document. Please try again in a few minutes.';

/**
 * D-3 — a Sign admin / owner (`manage_all`, the same authority the server checks on
 * POST …/correction/end) may end a live correction pause. Web and app show "End correction" by
 * this one rule (UAT 2026-12-12: the app had no way to end it).
 */
export function mayEndCorrection(correction: object | null | undefined, manageAll: boolean | null | undefined): boolean {
  return correction != null && manageAll === true;
}

/** D-3 — the action and its confirmation (web + app). */
export const END_CORRECTION_COPY = 'End correction';
export const CORRECTION_ENDED_COPY = 'Correction ended. Signing can continue.';

/** D-3 — a second editor is told who holds the pause (web, app and the server's message). */
export function correctionPausedByOtherCopy(name: string | null | undefined): string {
  const who = typeof name === 'string' && name.trim() !== '' ? name.trim() : 'Someone else';
  return `${who} is correcting this envelope. Try again when they finish.`;
}
