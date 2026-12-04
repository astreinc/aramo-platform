// SIGN-CORRECT-1 (LOCKED 6cb97ccd) + A1 (LOCKED 6bd04541) — the app's correction editor model.
// Pure: what the sender changed on a sent envelope, turned into the operations POST …/correct
// takes. The rule itself is @aramo/sign-client's planCorrection (the server runs the same rule
// under the envelope row lock); this file only gathers the sender's edits and checks them with
// it before sending, so a refusal reads the same shared words (CORRECTION_REFUSAL_COPY).
//
//   change  a recipient who has not acted: new name and/or email (only the members that changed)
//   remove  a recipient who has not acted
//   add     after every existing recipient: a signer (with the fields placed for them, at least
//           one SIGNATURE, A1-1) or a copy recipient (no fields, A1-4); no re-ordering in v1
import {
  CORRECTION_REFUSAL_COPY,
  isRemovedRecipient,
  planCorrection,
  recipientMayBeCorrected,
  type CorrectionOperation,
  type CorrectionRow,
} from '@aramo/sign-client';

import type { EditorField } from '../editor/editorReducer';
import { editorToWire, type PageSize } from '../editor/geometry';
import { fieldKeyOf } from '../send/draftModel';
import { configWire } from '../send/syncDraft';
import type { DetailRecipient, SenderEnvelopeDetail } from '../inbox/types';

/** The kinds the app adds in a correction: someone who signs, or someone who receives a copy. */
export type AddedKind = 'SIGNER' | 'RECEIVES_COPY';

export interface RecipientEdit {
  readonly name: string;
  readonly email: string;
  readonly removed: boolean;
}

export interface AddedRecipient {
  /** Client key: the editor's recipient key for this person's fields. */
  readonly key: string;
  readonly name: string;
  readonly email: string;
  readonly kind: AddedKind;
}

export interface CorrectionDraft {
  /** Every recipient who may still be corrected, by signer id. */
  readonly edits: Readonly<Record<string, RecipientEdit>>;
  readonly added: readonly AddedRecipient[];
  /** The added signers' fields (EDITOR frame); every other field stays as it is. */
  readonly fields: readonly EditorField[];
}

const clean = (s: string): string => s.trim().replace(/\s+/g, ' ');
const norm = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase();

/** The recipients still on the envelope (a removed one is never listed; defensive). */
export function liveRecipients(detail: SenderEnvelopeDetail): DetailRecipient[] {
  return detail.recipients.filter((r) => !isRemovedRecipient(r));
}

/** Whether this recipient may be changed or removed: not acted (the shared rule) and the server agrees. */
export function mayCorrect(r: DetailRecipient): boolean {
  return recipientMayBeCorrected(r) && r.can_correct !== false;
}

export function initialCorrectionDraft(detail: SenderEnvelopeDetail): CorrectionDraft {
  const edits: Record<string, RecipientEdit> = {};
  for (const r of liveRecipients(detail)) if (mayCorrect(r)) edits[r.id] = { name: r.name, email: r.email ?? '', removed: false };
  return { edits, added: [], fields: [] };
}

/** Added people who sign (they need fields, A1-1). */
export function addedSigners(draft: CorrectionDraft): AddedRecipient[] {
  return draft.added.filter((a) => a.kind !== 'RECEIVES_COPY');
}

/** The wire fields of one added signer (the draft field shape without signer_id, A1). */
export function addedFieldsWire(
  draft: CorrectionDraft,
  recipientKey: string,
  pagesOf: (documentId: string) => readonly PageSize[] | null,
): Record<string, unknown>[] {
  return draft.fields
    .filter((f) => f.recipientKey === recipientKey)
    .map((f) => {
      const page = pagesOf(f.docKey)?.[f.page];
      if (!page) throw new Error('pages_unknown');
      const b = editorToWire(f, page);
      const key = fieldKeyOf(f.key);
      return {
        ...(key !== null ? { field_key: key } : {}),
        envelope_document_id: f.docKey,
        field_type: f.type,
        page_number: f.page,
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
        required: f.required,
        ...configWire(f),
        ...(f.condition ? { condition: f.condition } : {}),
      };
    });
}

/** The operations for the draft, in order: changes and removals first, then additions. */
export function buildOperations(
  detail: SenderEnvelopeDetail,
  draft: CorrectionDraft,
  pagesOf: (documentId: string) => readonly PageSize[] | null,
): CorrectionOperation[] {
  const ops: CorrectionOperation[] = [];
  for (const r of liveRecipients(detail)) {
    const e = draft.edits[r.id];
    if (!e || !mayCorrect(r)) continue;
    if (e.removed) {
      ops.push({ op: 'remove', signer_id: r.id });
      continue;
    }
    const name = clean(e.name);
    const email = e.email.trim();
    const nameChanged = name !== r.name;
    const emailChanged = norm(email) !== norm(r.email);
    if (!nameChanged && !emailChanged) continue;
    ops.push({
      op: 'change',
      signer_id: r.id,
      ...(nameChanged ? { name } : {}),
      ...(emailChanged ? { email: email.length > 0 ? email : null } : {}),
    });
  }
  for (const a of draft.added) {
    const email = a.email.trim();
    ops.push({
      op: 'add',
      recipient: {
        name: clean(a.name),
        email: email.length > 0 ? email : null,
        recipient_kind: a.kind,
        ...(a.kind === 'RECEIVES_COPY' ? {} : { fields: addedFieldsWire(draft, a.key, pagesOf) as unknown as readonly { field_type: string }[] }),
      },
    });
  }
  return ops;
}

function rowsOf(detail: SenderEnvelopeDetail): CorrectionRow[] {
  return detail.recipients.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    status: r.status,
    signing_order: r.signing_order ?? 0,
    recipient_kind: r.recipient_kind,
    witness_for_signer_id: r.witness_for_signer_id ?? null,
  }));
}

/** The shared rule's refusal for these operations (its plain words), or null when it may be sent. */
export function correctionProblem(detail: SenderEnvelopeDetail, ops: readonly CorrectionOperation[]): string | null {
  const r = planCorrection({ status: detail.status, envelope_mode: detail.mode ?? null }, rowsOf(detail), ops);
  return 'refusal' in r ? CORRECTION_REFUSAL_COPY[r.refusal.reason] : null;
}

/** How many fields of each added signer are placed, and whether one is a signature. */
export function fieldsFor(draft: CorrectionDraft, key: string): { count: number; signature: boolean } {
  const mine = draft.fields.filter((f) => f.recipientKey === key);
  return { count: mine.length, signature: mine.some((f) => f.type === 'SIGNATURE') };
}

const person = (name: string, email: string | null | undefined): string => (email ? `${name} (${email})` : name);

/** The confirm step's summary: one plain line per change. */
export function correctionSummary(detail: SenderEnvelopeDetail, draft: CorrectionDraft): string[] {
  const lines: string[] = [];
  for (const r of liveRecipients(detail)) {
    const e = draft.edits[r.id];
    if (!e || !mayCorrect(r)) continue;
    if (e.removed) {
      lines.push(`Remove ${person(r.name, r.email)}`);
      continue;
    }
    const name = clean(e.name);
    const email = e.email.trim();
    if (name === r.name && norm(email) === norm(r.email)) continue;
    lines.push(`Change ${person(r.name, r.email)} to ${person(name, email)}`);
  }
  for (const a of draft.added) {
    const who = person(clean(a.name), a.email.trim());
    if (a.kind === 'RECEIVES_COPY') lines.push(`Add ${who} · receives a copy`);
    else {
      const n = fieldsFor(draft, a.key).count;
      lines.push(`Add ${who} · signs · ${n} field${n === 1 ? '' : 's'}`);
    }
  }
  return lines;
}

/** The state line of a recipient who can't be changed (they already acted). */
// UAT (2026-12-03) — the web page's words (@aramo/sign-client CORRECTION_REFUSAL_COPY), after the state.
export function actedLine(r: DetailRecipient): string {
  const why = CORRECTION_REFUSAL_COPY.recipient_has_acted;
  if (r.status === 'SIGNED') return `Signed · ${why}`;
  if (r.status === 'DECLINED') return `Declined · ${why}`;
  return why;
}
