// LIST-MODEL-1 (LOCKED 2026-12-10) LM-2 — the one Agreements list model. Runs under vitest and
// mobile Jest (globals only).
import {
  DEFAULT_QUERY,
  HOME_CARDS,
  activeFilterChips,
  homeCardCounts,
  homeCardParams,
  homeCardQuery,
  homeCardSub,
  readQueryString,
  toQueryString,
  agreementsQueryParams,
  clearFilters,
  decodeListCursor,
  matchesAgreementsQuery,
  menuEntryOf,
  mergeAgreements,
  pageOf,
  pageRangeLabel,
  partyLine,
  rowsFromAgreementsPage,
  viewParams,
  parseAgreementsQuery,
  sortForList,
  statusesForView,
  viewCounts,
  type AgreementRow,
  type AgreementsQuery,
} from '../index.js';

const NOW = new Date('2026-12-10T15:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const inHours = (n: number) => new Date(NOW.getTime() + n * 3_600_000).toISOString();

type Sent = Parameters<typeof mergeAgreements>[0][number];
const sent = (id: string, status: string, over: Record<string, unknown> = {}): Sent =>
  ({
    id,
    subject: `Sent ${id}`,
    status,
    created_at: daysAgo(10),
    sent_at: status === 'DRAFT' ? null : daysAgo(9),
    last_activity_at: daysAgo(2),
    recipients: [{ name: 'Raju Kumar', email: 'raju@example.com', status: 'PENDING', recipient_kind: 'SIGNER' }],
    envelope_id: id,
    ...over,
  }) as unknown as Sent;
const recv = (id: string, envelope_status: string, over: Record<string, unknown> = {}) => ({
  id,
  subject: `Received ${id}`,
  envelope_status,
  my_status: 'PENDING',
  can_sign: false,
  from: 'Northwind',
  sent_at: daysAgo(5),
  ...over,
});

const ROWS: AgreementRow[] = mergeAgreements(
  [
    sent('d0000001-0000-0000-0000-000000000001', 'DRAFT'),
    sent('a0000002-0000-0000-0000-000000000002', 'IN_PROGRESS', { envelope_expires_at: inHours(30), document_titles: ['Lease.pdf'] }),
    sent('a0000003-0000-0000-0000-000000000003', 'SENT', { correcting: true }),
    sent('a0000004-0000-0000-0000-000000000004', 'SENT', { verification_failed: true }),
    sent('c0000005-0000-0000-0000-000000000005', 'COMPLETED'),
    sent('e0000006-0000-0000-0000-000000000006', 'DECLINED'),
    sent('e0000007-0000-0000-0000-000000000007', 'EXPIRED'),
    sent('v0000008-0000-0000-0000-000000000008', 'VOIDED'),
  ],
  { waiting: [recv('r1', 'SENT', { can_sign: true, envelope_expires_at: inHours(90) })], completed: [recv('r2', 'COMPLETED')], other: [recv('r3', 'IN_PROGRESS', { my_status: 'upcoming' })] },
);

const q = (over: Partial<AgreementsQuery> = {}): AgreementsQuery => ({ ...DEFAULT_QUERY, date: 'all', ...over });
const keys = (query: AgreementsQuery) => ROWS.filter((r) => matchesAgreementsQuery(r, query, NOW)).map((r) => r.key).sort();

describe('layer 1 — views', () => {
  it('drafts, in progress, completed are status groups; all is everything', () => {
    expect(keys(q({ view: 'drafts' }))).toEqual(['s:d0000001-0000-0000-0000-000000000001']);
    expect(keys(q({ view: 'completed' }))).toEqual(['r:r2', 's:c0000005-0000-0000-0000-000000000005']);
    expect(keys(q({ view: 'in_progress' }))).toHaveLength(5);
    expect(keys(q())).toHaveLength(ROWS.length);
  });
});

describe('layer 2 — status (pick several)', () => {
  it('Declined + Expired is the old "Declined or expired" (Ap-506)', () => {
    expect(keys(q({ statuses: ['DECLINED', 'EXPIRED'] }))).toEqual(['s:e0000006-0000-0000-0000-000000000006', 's:e0000007-0000-0000-0000-000000000007']);
  });
  it('Correcting is a live correction pause on an open envelope (SIGN-CORRECT-1 A2)', () => {
    expect(keys(q({ statuses: ['CORRECTING'] }))).toEqual(['s:a0000003-0000-0000-0000-000000000003']);
  });
  it('the filter offers only statuses possible in the view', () => {
    expect(statusesForView('in_progress')).toEqual(['SENT', 'IN_PROGRESS', 'CORRECTING']);
    expect(statusesForView('completed')).toEqual(['COMPLETED']);
  });
});

describe('layer 3 — quick views', () => {
  it('action required, upcoming, expiring soon, verification failed', () => {
    expect(keys(q({ quick: 'action_required' }))).toEqual(['r:r1']);
    expect(keys(q({ quick: 'upcoming' }))).toEqual(['r:r3']);
    expect(keys(q({ quick: 'expiring_soon' }))).toEqual(['s:a0000002-0000-0000-0000-000000000002']);
    expect(keys(q({ quick: 'verification_failed' }))).toEqual(['s:a0000004-0000-0000-0000-000000000004']);
  });
});

describe('layer 4 — search and date', () => {
  it('search covers subject, document name, recipient, sender and the envelope id (8+ characters)', () => {
    expect(keys(q({ q: 'lease' }))).toEqual(['s:a0000002-0000-0000-0000-000000000002']);
    expect(keys(q({ q: 'raju@' })).length).toBe(8);
    expect(keys(q({ q: 'northwind' })).length).toBe(3);
    expect(keys(q({ q: 'c0000005' }))).toEqual(['s:c0000005-0000-0000-0000-000000000005']);
  });
  it('date by last activity (default) or by sent date', () => {
    expect(keys(q({ date: '30d' })).length).toBe(ROWS.length);
    const old = mergeAgreements([sent('o1', 'COMPLETED', { created_at: daysAgo(401), last_activity_at: daysAgo(400), sent_at: daysAgo(400) })], {});
    expect(old.filter((r) => matchesAgreementsQuery(r, q({ date: '12m' }), NOW))).toHaveLength(0);
  });
});

describe('layers combine', () => {
  it('In progress AND Expiring soon AND a search', () => {
    expect(keys(q({ view: 'in_progress', quick: 'expiring_soon', q: 'lease' }))).toEqual(['s:a0000002-0000-0000-0000-000000000002']);
    expect(keys(q({ view: 'completed', quick: 'expiring_soon' }))).toEqual([]);
  });
  it('view counts apply every other layer', () => {
    expect(viewCounts(ROWS, q({ q: 'received' }), NOW)).toEqual({ all: 3, drafts: 0, in_progress: 2, completed: 1 });
  });
});

describe('URL state', () => {
  const params = (s: string) => new URLSearchParams(s);
  it('round-trips; defaults are left out', () => {
    const query: AgreementsQuery = { ...DEFAULT_QUERY, view: 'in_progress', statuses: ['DECLINED', 'EXPIRED'], quick: 'expiring_soon', q: 'lease', date: '30d' };
    const back = parseAgreementsQuery(params(new URLSearchParams(agreementsQueryParams(query)).toString()));
    expect(back).toEqual(query);
    expect(agreementsQueryParams(DEFAULT_QUERY)).toEqual([]);
  });
  it('old ?tab= links land on the new layers', () => {
    expect(parseAgreementsQuery(params('tab=needs_me')).quick).toBe('action_required');
    expect(parseAgreementsQuery(params('tab=waiting')).quick).toBe('waiting_for_others');
    expect(parseAgreementsQuery(params('tab=drafts')).view).toBe('drafts');
    expect(parseAgreementsQuery(params('tab=done')).view).toBe('completed');
    expect(parseAgreementsQuery(params('tab=declined_expired')).statuses).toEqual(['DECLINED', 'EXPIRED']);
    expect(parseAgreementsQuery(params('tab=follow_up')).statuses).toEqual(['DECLINED', 'EXPIRED']);
    expect(parseAgreementsQuery(params('tab=voided')).statuses).toEqual(['VOIDED']);
  });
  it('unknown values fall back to the defaults', () => {
    const p = parseAgreementsQuery(params('view=nope&status=BOGUS,completed&quick=nope&size=7&date=1y'));
    expect(p).toMatchObject({ view: 'all', statuses: ['COMPLETED'], quick: null, pageSize: 25, date: '6m' });
  });
});

describe('chips and clear all', () => {
  it('lists the active filters; Clear all keeps the location', () => {
    const query = q({ view: 'completed', statuses: ['DECLINED'], quick: 'upcoming', q: 'nda', date: '30d' });
    expect(activeFilterChips(query).map((c) => c.label)).toEqual(['Status: Declined', 'Upcoming', 'Date: Last 30 days', '“nda”']);
    expect(clearFilters(query)).toEqual({ ...DEFAULT_QUERY, view: 'completed', date: 'all' });
  });
});

describe('paging', () => {
  it('pages the sorted rows with an opaque cursor', () => {
    const rows = sortForList(ROWS);
    const p1 = pageOf(rows, 4, null);
    expect(p1.items).toHaveLength(4);
    expect(p1.total).toBe(ROWS.length);
    const p2 = pageOf(rows, 4, p1.next_cursor);
    const p3 = pageOf(rows, 4, p2.next_cursor);
    expect([...p1.items, ...p2.items, ...p3.items].map((r) => r.key)).toEqual(rows.map((r) => r.key));
    expect(p3.next_cursor).toBeNull();
    expect(decodeListCursor('garbage')).toBe(0);
  });
});

describe('LM-3 — what the web list reads from the server page', () => {
  it('rebuilds the server rows in the server order, skipping a row without its item', () => {
    const [a, b] = [ROWS.find((r) => r.kind === 'received')!, ROWS.find((r) => r.kind === 'sent')!];
    const page = [
      { kind: 'received' as const, key: a.key, subject: a.subject, status: a.status, activity_at: '2026-12-09T00:00:00.000Z', item: a.item },
      { kind: 'sent' as const, key: b.key, subject: b.subject, status: b.status, activity_at: '2026-12-08T00:00:00.000Z', item: b.item },
      { kind: 'sent' as const, key: 's:x', subject: 'x', status: 'DRAFT', activity_at: '2026-12-01T00:00:00.000Z', item: null },
    ];
    const rows = rowsFromAgreementsPage(page as never);
    expect(rows.map((r) => [r.kind, r.key, r.activityAt])).toEqual([
      ['received', a.key, '2026-12-09T00:00:00.000Z'],
      ['sent', b.key, '2026-12-08T00:00:00.000Z'],
    ]);
  });

  it('exactly one menu entry is highlighted: a folder wins, then the view', () => {
    expect(menuEntryOf({ view: 'deleted', folder: null })).toEqual({ kind: 'view', view: 'deleted' });
    expect(menuEntryOf({ view: 'completed', folder: 'f-1' })).toEqual({ kind: 'folder', id: 'f-1' });
    expect(viewParams('all')).toBe('');
    expect(viewParams('in_progress')).toBe('?view=in_progress');
  });

  it('From / To line, page range and a named sender chip', () => {
    expect(partyLine(ROWS.find((r) => r.kind === 'received')!)).toBe('From: Northwind');
    expect(partyLine(ROWS.find((r) => r.kind === 'sent')!)).toBe('To: Raju Kumar');
    expect(pageRangeLabel(25, 25, 112)).toBe('26–50 of 112');
    expect(pageRangeLabel(0, 0, 0)).toBe('0 of 0');
    expect(activeFilterChips(q({ sender: 'u-2' }), { senderName: 'Anu' }).map((c) => c.label)).toEqual(['Sender: Anu']);
  });
});

describe('LM-5 — Home / Dashboard cards (§3.9)', () => {
  it('five cards in order, each opening its list (every date unless the card names one)', () => {
    expect(HOME_CARDS).toEqual(['needs_signature', 'awaiting', 'drafts', 'completed_month', 'declined_expired']);
    expect(homeCardParams('needs_signature')).toBe('quick=action_required&date=all');
    expect(homeCardParams('drafts')).toBe('view=drafts&date=all');
    expect(homeCardParams('completed_month')).toBe('view=completed&date=month');
    expect(homeCardParams('declined_expired')).toBe('status=DECLINED%2CEXPIRED&date=all');
    expect(homeCardParams('expiring_soon')).toBe('quick=expiring_soon&date=all');
    // The address parses back to the same list.
    expect(parseAgreementsQuery(readQueryString(homeCardParams('declined_expired')))).toEqual(homeCardQuery('declined_expired'));
  });

  it('counts are the list rule over the same rows', () => {
    const c = homeCardCounts(ROWS, NOW);
    for (const k of [...HOME_CARDS, 'expiring_soon'] as const) expect(c[k]).toBe(ROWS.filter((r) => matchesAgreementsQuery(r, homeCardQuery(k), NOW)).length);
    expect(c).toMatchObject({ needs_signature: 1, drafts: 1, declined_expired: 2, expiring_soon: 1 });
  });

  it('a zero card still shows, with "Nothing here" (needs-your-signature: "You’re all caught up")', () => {
    expect(homeCardSub('needs_signature', 0)).toBe('You’re all caught up');
    expect(homeCardSub('awaiting', 0)).toBe('Nothing here');
    expect(homeCardSub('awaiting', 3)).toBe('envelopes in progress');
  });

  it('"This month" starts on the 1st (UTC)', () => {
    const at = (iso: string) => mergeAgreements([sent('m1', 'COMPLETED', { created_at: iso, sent_at: iso, last_activity_at: iso })], {});
    expect(at('2026-12-01T00:00:00.000Z').filter((r) => matchesAgreementsQuery(r, q({ date: 'month' }), NOW))).toHaveLength(1);
    expect(at('2026-11-30T23:59:59.000Z').filter((r) => matchesAgreementsQuery(r, q({ date: 'month' }), NOW))).toHaveLength(0);
  });

  it('query strings without URLSearchParams', () => {
    expect(toQueryString([['status', 'DECLINED,EXPIRED'], ['q', 'a b']])).toBe('status=DECLINED%2CEXPIRED&q=a%20b');
    const p = readQueryString('?status=DECLINED%2CEXPIRED&q=a+b&x');
    expect([p.get('status'), p.get('q'), p.get('x'), p.get('none')]).toEqual(['DECLINED,EXPIRED', 'a b', '', null]);
  });
});
