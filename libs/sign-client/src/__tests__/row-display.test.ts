// LIST-STATUS-1 (LOCKED b05aee7e) L-5 — the one row / envelope-page / Inbox display rule.
// Runs under vitest and mobile Jest (globals only).
import {
  AGREEMENT_STATUSES,
  STATUS_LABEL,
  agreementRowDisplay,
  envelopeStatusDisplay,
  inboxItemLine,
  mergeAgreements,
  type AgreementReceivedInput,
  type AgreementRow,
  type AgreementSentInput,
} from '../index.js';

const ENVELOPE_STATUSES = ['DRAFT', 'SENT', 'IN_PROGRESS', 'COMPLETED', 'DECLINED', 'VOIDED', 'EXPIRED'] as const;

const sent = (status: string, over: Partial<AgreementSentInput> & { correcting?: boolean } = {}): AgreementSentInput => ({
  id: `s-${status}`,
  subject: 'Sent',
  status,
  created_at: '2026-11-01T00:00:00Z',
  last_activity_at: '2026-11-20T00:00:00Z',
  recipients: [
    { name: 'Raju', status: status === 'COMPLETED' ? 'SIGNED' : status === 'DECLINED' ? 'DECLINED' : 'PENDING', recipient_kind: 'SIGNER' },
    { name: 'Copy', status: 'PENDING', recipient_kind: 'RECEIVES_COPY' },
  ],
  ...over,
});
const recv = (envelope_status: string, over: Partial<AgreementReceivedInput> & { correcting?: boolean } = {}): AgreementReceivedInput => ({
  id: `r-${envelope_status}`,
  subject: 'Received',
  envelope_status,
  my_status: 'PENDING',
  can_sign: false,
  from: 'Deepika',
  ...over,
});
const sentRow = (status: string, over: Parameters<typeof sent>[1] = {}): AgreementRow => mergeAgreements([sent(status, over)], null)[0]!;
const recvRow = (status: string, over: Parameters<typeof recv>[1] = {}): AgreementRow => mergeAgreements([], { other: [recv(status, over)] })[0]!;

/** Every row kind × status × needs-you × correcting the lists can hold. */
function matrix(): AgreementRow[] {
  const rows: AgreementRow[] = [mergeAgreements([], null, [{ localId: 'l', envelopeId: null, subject: 'Local', updatedAt: '2026-11-20T00:00:00Z' }])[0]!];
  for (const s of ENVELOPE_STATUSES) {
    for (const awaiting_you of [false, true]) for (const correcting of [false, true]) rows.push(sentRow(s, { awaiting_you, correcting }));
    for (const can_sign of [false, true])
      for (const my_status of ['PENDING', 'SIGNED', 'DECLINED', 'upcoming'])
        for (const from of ['Deepika', null]) rows.push(recvRow(s, { can_sign, my_status, from, correcting: can_sign }));
  }
  return rows;
}

describe('agreementRowDisplay — the parity matrix', () => {
  const rows = matrix();

  it('the label is always the envelope status (Correcting included) and its shared label', () => {
    for (const r of rows) {
      const d = agreementRowDisplay(r);
      expect((AGREEMENT_STATUSES as readonly string[]).includes(d.status)).toBe(true);
      expect(d.label).toBe(STATUS_LABEL[d.status as keyof typeof STATUS_LABEL]);
    }
  });

  it('the detail never equals the label and never starts with it', () => {
    for (const r of rows) {
      const d = agreementRowDisplay(r);
      if (d.detail === null) continue;
      expect(d.detail).not.toBe(d.label);
      expect(d.detail.toLowerCase().startsWith(d.label.toLowerCase())).toBe(false);
    }
  });

  it('one answer per row: the same input gives the same display', () => {
    for (const r of rows) expect(agreementRowDisplay(r)).toEqual(agreementRowDisplay(r));
  });
});

describe('agreementRowDisplay — the copy (L-1 table)', () => {
  const d = (r: AgreementRow) => agreementRowDisplay(r);

  it('drafts', () => {
    expect(d(mergeAgreements([], null, [{ localId: 'l', envelopeId: null, subject: 'x', updatedAt: '2026-11-20T00:00:00Z' }])[0]!)).toMatchObject({ label: 'Draft', detail: 'Not sent · saved on this phone' });
    expect(d(sentRow('DRAFT'))).toMatchObject({ label: 'Draft', detail: 'Not sent' });
  });

  it('open envelopes I sent: status label + who it waits for; copy recipients are not counted', () => {
    expect(d(sentRow('SENT'))).toMatchObject({ label: 'Sent', detail: 'Waiting for others · 0 of 1 signed', needsYou: false });
    expect(d(sentRow('IN_PROGRESS', { awaiting_you: true }))).toMatchObject({ label: 'In progress', detail: 'Waiting for you · 0 of 1 signed', needsYou: true });
    expect(d(sentRow('IN_PROGRESS', { correcting: true }))).toMatchObject({ status: 'CORRECTING', label: 'Correcting', detail: 'Waiting for others · 0 of 1 signed' });
  });

  it('Correcting shows only on an open envelope', () => {
    expect(d(sentRow('COMPLETED', { correcting: true })).label).toBe('Completed');
  });

  it('finished envelopes I sent', () => {
    expect(d(sentRow('COMPLETED'))).toMatchObject({ label: 'Completed', detail: 'Signed by Raju' });
    const two = sent('COMPLETED', { recipients: [{ name: 'A', status: 'SIGNED' }, { name: 'B', status: 'SIGNED' }] });
    expect(d(mergeAgreements([two], null)[0]!)).toMatchObject({ detail: 'All 2 signed' });
    expect(d(sentRow('DECLINED'))).toMatchObject({ label: 'Declined', detail: 'Raju declined' });
    expect(d(mergeAgreements([sent('DECLINED', { recipients: [] })], null)[0]!).detail).toBe('A signer declined');
    expect(d(sentRow('VOIDED'))).toMatchObject({ label: 'Voided', detail: null });
    expect(d(sentRow('EXPIRED'))).toMatchObject({ label: 'Expired', detail: null });
  });

  it('received: the user’s own part, else who it is from', () => {
    expect(d(recvRow('IN_PROGRESS', { can_sign: true }))).toMatchObject({ label: 'In progress', detail: 'Needs your signature · from Deepika', needsYou: true });
    expect(d(recvRow('SENT', { my_status: 'upcoming' }))).toMatchObject({ label: 'Sent', detail: 'Not your turn yet · from Deepika' });
    expect(d(recvRow('IN_PROGRESS', { my_status: 'SIGNED' }))).toMatchObject({ detail: 'You signed · waiting for others' });
    expect(d(recvRow('DECLINED', { my_status: 'DECLINED' }))).toMatchObject({ label: 'Declined', detail: 'You declined' });
    expect(d(recvRow('COMPLETED', { my_status: 'SIGNED' }))).toMatchObject({ label: 'Completed', detail: 'From Deepika' });
    expect(d(recvRow('EXPIRED', { from: null }))).toMatchObject({ label: 'Expired', detail: null });
  });
});

describe('envelopeStatusDisplay — the envelope page (L-6a, SIGN-CORRECT-1 A2)', () => {
  const time = (iso: string) => `T(${iso})`;

  it('a live pause: Correcting + who + until', () => {
    expect(envelopeStatusDisplay({ status: 'IN_PROGRESS', correction: { paused_by_name: 'Deepika', until: '2026-12-11T01:29:00Z' } }, time)).toEqual({
      status: 'CORRECTING',
      label: 'Correcting',
      correctionNotice: 'Correcting · by Deepika · signing paused until T(2026-12-11T01:29:00Z)',
    });
  });

  it('a name the server does not have', () => {
    expect(envelopeStatusDisplay({ status: 'SENT', correction: { paused_by_name: null, until: 'x' } }, time).correctionNotice).toBe('Correcting · by a sender · signing paused until T(x)');
  });

  it('no pause (null or absent), or a finished envelope: its own status, no notice', () => {
    expect(envelopeStatusDisplay({ status: 'IN_PROGRESS', correction: null }, time)).toEqual({ status: 'IN_PROGRESS', label: 'In progress', correctionNotice: null });
    expect(envelopeStatusDisplay({ status: 'SENT' }, time).label).toBe('Sent');
    expect(envelopeStatusDisplay({ status: 'COMPLETED', correction: { until: 'x' } }, time)).toEqual({ status: 'COMPLETED', label: 'Completed', correctionNotice: null });
  });
});

describe('inboxItemLine — the web Inbox status column (A-4)', () => {
  const date = (iso: string | null | undefined) => `D(${iso ?? '-'})`;
  const i = (over: Partial<AgreementReceivedInput> & { expires_at?: string | null } = {}) => ({ ...recv('SENT'), ...over });

  it('the same words as before, from the shared lib', () => {
    expect(inboxItemLine(i({ expires_at: 'e' }), { sign: true, download: false }, date)).toBe('Sign by D(e)');
    expect(inboxItemLine(i({ my_status: 'upcoming' }), { sign: false, download: false }, date)).toBe('Not your turn yet');
    expect(inboxItemLine(i({ envelope_status: 'COMPLETED', completed_at: 'c' }), { sign: false, download: true }, date)).toBe('Completed D(c)');
    expect(inboxItemLine(i({ envelope_status: 'IN_PROGRESS', my_status: 'SIGNED' }), { sign: false, download: false }, date)).toBe('You signed · waiting for others');
    expect(inboxItemLine(i(), { sign: false, download: false }, date)).toBe('In progress');
  });
});
