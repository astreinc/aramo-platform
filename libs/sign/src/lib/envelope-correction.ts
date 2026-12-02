// SIGN-CORRECT-1 (LOCKED 6cb97ccd) + A1 (LOCKED 6bd04541) — correct a sent envelope's recipients
// before they act, in ONE transaction under the envelope row lock (L-1: no paused state, nobody
// can sign half-way through a correction). The shared rule @aramo/sign-client planCorrection
// decides what is allowed; this file applies the plan.
//
//   changed  same signer id (fields stay bound). An email change is a new person: their own field
//            values, disclosure acceptance, sessions, inbox bindings, open invitation intents and
//            copy links go; sender-set protections stay (counters and locks reset); a new
//            invitation intent is recorded when they may act now. A name-only change renames.
//   removed  status REMOVED (row kept for history); their fields are deleted (they never acted);
//            sessions, bindings, intents and copy links revoked.
//   added    a new row after every existing one; A1 — a signing recipient's fields placed by the
//            sender are created with the draft field columns; an ON_SEND / BOTH copy recipient
//            gets its copy link like at send.
//
// Every operation writes a SignRecipientCorrection row (previous and new name / email, L-3) and
// a ledger event (email hashes only). Emails to the removed or replaced person, and copy emails,
// go out after commit (the caller receives what to send).
import { createHash, randomUUID } from 'node:crypto';

import { currentTurnOf, mayActNow, planCorrection, recipientKindOf, witnessReady, type CorrectionOperation, type CorrectionRefusal } from '@aramo/sign-client';

import { LIVE_SESSION_STATUSES } from './domain/envelope-lifecycle.js';
import { COPY_DELIVERY_ISSUED_EVENT } from './domain/recipients.js';
import { executedAccessExpiresAt } from './envelope-notification.service.js';
import { generateSigningToken } from './signing-token.js';

export const RECIPIENT_CORRECTED_EVENT = 'RECIPIENT_CORRECTED';
export const RECIPIENT_REMOVED_EVENT = 'RECIPIENT_REMOVED';
export const RECIPIENT_ADDED_EVENT = 'RECIPIENT_ADDED';

export class CorrectionRefusedError extends Error {
  constructor(public readonly refusal: CorrectionRefusal) {
    super(`correction refused: ${refusal.reason}`);
    this.name = 'CorrectionRefusedError';
  }
}

/** A field placed for an added signing recipient (A1): the draft field columns, minus the recipient. */
export interface CorrectionFieldInput {
  envelope_document_id: string;
  field_type: string;
  page_number: number;
  x: number;
  y: number;
  width: number;
  height: number;
  required: boolean;
  /** The remaining draft field columns, already validated by the caller (parseFieldSettings). */
  columns?: Record<string, unknown>;
}

export type CorrectionInputOperation =
  | Extract<CorrectionOperation, { op: 'change' | 'remove' }>
  | { op: 'add'; recipient: Omit<Extract<CorrectionOperation, { op: 'add' }>['recipient'], 'fields'> & { fields?: readonly CorrectionFieldInput[] } };

export interface CorrectionResult {
  /** The removed or replaced people to tell (their previous name and email). */
  removed_notices: Array<{ signer_id: string; name: string; email: string }>;
  /** ON_SEND / BOTH copy links minted in the transaction (emailed after commit). */
  copies: Array<{ signer_id: string; raw_token: string }>;
  changed: number;
  removed: number;
  added: number;
}

const sha = (s: string): string => createHash('sha256').update(s.trim().toLowerCase()).digest('hex');
const norm = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase();

// The Prisma transaction client (structural: the generated client of libs/sign).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any;

export async function applyCorrection(
  tx: Tx,
  deps: { appendEvent: (tx: Tx, e: Record<string, unknown>) => Promise<unknown> },
  input: { tenant_id: string; envelope_id: string; actor_ref: string; operations: readonly CorrectionInputOperation[] },
): Promise<CorrectionResult> {
  const { tenant_id, envelope_id, actor_ref } = input;
  const env = await tx.signatureEnvelope.findFirstOrThrow({ where: { id: envelope_id, tenant_id }, select: { status: true, envelope_mode: true, routing_mode: true } });
  const rows = (await tx.signer.findMany({
    where: { tenant_id, envelope_id },
    select: { id: true, name: true, email: true, status: true, signing_order: true, recipient_kind: true, witness_for_signer_id: true, copy_delivery: true },
    orderBy: { signing_order: 'asc' },
  })) as Array<{ id: string; name: string; email: string | null; status: string; signing_order: number; recipient_kind: string | null; witness_for_signer_id: string | null; copy_delivery: string | null }>;

  const outcome = planCorrection(env, rows, input.operations as readonly CorrectionOperation[]);
  if ('refusal' in outcome) throw new CorrectionRefusedError(outcome.refusal);
  const { plan } = outcome;

  // A1 — an added recipient's fields sit on this envelope's documents.
  const docIds = new Set((await tx.envelopeDocument.findMany({ where: { tenant_id, envelope_id }, select: { id: true } })).map((d: { id: string }) => d.id));
  for (const [index, op] of input.operations.entries()) {
    if (op.op !== 'add') continue;
    for (const f of op.recipient.fields ?? []) if (!docIds.has(f.envelope_document_id)) throw new CorrectionRefusedError({ reason: 'recipient_invalid', index });
  }

  const now = new Date();
  const result: CorrectionResult = { removed_notices: [], copies: [], changed: 0, removed: 0, added: 0 };
  const wasInvited = async (signer_id: string): Promise<boolean> =>
    (await tx.notificationDelivery.count({ where: { tenant_id, envelope_id, signer_id, notification_kind: { in: ['SIGNATURE_REQUEST', 'RECIPIENT_COPY'] }, status: 'SENT' } })) > 0 ||
    (await tx.signingSession.count({ where: { tenant_id, envelope_id, signer_id } })) > 0;

  // Everything a person had on this envelope that a new person must not inherit.
  const detach = async (signer_id: string): Promise<string[]> => {
    const live = (await tx.signingSession.findMany({ where: { tenant_id, envelope_id, signer_id, status: { in: [...LIVE_SESSION_STATUSES] } }, select: { id: true } })).map((s: { id: string }) => s.id);
    await tx.signingSession.updateMany({ where: { tenant_id, envelope_id, signer_id, status: { in: [...LIVE_SESSION_STATUSES] } }, data: { status: 'REVOKED', revoked_at: now } });
    await tx.signRecipientBinding.updateMany({ where: { envelope_id, signer_id, revoked_at: null }, data: { revoked_at: now } });
    await tx.notificationDelivery.updateMany({ where: { tenant_id, envelope_id, signer_id, notification_kind: { in: ['SIGNATURE_REQUEST', 'SIGNATURE_REMINDER'] }, status: { in: ['PENDING', 'FAILED'] } }, data: { status: 'CANCELLED' } });
    await tx.executedAccessGrant.updateMany({ where: { tenant_id, envelope_id, signer_id, revoked_at: null }, data: { revoked_at: now } });
    return live;
  };

  const newPeople = new Set<string>();
  for (const c of plan.changed) {
    const found = rows.find((r) => r.id === c.signer_id)!;
    // The previous values, taken before any write.
    const row = { id: found.id, name: found.name, email: found.email };
    const emailChanged = norm(row.email) !== norm(c.email);
    if (emailChanged) newPeople.add(row.id);
    let revoked: string[] = [];
    if (emailChanged) {
      if (row.email !== null && (await wasInvited(row.id))) result.removed_notices.push({ signer_id: row.id, name: row.name, email: row.email });
      revoked = await detach(row.id);
      // FIELD-PARITY-1 P3 S-5 — a sender-filled value is the sender's and stays.
      await tx.signatureField.updateMany({ where: { tenant_id, signer_id: row.id, sender_filled: false }, data: { value: null, signature_method: null, filled_at: null } });
      await tx.signerDisclosureAcceptance.deleteMany({ where: { tenant_id, signer_id: row.id } });
    }
    await tx.signer.update({
      where: { id: row.id },
      data: {
        name: c.name,
        email: c.email,
        ...(emailChanged
          ? { status: 'PENDING', viewed_at: null, bound_user_id: null, access_code_failed_count: 0, access_code_locked_at: null, identity_verification_locked_at: null }
          : {}),
      },
    });
    await tx.signRecipientCorrection.create({
      data: { id: randomUUID(), tenant_id, envelope_id, signer_id: row.id, operation: 'CHANGED', from_name: row.name, from_email: row.email, to_name: c.name, to_email: c.email, corrected_by: actor_ref, corrected_at: now },
    });
    await deps.appendEvent(tx, {
      tenant_id, envelope_id, signer_id: row.id, event_type: RECIPIENT_CORRECTED_EVENT, actor_type: 'SERVICE', actor_ref,
      payload: {
        name_changed: c.name !== row.name,
        email_changed: emailChanged,
        ...(row.email !== null ? { from_email_sha256: sha(row.email) } : {}),
        ...(c.email !== null ? { to_email_sha256: sha(c.email) } : {}),
        ...(revoked.length > 0 ? { revoked_session_ids: revoked } : {}),
      },
    });
    result.changed += 1;
  }

  for (const id of plan.removed) {
    const row = rows.find((r) => r.id === id)!;
    if (row.email !== null && (await wasInvited(row.id))) result.removed_notices.push({ signer_id: row.id, name: row.name, email: row.email });
    const revoked = await detach(row.id);
    await tx.signatureField.deleteMany({ where: { tenant_id, signer_id: row.id } });
    await tx.signer.update({ where: { id: row.id }, data: { status: 'REMOVED', bound_user_id: null } });
    await tx.signRecipientCorrection.create({
      data: { id: randomUUID(), tenant_id, envelope_id, signer_id: row.id, operation: 'REMOVED', from_name: row.name, from_email: row.email, corrected_by: actor_ref, corrected_at: now },
    });
    await deps.appendEvent(tx, {
      tenant_id, envelope_id, signer_id: row.id, event_type: RECIPIENT_REMOVED_EVENT, actor_type: 'SERVICE', actor_ref,
      payload: { ...(row.email !== null ? { email_sha256: sha(row.email) } : {}), ...(revoked.length > 0 ? { revoked_session_ids: revoked } : {}) },
    });
    result.removed += 1;
  }

  const addOps = input.operations.filter((o): o is Extract<CorrectionInputOperation, { op: 'add' }> => o.op === 'add');
  const addedIds: string[] = [];
  for (const [i, a] of plan.added.entries()) {
    const id = randomUUID();
    addedIds.push(id);
    await tx.signer.create({
      data: {
        id, tenant_id, envelope_id,
        name: a.name, email: a.email, signing_order: a.signing_order, status: 'PENDING',
        recipient_kind: a.recipient_kind,
        ...(a.recipient_kind === 'WITNESS' ? { witness_for_signer_id: a.witness_for_signer_id ?? null } : {}),
        ...(a.recipient_kind === 'RECEIVES_COPY' ? { copy_delivery: a.copy_delivery ?? 'ON_COMPLETION' } : {}),
      },
    });
    const fields = addOps[i]?.recipient.fields ?? [];
    const counts: Record<string, number> = {};
    for (const f of fields) {
      await tx.signatureField.create({
        data: {
          ...(f.columns ?? {}),
          id: randomUUID(), tenant_id, envelope_document_id: f.envelope_document_id, signer_id: id,
          field_type: f.field_type, page_number: f.page_number, x: f.x, y: f.y, width: f.width, height: f.height, required: f.required,
        },
      });
      counts[f.field_type] = (counts[f.field_type] ?? 0) + 1;
    }
    await tx.signRecipientCorrection.create({
      data: { id: randomUUID(), tenant_id, envelope_id, signer_id: id, operation: 'ADDED', to_name: a.name, to_email: a.email, corrected_by: actor_ref, corrected_at: now },
    });
    await deps.appendEvent(tx, {
      tenant_id, envelope_id, signer_id: id, event_type: RECIPIENT_ADDED_EVENT, actor_type: 'SERVICE', actor_ref,
      payload: { recipient_kind: a.recipient_kind, ...(a.email !== null ? { email_sha256: sha(a.email) } : {}), fields: counts },
    });
    result.added += 1;
  }

  // Who must hear from us now: a changed-email or added person who may act now gets a durable
  // invitation intent (SigningInvitationService mints their session and emails it after commit);
  // SEQUENTIAL — a removal may hand the turn to the next person. A copy recipient with ON_SEND /
  // BOTH gets its copy link, as at send.
  const after = (await tx.signer.findMany({
    where: { tenant_id, envelope_id },
    select: { id: true, status: true, signing_order: true, recipient_kind: true, witness_for_signer_id: true, copy_delivery: true },
  })) as Array<{ id: string; status: string; signing_order: number; recipient_kind: string | null; witness_for_signer_id: string | null; copy_delivery: string | null }>;
  const fresh = new Set([...newPeople, ...addedIds]);
  const toReach = new Set(fresh);
  if (env.routing_mode === 'SEQUENTIAL') {
    const turn = currentTurnOf(after);
    if (turn !== null) toReach.add(turn.id);
  }
  for (const id of toReach) {
    const r = after.find((x) => x.id === id);
    if (r === undefined || r.status === 'REMOVED') continue;
    const kind = recipientKindOf(r);
    if (kind === 'RECEIVES_COPY') {
      if (!fresh.has(r.id) || !['ON_SEND', 'BOTH'].includes(r.copy_delivery ?? '')) continue;
      const minted = generateSigningToken();
      await tx.executedAccessGrant.create({
        data: { id: randomUUID(), tenant_id, envelope_id, signer_id: r.id, token_hash: minted.hash, expires_at: executedAccessExpiresAt(now), access_kind: 'COPY_VIEW' },
      });
      await deps.appendEvent(tx, { tenant_id, envelope_id, signer_id: r.id, event_type: COPY_DELIVERY_ISSUED_EVENT, actor_type: 'SERVICE', actor_ref, payload: { copy_delivery: r.copy_delivery, access_kind: 'COPY_VIEW' } });
      result.copies.push({ signer_id: r.id, raw_token: minted.raw });
      continue;
    }
    // An in-person signer is started by the host; a witness waits for its signer.
    if (kind !== 'SIGNER' && kind !== 'WITNESS') continue;
    if (!mayActNow(env.routing_mode, after, r.id) || !witnessReady(after, r)) continue;
    const live = await tx.signingSession.count({ where: { tenant_id, envelope_id, signer_id: r.id, status: { in: [...LIVE_SESSION_STATUSES] } } });
    const open = await tx.notificationDelivery.count({ where: { tenant_id, envelope_id, signer_id: r.id, notification_kind: 'SIGNATURE_REQUEST', status: { in: ['PENDING', 'DISPATCHING'] } } });
    if (live === 0 && open === 0) {
      await tx.notificationDelivery.create({ data: { id: randomUUID(), tenant_id, envelope_id, signer_id: r.id, notification_kind: 'SIGNATURE_REQUEST', status: 'PENDING' } });
    }
  }
  return result;
}
