import { describe, expect, it } from 'vitest';

import { CorrectionRefusedError, applyCorrection, RECIPIENT_ADDED_EVENT, RECIPIENT_CORRECTED_EVENT, RECIPIENT_REMOVED_EVENT, type CorrectionInputOperation } from '../lib/envelope-correction.js';

// SIGN-CORRECT-1 (LOCKED 6cb97ccd) + A1 (LOCKED 6bd04541) — the correction transaction, against an
// in-memory stand-in for the Prisma calls it makes (the DB constraints and the append-only
// trigger are proven by the schema integration spec in CI).

type Row = Record<string, unknown>;
const T = 't1';
const E = 'e1';

function fakeDb(opts: { routing?: 'PARALLEL' | 'SEQUENTIAL'; status?: string; signers: Row[]; sessions?: Row[]; deliveries?: Row[]; fields?: Row[] }) {
  const db = {
    env: { id: E, tenant_id: T, status: opts.status ?? 'SENT', envelope_mode: 'STANDARD', routing_mode: opts.routing ?? 'PARALLEL' },
    signers: opts.signers.map((s) => ({ recipient_kind: 'SIGNER', witness_for_signer_id: null, copy_delivery: null, ...s })),
    sessions: opts.sessions ?? [],
    deliveries: opts.deliveries ?? [],
    fields: opts.fields ?? [],
    grants: [] as Row[],
    corrections: [] as Row[],
    bindings: [] as Row[],
    events: [] as Row[],
    acceptances: [{ tenant_id: T, signer_id: 'a' }] as Row[],
  };
  const match = (r: Row, w: Row = {}): boolean =>
    Object.entries(w).every(([k, v]) => {
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        const o = v as Row;
        if ('in' in o) return (o['in'] as unknown[]).includes(r[k]);
        if ('not' in o) return r[k] !== o['not'];
        return true;
      }
      return r[k] === v;
    });
  const table = (rows: Row[]) => ({
    findMany: async (a: { where?: Row } = {}) => rows.filter((r) => match(r, a.where)),
    count: async (a: { where?: Row } = {}) => rows.filter((r) => match(r, a.where)).length,
    updateMany: async (a: { where?: Row; data: Row }) => {
      const hit = rows.filter((r) => match(r, a.where));
      for (const r of hit) Object.assign(r, a.data);
      return { count: hit.length };
    },
    deleteMany: async (a: { where?: Row }) => {
      const keep = rows.filter((r) => !match(r, a.where));
      const n = rows.length - keep.length;
      rows.splice(0, rows.length, ...keep);
      return { count: n };
    },
    create: async (a: { data: Row }) => {
      rows.push({ ...a.data });
      return a.data;
    },
    update: async (a: { where: Row; data: Row }) => {
      const r = rows.find((x) => x['id'] === a.where['id'])!;
      Object.assign(r, a.data);
      return r;
    },
  });
  const tx = {
    signatureEnvelope: { findFirstOrThrow: async () => db.env },
    signer: table(db.signers),
    signingSession: table(db.sessions),
    notificationDelivery: table(db.deliveries),
    signatureField: table(db.fields),
    executedAccessGrant: table(db.grants),
    signRecipientCorrection: table(db.corrections),
    signRecipientBinding: table(db.bindings),
    signerDisclosureAcceptance: table(db.acceptances),
    envelopeDocument: { findMany: async () => [{ id: 'doc1' }] },
  };
  const deps = { appendEvent: async (_t: unknown, e: Record<string, unknown>) => void db.events.push(e) };
  const run = (operations: CorrectionInputOperation[]) => applyCorrection(tx, deps, { tenant_id: T, envelope_id: E, actor_ref: 'sender', operations });
  return { db, run };
}

const signer = (id: string, order: number, over: Row = {}): Row => ({ id, tenant_id: T, envelope_id: E, name: `N${id}`, email: `${id}@x.test`, status: 'PENDING', signing_order: order, ...over });

describe('applyCorrection — change', () => {
  it('an email change is a new person: their values, sessions, intents and acceptance go; a new intent is recorded; the correction and event carry hashes only', async () => {
    const { db, run } = fakeDb({
      signers: [signer('a', 1, { status: 'VIEWED' })],
      sessions: [{ id: 's1', tenant_id: T, envelope_id: E, signer_id: 'a', status: 'ACTIVE' }],
      deliveries: [{ id: 'd1', tenant_id: T, envelope_id: E, signer_id: 'a', notification_kind: 'SIGNATURE_REQUEST', status: 'SENT' }],
      fields: [
        { id: 'f1', tenant_id: T, signer_id: 'a', sender_filled: false, value: 'typed' },
        { id: 'f2', tenant_id: T, signer_id: 'a', sender_filled: true, value: 'sender' },
      ],
    });
    const out = await run([{ op: 'change', signer_id: 'a', name: 'Jane', email: 'jane@x.test' }]);
    expect(out).toMatchObject({ changed: 1, removed: 0, added: 0, removed_notices: [{ signer_id: 'a', name: 'Na', email: 'a@x.test' }] });
    expect(db.signers[0]).toMatchObject({ name: 'Jane', email: 'jane@x.test', status: 'PENDING', viewed_at: null, bound_user_id: null });
    expect(db.sessions[0]).toMatchObject({ status: 'REVOKED' });
    expect(db.fields.map((f) => f['value'])).toEqual([null, 'sender']);
    expect(db.acceptances).toHaveLength(0);
    expect(db.deliveries.filter((d) => d['status'] === 'PENDING')).toHaveLength(1);
    expect(db.corrections[0]).toMatchObject({ operation: 'CHANGED', from_name: 'Na', from_email: 'a@x.test', to_name: 'Jane', to_email: 'jane@x.test', corrected_by: 'sender' });
    const ev = db.events[0]!;
    expect(ev['event_type']).toBe(RECIPIENT_CORRECTED_EVENT);
    // SignatureEvent_actor_type_check allows SIGNER | SYSTEM | SERVICE; a sender action is SERVICE.
    expect(ev['actor_type']).toBe('SERVICE');
    expect(JSON.stringify(ev['payload'])).not.toContain('@x.test');
    expect(ev['payload']).toMatchObject({ email_changed: true, name_changed: true, revoked_session_ids: ['s1'] });
  });

  it('a name-only change renames, keeps the session and sends nothing', async () => {
    const { db, run } = fakeDb({ signers: [signer('a', 1)], sessions: [{ id: 's1', tenant_id: T, envelope_id: E, signer_id: 'a', status: 'ISSUED' }] });
    const out = await run([{ op: 'change', signer_id: 'a', name: 'Anna' }]);
    expect(out.removed_notices).toEqual([]);
    expect(db.sessions[0]).toMatchObject({ status: 'ISSUED' });
    expect(db.deliveries).toHaveLength(0);
    expect(db.signers[0]).toMatchObject({ name: 'Anna', email: 'a@x.test' });
  });

  it('a recipient who already signed cannot be changed (the shared rule, under the lock)', async () => {
    const { run } = fakeDb({ signers: [signer('a', 1, { status: 'SIGNED' }), signer('b', 2)] });
    await expect(run([{ op: 'change', signer_id: 'a', name: 'X' }])).rejects.toBeInstanceOf(CorrectionRefusedError);
  });
});

describe('applyCorrection — remove', () => {
  it('REMOVED, fields deleted, links revoked; SEQUENTIAL hands the turn to the next person', async () => {
    const { db, run } = fakeDb({
      routing: 'SEQUENTIAL',
      signers: [signer('a', 1), signer('b', 2)],
      sessions: [{ id: 's1', tenant_id: T, envelope_id: E, signer_id: 'a', status: 'ISSUED' }],
      deliveries: [{ id: 'd1', tenant_id: T, envelope_id: E, signer_id: 'a', notification_kind: 'SIGNATURE_REQUEST', status: 'SENT' }],
      fields: [{ id: 'f1', tenant_id: T, signer_id: 'a', sender_filled: false }],
    });
    const out = await run([{ op: 'remove', signer_id: 'a' }]);
    expect(out.removed_notices).toEqual([{ signer_id: 'a', name: 'Na', email: 'a@x.test' }]);
    expect(db.signers.find((s) => s['id'] === 'a')).toMatchObject({ status: 'REMOVED' });
    expect(db.fields).toHaveLength(0);
    expect(db.sessions[0]).toMatchObject({ status: 'REVOKED' });
    expect(db.events.map((e) => e['event_type'])).toEqual([RECIPIENT_REMOVED_EVENT]);
    // b now holds the turn and gets an invitation intent.
    expect(db.deliveries.filter((d) => d['signer_id'] === 'b' && d['status'] === 'PENDING')).toHaveLength(1);
  });

  it('a person never invited (later in a sequence) is not emailed about the removal', async () => {
    const { run } = fakeDb({ routing: 'SEQUENTIAL', signers: [signer('a', 1), signer('b', 2)] });
    expect((await run([{ op: 'remove', signer_id: 'b' }])).removed_notices).toEqual([]);
  });

  it('D-2 — a correction never completes the envelope', async () => {
    const { run } = fakeDb({ status: 'IN_PROGRESS', signers: [signer('a', 1, { status: 'SIGNED' }), signer('b', 2)] });
    await expect(run([{ op: 'remove', signer_id: 'b' }])).rejects.toMatchObject({ refusal: { reason: 'nothing_left_to_sign' } });
  });
});

describe('applyCorrection — add (A1)', () => {
  const sig = { envelope_document_id: 'doc1', field_type: 'SIGNATURE', page_number: 0, x: 10, y: 10, width: 120, height: 30, required: true };

  it('a new signer after every existing one, with the placed fields, invited when they may act (PARALLEL)', async () => {
    const { db, run } = fakeDb({ signers: [signer('a', 1)] });
    const out = await run([{ op: 'add', recipient: { name: 'Cee', email: 'c@x.test', fields: [sig, { ...sig, field_type: 'DATE_SIGNED' }] } }]);
    expect(out.added).toBe(1);
    const added = db.signers.find((s) => s['name'] === 'Cee')!;
    expect(added).toMatchObject({ signing_order: 2, status: 'PENDING', recipient_kind: 'SIGNER' });
    expect(db.fields.filter((f) => f['signer_id'] === added['id']).map((f) => f['field_type'])).toEqual(['SIGNATURE', 'DATE_SIGNED']);
    expect(db.events[0]).toMatchObject({ event_type: RECIPIENT_ADDED_EVENT, payload: { recipient_kind: 'SIGNER', fields: { SIGNATURE: 1, DATE_SIGNED: 1 } } });
    expect(db.deliveries.filter((d) => d['signer_id'] === added['id'] && d['status'] === 'PENDING')).toHaveLength(1);
  });

  it('SEQUENTIAL: an added signer waits for their turn (no invitation yet)', async () => {
    const { db, run } = fakeDb({ routing: 'SEQUENTIAL', signers: [signer('a', 1)], sessions: [{ id: 's1', tenant_id: T, envelope_id: E, signer_id: 'a', status: 'ISSUED' }] });
    await run([{ op: 'add', recipient: { name: 'Cee', email: 'c@x.test', fields: [sig] } }]);
    // a still holds the turn (live link): nobody new is invited yet.
    expect(db.deliveries).toHaveLength(0);
  });

  it('without a signature field, or a field on another document, refused', async () => {
    const { run } = fakeDb({ signers: [signer('a', 1)] });
    await expect(run([{ op: 'add', recipient: { name: 'Cee', email: 'c@x.test' } }])).rejects.toMatchObject({ refusal: { reason: 'added_signer_needs_signature' } });
    await expect(run([{ op: 'add', recipient: { name: 'Cee', email: 'c@x.test', fields: [{ ...sig, envelope_document_id: 'other' }] } }])).rejects.toMatchObject({ refusal: { reason: 'recipient_invalid' } });
  });

  it('an ON_SEND copy recipient gets a copy link, as at send', async () => {
    const { db, run } = fakeDb({ signers: [signer('a', 1)] });
    const out = await run([{ op: 'add', recipient: { name: 'Copy', email: 'cc@x.test', recipient_kind: 'RECEIVES_COPY', copy_delivery: 'ON_SEND' } }]);
    expect(out.copies).toHaveLength(1);
    expect(db.grants).toMatchObject([{ access_kind: 'COPY_VIEW' }]);
  });
});
