// Runs under vitest and mobile Jest (globals only).

import { allSigningRecipientsSigned, currentTurnOf, isCopyRecipient, isSigningRecipient, planCorrection, remindableSigners, signingRecipients, type CorrectionRow } from '../index.js';

// SIGN-CORRECT-1 (LOCKED 6cb97ccd) — the one correction rule (server under the lock; both clients).

const row = (id: string, order: number, over: Partial<CorrectionRow> = {}): CorrectionRow => ({ id, name: `N${id}`, email: `${id}@x.test`, status: 'PENDING', signing_order: order, recipient_kind: 'SIGNER', ...over });
const SENT = { status: 'SENT', envelope_mode: 'STANDARD' };

describe('a REMOVED recipient is in no signing, turn, reminder or completion rule', () => {
  const rows = [
    { id: 'a', status: 'SIGNED', signing_order: 1, recipient_kind: 'SIGNER' },
    { id: 'b', status: 'REMOVED', signing_order: 2, recipient_kind: 'SIGNER' },
    { id: 'c', status: 'PENDING', signing_order: 3, recipient_kind: 'SIGNER' },
    { id: 'd', status: 'REMOVED', signing_order: 4, recipient_kind: 'RECEIVES_COPY' },
  ];
  it('not a signing or copy recipient; the turn skips it; reminders skip it', () => {
    expect(signingRecipients(rows).map((r) => r.id)).toEqual(['a', 'c']);
    expect(isSigningRecipient(rows[1]!)).toBe(false);
    expect(isCopyRecipient(rows[3]!)).toBe(false);
    expect(currentTurnOf(rows)?.id).toBe('c');
    expect(remindableSigners({ status: 'IN_PROGRESS', routing_mode: 'SEQUENTIAL' }, rows).map((r) => r.id)).toEqual(['c']);
  });
  it('completion ignores it', () => {
    expect(allSigningRecipientsSigned([rows[0]!, rows[1]!])).toBe(true);
    expect(allSigningRecipientsSigned(rows)).toBe(false);
  });
});

describe('planCorrection', () => {
  it('change a pending recipient: name and email', () => {
    const out = planCorrection(SENT, [row('a', 1)], [{ op: 'change', signer_id: 'a', name: ' Jane  Doe ', email: 'jane@x.test' }]);
    expect(out).toEqual({ plan: { changed: [{ signer_id: 'a', name: 'Jane Doe', email: 'jane@x.test' }], removed: [], added: [] } });
  });

  it('a recipient who signed or declined cannot be changed or removed', () => {
    for (const status of ['SIGNED', 'DECLINED']) {
      expect(planCorrection(SENT, [row('a', 1, { status }), row('b', 2)], [{ op: 'remove', signer_id: 'a' }])).toEqual({ refusal: { reason: 'recipient_has_acted', signer_id: 'a', index: 0 } });
    }
    expect('plan' in planCorrection(SENT, [row('a', 1, { status: 'VIEWED' }), row('b', 2)], [{ op: 'remove', signer_id: 'a' }])).toBe(true);
  });

  it('only an open, non-self envelope', () => {
    for (const status of ['DRAFT', 'COMPLETED', 'VOIDED', 'DECLINED', 'EXPIRED']) {
      expect(planCorrection({ status }, [row('a', 1)], [{ op: 'change', signer_id: 'a', name: 'X' }])).toEqual({ refusal: { reason: 'envelope_not_correctable' } });
    }
    expect(planCorrection({ status: 'SENT', envelope_mode: 'SELF' }, [row('a', 1)], [{ op: 'change', signer_id: 'a', name: 'X' }])).toEqual({ refusal: { reason: 'self_sign_envelope' } });
  });

  it('an unchanged value, an unknown or removed id, a repeated id, and no operations are refused', () => {
    expect(planCorrection(SENT, [row('a', 1)], [{ op: 'change', signer_id: 'a', name: 'Na', email: 'A@X.TEST' }])).toEqual({ refusal: { reason: 'no_changes', signer_id: 'a', index: 0 } });
    expect(planCorrection(SENT, [row('a', 1, { status: 'REMOVED' })], [{ op: 'change', signer_id: 'a', name: 'X' }])).toMatchObject({ refusal: { reason: 'recipient_not_found' } });
    expect(planCorrection(SENT, [row('a', 1), row('b', 2)], [{ op: 'remove', signer_id: 'a' }, { op: 'change', signer_id: 'a', name: 'Y' }])).toMatchObject({ refusal: { reason: 'recipient_invalid', index: 1 } });
    expect(planCorrection(SENT, [row('a', 1)], [])).toEqual({ refusal: { reason: 'no_changes' } });
  });

  it('invalid name or email; an in-person signer may have no email', () => {
    expect(planCorrection(SENT, [row('a', 1)], [{ op: 'change', signer_id: 'a', email: 'nope' }])).toMatchObject({ refusal: { reason: 'recipient_invalid' } });
    expect(planCorrection(SENT, [row('a', 1)], [{ op: 'change', signer_id: 'a', name: '   ' }])).toMatchObject({ refusal: { reason: 'recipient_invalid' } });
    expect('plan' in planCorrection(SENT, [row('a', 1, { recipient_kind: 'IN_PERSON_SIGNER' })], [{ op: 'change', signer_id: 'a', email: null, name: 'Host' }])).toBe(true);
  });

  it('at least one signing recipient remains; duplicates and limits refused', () => {
    expect(planCorrection(SENT, [row('a', 1)], [{ op: 'remove', signer_id: 'a' }])).toEqual({ refusal: { reason: 'no_signing_recipient' } });
    expect(planCorrection(SENT, [row('a', 1), row('b', 2)], [{ op: 'change', signer_id: 'b', email: 'a@x.test' }])).toEqual({ refusal: { reason: 'duplicate_email' } });
    const ten = Array.from({ length: 10 }, (_, i) => row(`s${i}`, i + 1));
    expect(planCorrection(SENT, ten, [{ op: 'add', recipient: { name: 'Eleven', email: 'e@x.test', fields: [{ field_type: 'SIGNATURE' }] } }])).toEqual({ refusal: { reason: 'too_many_recipients' } });
  });

  it('added recipients go after every existing one, in order; a copy recipient never counts as a signer', () => {
    const out = planCorrection(SENT, [row('a', 1, { status: 'SIGNED' }), row('b', 2)], [
      { op: 'add', recipient: { name: 'Cee', email: 'c@x.test', fields: [{ field_type: 'SIGNATURE' }] } },
      { op: 'add', recipient: { name: 'Copy', email: 'cc@x.test', recipient_kind: 'RECEIVES_COPY' } },
    ]);
    expect(out).toMatchObject({ plan: { added: [{ name: 'Cee', signing_order: 3, recipient_kind: 'SIGNER' }, { name: 'Copy', signing_order: 4, recipient_kind: 'RECEIVES_COPY' }] } });
  });

  it('removing a principal removes its witness; a witness is added only for a remaining signer without one', () => {
    const rows = [row('a', 1), row('w', 2, { recipient_kind: 'WITNESS', witness_for_signer_id: 'a' }), row('b', 3)];
    expect(planCorrection(SENT, rows, [{ op: 'remove', signer_id: 'a' }])).toEqual({ plan: { changed: [], removed: ['a', 'w'], added: [] } });
    expect(planCorrection(SENT, rows, [{ op: 'add', recipient: { name: 'W2', email: 'w2@x.test', recipient_kind: 'WITNESS', witness_for_signer_id: 'a', fields: [{ field_type: 'SIGNATURE' }] } }])).toMatchObject({ refusal: { reason: 'witness_invalid' } });
    expect('plan' in planCorrection(SENT, rows, [{ op: 'add', recipient: { name: 'W3', email: 'w3@x.test', recipient_kind: 'WITNESS', witness_for_signer_id: 'b', fields: [{ field_type: 'SIGNATURE' }] } }])).toBe(true);
  });

  it('A1 — an added signer needs a signature field; a copy recipient has no fields', () => {
    expect(planCorrection(SENT, [row('a', 1)], [{ op: 'add', recipient: { name: 'B', email: 'b@x.test' } }])).toEqual({ refusal: { reason: 'added_signer_needs_signature', index: 0 } });
    expect(planCorrection(SENT, [row('a', 1)], [{ op: 'add', recipient: { name: 'B', email: 'b@x.test', fields: [{ field_type: 'DATE' }] } }])).toMatchObject({ refusal: { reason: 'added_signer_needs_signature' } });
    expect(planCorrection(SENT, [row('a', 1)], [{ op: 'add', recipient: { name: 'C', email: 'c@x.test', recipient_kind: 'RECEIVES_COPY', fields: [{ field_type: 'SIGNATURE' }] } }])).toMatchObject({ refusal: { reason: 'copy_recipient_has_fields' } });
    expect('plan' in planCorrection(SENT, [row('a', 1)], [{ op: 'add', recipient: { name: 'C', email: 'c@x.test', recipient_kind: 'RECEIVES_COPY' } }])).toBe(true);
  });

  it('D-2 — a correction never leaves only signed recipients (it would complete the envelope)', () => {
    expect(planCorrection({ status: 'IN_PROGRESS' }, [row('a', 1, { status: 'SIGNED' }), row('b', 2)], [{ op: 'remove', signer_id: 'b' }])).toEqual({ refusal: { reason: 'nothing_left_to_sign' } });
  });
});
