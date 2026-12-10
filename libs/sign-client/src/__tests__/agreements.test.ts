// WEB-AGREEMENTS-1 WA-1 — the ONE Agreements list rule (web + app). Runs under vitest and mobile
// Jest (globals only).
import {
  CHIP_FILTERS,
  FILTER_LABEL,
  countFor,
  filterAgreements,
  filterFromLegacyTab,
  isUpcomingItem,
  matchesFilter,
  mergeAgreements,
  agreementRowDisplay,
  type AgreementReceivedInput,
  type AgreementSentInput,
} from '../index.js';
// LIST-STATUS-1 A-2 — internal to the lib (the Status sort; Inbox words), not for screens.
import { pillFor, receivedStatusText } from '../lib/agreements.js';

const NOW = Date.parse('2026-11-30T00:00:00Z');
const sent = (id: string, status: string, over: Partial<AgreementSentInput> = {}): AgreementSentInput => ({
  id,
  subject: `Sent ${id}`,
  status,
  created_at: '2026-11-01T00:00:00Z',
  last_activity_at: '2026-11-20T00:00:00Z',
  recipients: [{ name: 'Raju Kumar', email: 'raju@example.com', status: status === 'COMPLETED' ? 'SIGNED' : 'PENDING', recipient_kind: 'SIGNER' }],
  ...over,
});
const recv = (id: string, envelope_status: string, over: Partial<AgreementReceivedInput> = {}): AgreementReceivedInput => ({
  id,
  subject: `Received ${id}`,
  envelope_status,
  my_status: 'PENDING',
  can_sign: false,
  from: 'Acme',
  sent_at: '2026-11-10T00:00:00Z',
  ...over,
});

describe('Agreements list rule (web ≡ app)', () => {
  const rows = mergeAgreements(
    [sent('s1', 'COMPLETED'), sent('s2', 'SENT'), sent('s3', 'DRAFT'), sent('s4', 'VOIDED'), sent('s5', 'DECLINED')],
    {
      waiting: [recv('r1', 'SENT', { can_sign: true }), recv('r2', 'SENT', { my_status: 'upcoming' })],
      completed: [recv('r3', 'COMPLETED', { my_status: 'SIGNED' })],
      other: [recv('r4', 'EXPIRED'), recv('r1', 'SENT', { can_sign: true })],
    },
  );

  it('merges sent and received (an item in two inbox lists once) and labels the chips', () => {
    expect(rows).toHaveLength(9);
    expect(CHIP_FILTERS.map((f) => FILTER_LABEL[f])).toEqual(['All', 'Needs me', 'Upcoming', 'Waiting for others', 'Drafts', 'Completed']);
  });

  it('Completed = every finished envelope, sent and received (COMPLETED, DECLINED, VOIDED, EXPIRED)', () => {
    const done = rows.filter((r) => matchesFilter(r, 'done')).map((r) => r.key).sort();
    expect(done).toEqual(['r:r3', 'r:r4', 's:s1', 's:s4', 's:s5']);
    expect(countFor(rows, 'done')).toBe(5);
  });

  it('Needs me, Upcoming, Waiting and Drafts', () => {
    expect(rows.filter((r) => matchesFilter(r, 'needs_me')).map((r) => r.key)).toEqual(['r:r1']);
    expect(rows.filter((r) => matchesFilter(r, 'upcoming')).map((r) => r.key)).toEqual(['r:r2']);
    expect(rows.filter((r) => matchesFilter(r, 'waiting')).map((r) => r.key)).toEqual(['s:s2']);
    expect(rows.filter((r) => matchesFilter(r, 'drafts')).map((r) => r.key)).toEqual(['s:s3']);
    expect(pillFor(rows.find((r) => r.key === 'r:r1')!)).toBe('NEEDS_ME');
  });

  it('one Upcoming rule: a later turn the user cannot sign yet', () => {
    expect(isUpcomingItem({ can_sign: false, my_status: 'upcoming' })).toBe(true);
    expect(isUpcomingItem({ can_sign: true, my_status: 'upcoming' })).toBe(false);
  });

  it('search matches the subject and a sent envelope\'s recipients (name or email)', () => {
    expect(filterAgreements(rows, 'all', 'raju', 'all', NOW).every((r) => r.kind === 'sent')).toBe(true);
    expect(filterAgreements(rows, 'all', 'RAJU@example', 'all', NOW)).toHaveLength(5);
    expect(filterAgreements(rows, 'all', 'received r3', 'all', NOW).map((r) => r.key)).toEqual(['r:r3']);
    // A received row never matches on other recipients (§4.6): it has none.
    expect(filterAgreements(rows, 'all', 'acme', 'all', NOW)).toEqual([]);
  });

  it('the row display (LIST-STATUS-1): label = envelope status, detail never repeats it', () => {
    const d = (k: string) => agreementRowDisplay(rows.find((r) => r.key === k)!);
    expect(d('s:s1')).toMatchObject({ label: 'Completed', detail: 'Signed by Raju Kumar' });
    expect(d('r:r1')).toMatchObject({ label: 'Sent', detail: 'Needs your signature · from Acme', needsYou: true });
  });

  it('old web ?tab= links map to the shared filters', () => {
    expect(filterFromLegacyTab('completed')).toBe('done');
    // UAT Ap-506 — the old declined / expired / follow-up tabs open "Declined or expired".
    for (const t of ['declined', 'expired', 'follow_up', 'declined_expired']) expect(filterFromLegacyTab(t)).toBe('declined_expired');
    expect(filterFromLegacyTab('waiting')).toBe('waiting');
    expect(filterFromLegacyTab('drafts')).toBe('drafts');
    expect(filterFromLegacyTab('voided')).toBe('voided');
    expect(filterFromLegacyTab('needs_me')).toBe('needs_me');
    expect(filterFromLegacyTab(null)).toBe('all');
    expect(filterFromLegacyTab('nonsense')).toBe('all');
  });
});

// UAT 2026-12-09 — "Waiting for me → Other" showed raw statuses ("in_progress", "sent").
describe('receivedStatusText', () => {
  it('says a received item’s own status in words', () => {
    expect(receivedStatusText({ envelope_status: 'IN_PROGRESS', my_status: 'SIGNED' })).toBe('You signed · waiting for others');
    expect(receivedStatusText({ envelope_status: 'VOIDED', my_status: 'PENDING' })).toBe('Voided');
    expect(receivedStatusText({ envelope_status: 'DECLINED', my_status: 'DECLINED' })).toBe('You declined');
    expect(receivedStatusText({ envelope_status: 'DECLINED', my_status: 'PENDING' })).toBe('Declined');
    expect(receivedStatusText({ envelope_status: 'EXPIRED', my_status: 'PENDING' })).toBe('Expired');
    expect(receivedStatusText({ envelope_status: 'COMPLETED', my_status: 'SIGNED' })).toBe('Completed');
    expect(receivedStatusText({ envelope_status: 'SENT', my_status: 'PENDING' })).toBeNull();
  });
});

// UAT Ap-506 (PO 2026-12-09, option a) — "Declined or expired" is its own filter (not a chip).
describe('declined_expired filter', () => {
  it('holds DECLINED and EXPIRED only; Completed still holds every finished envelope', () => {
    const row = (status: string) => ({ status }) as never;
    expect(matchesFilter(row('DECLINED'), 'declined_expired')).toBe(true);
    expect(matchesFilter(row('EXPIRED'), 'declined_expired')).toBe(true);
    for (const st of ['COMPLETED', 'VOIDED', 'SENT', 'DRAFT']) expect(matchesFilter(row(st), 'declined_expired')).toBe(false);
    expect(matchesFilter(row('DECLINED'), 'done')).toBe(true);
  });
});
