// LIST-MODEL-1 (Directive v1.0 LOCKED 2026-12-10) LM-2 — the ONE Agreements list model for the
// server (which filters and pages), Sign web and the Aramo Sign app (which only display).
// Pure TypeScript ESM, no dependency (type:client-shared).
//
// Four layers that COMBINE (§3.5): view AND status-set AND quick view AND search AND date AND
// sender AND folder.
//   1. View (web: left menu; app: top of the filter sheet) — all · drafts · in_progress ·
//      completed · deleted (a location) · a user folder (a location).
//   2. Status (pick several) — DRAFT · SENT · IN_PROGRESS · CORRECTING · COMPLETED · DECLINED ·
//      VOIDED · EXPIRED. CORRECTING is a live correction pause (SIGN-CORRECT-1 A2), not a status
//      column: it matches an open envelope whose `correcting` fact is true.
//   3. Quick view (pick one) — action_required · waiting_for_others · upcoming · expiring_soon ·
//      verification_failed.
//   4. Search (subject, document, recipient, sender, envelope id) · date (last activity by
//      default, L-5; sent date as an option) · sender (Business, read-all only; applied by the
//      server) · folder.
// The full state lives in the URL (§3.5) so links and the back button work.

import {
  awaitingYou,
  needsMe,
  selfSignNow,
  upcoming,
  waitingForOthers,
  type AgreementReceivedInput,
  type AgreementRow,
  type AgreementSentInput,
} from './agreements.js';
import { isExpiringSoon } from './envelope-lifecycle.js';

export const AGREEMENT_VIEWS = ['all', 'drafts', 'in_progress', 'completed', 'deleted'] as const;
export type AgreementView = (typeof AGREEMENT_VIEWS)[number];

export const AGREEMENT_STATUSES = ['DRAFT', 'SENT', 'IN_PROGRESS', 'CORRECTING', 'COMPLETED', 'DECLINED', 'VOIDED', 'EXPIRED'] as const;
export type AgreementStatus = (typeof AGREEMENT_STATUSES)[number];

export const QUICK_VIEWS = ['action_required', 'waiting_for_others', 'upcoming', 'expiring_soon', 'verification_failed'] as const;
export type QuickView = (typeof QUICK_VIEWS)[number];

// LM-5 — 'month' (this calendar month, UTC) for the Home "Completed this month" card (§3.9).
export const DATE_RANGES = ['30d', 'month', '6m', '12m', 'all'] as const;
export type DateRange = (typeof DATE_RANGES)[number];
export type DateBasis = 'activity' | 'sent';

export const PAGE_SIZES = [25, 50, 100] as const;
export type PageSize = (typeof PAGE_SIZES)[number];

/** The whole list state (also the URL state). */
export interface AgreementsQuery {
  readonly view: AgreementView;
  /** A user folder id; set, it is the location (view is ignored for the location). */
  readonly folder: string | null;
  readonly statuses: readonly AgreementStatus[];
  readonly quick: QuickView | null;
  readonly q: string;
  readonly date: DateRange;
  readonly dateBasis: DateBasis;
  /** 'any' (default), 'me', or a member id (Business read-all; the server applies it). */
  readonly sender: string;
  readonly pageSize: PageSize;
  readonly cursor: string | null;
}

/** "Last 6 months" by default (the prototype and DocuSign). */
export const DEFAULT_QUERY: AgreementsQuery = {
  view: 'all',
  folder: null,
  statuses: [],
  quick: null,
  q: '',
  date: '6m',
  dateBasis: 'activity',
  sender: 'any',
  pageSize: 25,
  cursor: null,
};

// ── Labels (L-2 "Agreements"; Aramo wording, DocuSign structure) ──────────────────

export const AGREEMENTS_TITLE = 'Agreements';

export const VIEW_LABEL: Readonly<Record<AgreementView, string>> = {
  all: 'All agreements',
  drafts: 'Drafts',
  in_progress: 'In progress',
  completed: 'Completed',
  deleted: 'Deleted',
};

export const STATUS_LABEL: Readonly<Record<AgreementStatus, string>> = {
  DRAFT: 'Draft',
  SENT: 'Sent',
  IN_PROGRESS: 'In progress',
  CORRECTING: 'Correcting',
  COMPLETED: 'Completed',
  DECLINED: 'Declined',
  VOIDED: 'Voided',
  EXPIRED: 'Expired',
};

export const QUICK_LABEL: Readonly<Record<QuickView, string>> = {
  action_required: 'Action required',
  waiting_for_others: 'Waiting for others',
  upcoming: 'Upcoming',
  expiring_soon: 'Expiring soon',
  verification_failed: 'Verification failed',
};

export const DATE_LABEL: Readonly<Record<DateRange, string>> = {
  '30d': 'Last 30 days',
  month: 'This month',
  '6m': 'Last 6 months',
  '12m': 'Last 12 months',
  all: 'All time',
};

export const FILTER_PANEL_COPY = {
  status: 'Status',
  statusHelp: 'Envelope status filter',
  quick: 'Quick views',
  quickHelp: 'Envelope quick view filter',
  date: 'Date',
  dateBasis: { activity: 'Last activity', sent: 'Sent date' } as Readonly<Record<DateBasis, string>>,
  sender: 'Sender',
  senderAny: 'Anyone',
  senderMe: 'Me',
  folders: 'Folders',
  filters: 'Filters',
  apply: 'Apply',
  cancel: 'Cancel',
  clearAll: 'Clear all',
  search: 'Search agreements',
  perPage: (n: number) => `${n} / page`,
} as const;

export const LIST_EMPTY: Readonly<Record<AgreementView | 'filtered', { title: string; body: string }>> = {
  all: { title: 'No agreements yet', body: 'Agreements you send or receive show up here.' },
  drafts: { title: 'No drafts', body: 'Envelopes you save for later show up here.' },
  in_progress: { title: 'Nothing in progress', body: 'Envelopes waiting for a signature show up here.' },
  completed: { title: 'Nothing completed yet', body: 'Envelopes everyone has signed show up here.' },
  deleted: { title: 'Nothing deleted', body: 'Envelopes you delete are kept here until they are restored or purged.' },
  filtered: { title: 'No matches', body: 'Try fewer filters or a longer time range.' },
};

// ── The facts a row carries beyond the merged list (all optional; the server sets them) ──

/** Extra row facts the query reads (from the server's agreements endpoint). */
export interface AgreementQueryFacts {
  readonly envelope_id?: string | null;
  /** The envelope's own end date (not the signing link). */
  readonly envelope_expires_at?: string | null;
  /** A live correction pause (SIGN-CORRECT-1 A2). */
  readonly correcting?: boolean | null;
  /** A recipient's access code, email / SMS code or ID check failed or locked. */
  readonly verification_failed?: boolean | null;
  readonly sender_id?: string | null;
  readonly sender_name?: string | null;
  readonly sender_email?: string | null;
  readonly document_titles?: readonly string[] | null;
  readonly folder_id?: string | null;
}

function facts(row: AgreementRow): AgreementQueryFacts {
  return row.kind === 'local-draft' ? {} : (row.item as AgreementQueryFacts);
}

const OPEN: ReadonlySet<string> = new Set(['SENT', 'IN_PROGRESS']);

// ── Layer rules ─────────────────────────────────────────────────────────────────

/** Layer 1 — the view's status group (locations — deleted, folder — are chosen by the server). */
export function matchesView(row: AgreementRow, view: AgreementView): boolean {
  switch (view) {
    case 'all':
    case 'deleted':
      return true;
    case 'drafts':
      return row.status === 'DRAFT' && row.kind !== 'received';
    case 'in_progress':
      return OPEN.has(row.status);
    case 'completed':
      return row.status === 'COMPLETED';
  }
}

/** Layer 2 — any of the picked statuses (none picked = every status). */
export function matchesStatuses(row: AgreementRow, statuses: readonly AgreementStatus[]): boolean {
  if (statuses.length === 0) return true;
  const correcting = OPEN.has(row.status) && facts(row).correcting === true;
  return statuses.some((s) => (s === 'CORRECTING' ? correcting : row.status === s));
}

/** Layer 3 — the quick view (computed facts, not statuses). */
export function matchesQuick(row: AgreementRow, quick: QuickView | null, now: Date = new Date()): boolean {
  if (quick === null) return true;
  switch (quick) {
    case 'action_required':
      return needsMe(row) || awaitingYou(row) || selfSignNow(row);
    case 'waiting_for_others':
      return waitingForOthers(row);
    case 'upcoming':
      return upcoming(row);
    case 'expiring_soon': {
      const end = facts(row).envelope_expires_at;
      return OPEN.has(row.status) && typeof end === 'string' && isExpiringSoon(new Date(end), now);
    }
    case 'verification_failed':
      return OPEN.has(row.status) && facts(row).verification_failed === true;
  }
}

/** Layer 4 — search: subject, document names, recipients, sender, envelope id (full or short). */
export function matchesQuery(row: AgreementRow, text: string): boolean {
  const q = text.trim().toLowerCase();
  if (q === '') return true;
  const f = facts(row);
  const hay: string[] = [row.subject];
  if (row.kind === 'sent') for (const r of row.item.recipients) hay.push(r.name, r.email ?? '');
  if (row.kind === 'received') hay.push(row.item.from ?? '');
  for (const t of f.document_titles ?? []) hay.push(t);
  hay.push(f.sender_name ?? '', f.sender_email ?? '');
  // An envelope id: the full id, or its first 8+ characters (the short id the pages show).
  const id = (f.envelope_id ?? (row.kind === 'sent' ? row.envelopeId : '')).toLowerCase();
  if (id !== '' && q.length >= 8 && /^[0-9a-f-]+$/.test(q) && id.startsWith(q)) return true;
  return hay.some((h) => h.toLowerCase().includes(q));
}

const RANGE_DAYS: Readonly<Record<Exclude<DateRange, 'month'>, number | null>> = { '30d': 30, '6m': 183, '12m': 366, all: null };

/** Layer 4 — date: last activity (default) or sent date within the range. */
export function matchesDate(row: AgreementRow, range: DateRange, basis: DateBasis, now: Date = new Date()): boolean {
  const from = range === 'month' ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) : RANGE_DAYS[range] === null ? null : now.getTime() - (RANGE_DAYS[range] as number) * 86_400_000;
  if (from === null) return true;
  const at = basis === 'sent' && row.kind !== 'local-draft' ? (row.item as { sent_at?: string | null }).sent_at ?? null : row.activityAt;
  if (at === null || at === undefined) return basis !== 'sent';
  const t = Date.parse(at);
  return Number.isNaN(t) || t >= from;
}

/** Every layer together (sender and location are applied by the server before this). */
export function matchesAgreementsQuery(row: AgreementRow, query: AgreementsQuery, now: Date = new Date()): boolean {
  return (
    matchesView(row, query.folder !== null ? 'all' : query.view) &&
    matchesStatuses(row, query.statuses) &&
    matchesQuick(row, query.quick, now) &&
    matchesQuery(row, query.q) &&
    matchesDate(row, query.date, query.dateBasis, now)
  );
}

/** Newest activity first; ties by key so pages never shift. */
export function sortForList<T extends AgreementRow>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => (a.activityAt < b.activityAt ? 1 : a.activityAt > b.activityAt ? -1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The view counts shown in the menu (each with every other layer applied, as DocuSign does). */
export function viewCounts(rows: readonly AgreementRow[], query: AgreementsQuery, now: Date = new Date()): Record<Exclude<AgreementView, 'deleted'>, number> {
  const rest = { ...query, folder: null };
  const n = (view: AgreementView) => rows.filter((r) => matchesAgreementsQuery(r, { ...rest, view }, now)).length;
  return { all: n('all'), drafts: n('drafts'), in_progress: n('in_progress'), completed: n('completed') };
}

// ── Paging (opaque cursor: the offset of the next page) ──────────────────────────

export function encodeListCursor(offset: number): string {
  return `o${offset.toString(36)}`;
}

export function decodeListCursor(cursor: string | null | undefined): number {
  if (typeof cursor !== 'string' || !/^o[0-9a-z]{1,9}$/.test(cursor)) return 0;
  const n = parseInt(cursor.slice(1), 36);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** One page of the sorted, filtered rows and the cursor of the next page (or null). */
export function pageOf<T>(rows: readonly T[], pageSize: number, cursor: string | null): { items: T[]; next_cursor: string | null; total: number } {
  const start = Math.min(decodeListCursor(cursor), rows.length);
  const end = Math.min(start + pageSize, rows.length);
  return { items: rows.slice(start, end), next_cursor: end < rows.length ? encodeListCursor(end) : null, total: rows.length };
}

// ── URL state (§3.5) — the same parameters on web, in the app and at the server ───

type ParamsLike = { get(name: string): string | null };

function oneOf<T extends string>(v: string | null, all: readonly T[], fallback: T): T {
  return v !== null && (all as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** Old `?tab=` links (WEB-AGREEMENTS-1 and its A1) map onto the new layers. */
function legacyTab(tab: string | null): Partial<AgreementsQuery> {
  switch (tab) {
    case 'needs_me':
      return { quick: 'action_required' };
    case 'upcoming':
      return { quick: 'upcoming' };
    case 'waiting':
      return { quick: 'waiting_for_others' };
    case 'drafts':
      return { view: 'drafts' };
    case 'done':
    case 'completed':
      return { view: 'completed' };
    case 'voided':
      return { statuses: ['VOIDED'] };
    case 'declined_expired':
    case 'declined':
    case 'expired':
    case 'follow_up':
      return { statuses: ['DECLINED', 'EXPIRED'] };
    default:
      return {};
  }
}

/** The query in a URL / query string (unknown values fall back to the defaults). */
export function parseAgreementsQuery(p: ParamsLike): AgreementsQuery {
  const statuses = (p.get('status') ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s): s is AgreementStatus => (AGREEMENT_STATUSES as readonly string[]).includes(s));
  const size = Number(p.get('size'));
  const base: AgreementsQuery = {
    view: oneOf(p.get('view'), AGREEMENT_VIEWS, 'all'),
    folder: p.get('folder') !== null && p.get('folder') !== '' ? (p.get('folder') as string) : null,
    statuses: [...new Set(statuses)],
    quick: p.get('quick') !== null ? oneOf(p.get('quick'), QUICK_VIEWS, 'action_required') : null,
    q: (p.get('q') ?? '').slice(0, 200),
    date: oneOf(p.get('date'), DATE_RANGES, DEFAULT_QUERY.date),
    dateBasis: p.get('basis') === 'sent' ? 'sent' : 'activity',
    sender: p.get('sender') !== null && p.get('sender') !== '' ? (p.get('sender') as string) : 'any',
    pageSize: (PAGE_SIZES as readonly number[]).includes(size) ? (size as PageSize) : DEFAULT_QUERY.pageSize,
    cursor: p.get('cursor'),
  };
  if (p.get('quick') !== null && !(QUICK_VIEWS as readonly string[]).includes(p.get('quick') as string)) return { ...base, quick: null };
  return p.get('view') === null && p.get('tab') !== null ? { ...base, ...legacyTab(p.get('tab')) } : base;
}

/** The query as URL parameters — defaults are left out, so links stay short. */
export function agreementsQueryParams(q: AgreementsQuery): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (q.view !== 'all') out.push(['view', q.view]);
  if (q.folder !== null) out.push(['folder', q.folder]);
  if (q.statuses.length > 0) out.push(['status', q.statuses.join(',')]);
  if (q.quick !== null) out.push(['quick', q.quick]);
  if (q.q.trim() !== '') out.push(['q', q.q.trim()]);
  if (q.date !== DEFAULT_QUERY.date) out.push(['date', q.date]);
  if (q.dateBasis !== 'activity') out.push(['basis', q.dateBasis]);
  if (q.sender !== 'any') out.push(['sender', q.sender]);
  if (q.pageSize !== DEFAULT_QUERY.pageSize) out.push(['size', String(q.pageSize)]);
  if (q.cursor !== null) out.push(['cursor', q.cursor]);
  return out;
}

/** The active filters as removable chips (§3.5), in the order they read. */
export function activeFilterChips(q: AgreementsQuery, names: { readonly senderName?: string | null } = {}): Array<{ readonly key: string; readonly label: string; readonly clear: Partial<AgreementsQuery> }> {
  const chips: Array<{ key: string; label: string; clear: Partial<AgreementsQuery> }> = [];
  if (q.statuses.length > 0) chips.push({ key: 'status', label: `Status: ${q.statuses.map((s) => STATUS_LABEL[s]).join(', ')}`, clear: { statuses: [] } });
  if (q.quick !== null) chips.push({ key: 'quick', label: QUICK_LABEL[q.quick], clear: { quick: null } });
  if (q.date !== 'all') chips.push({ key: 'date', label: `Date: ${DATE_LABEL[q.date]}`, clear: { date: 'all' } });
  if (q.sender !== 'any') chips.push({ key: 'sender', label: q.sender === 'me' ? 'Sender: Me' : `Sender: ${names.senderName ?? 'a member'}`, clear: { sender: 'any' } });
  if (q.q.trim() !== '') chips.push({ key: 'q', label: `“${q.q.trim()}”`, clear: { q: '' } });
  return chips;
}

/** "Clear all" keeps the location (view / folder) and resets every filter. */
export function clearFilters(q: AgreementsQuery): AgreementsQuery {
  return { ...DEFAULT_QUERY, view: q.view, folder: q.folder, pageSize: q.pageSize, date: 'all' };
}

/** The statuses that can exist in a view (the Status filter offers only these, §3.2). */
export function statusesForView(view: AgreementView): readonly AgreementStatus[] {
  switch (view) {
    case 'drafts':
      return ['DRAFT'];
    case 'in_progress':
      return ['SENT', 'IN_PROGRESS', 'CORRECTING'];
    case 'completed':
      return ['COMPLETED'];
    default:
      return AGREEMENT_STATUSES;
  }
}

// ── LM-3 / LM-4 — what web and the app read from the server's page ────────────────

/** One row of GET /v1/sign/sender/agreements (the server's merged, filtered, paged list). */
export interface AgreementsPageItem<S = unknown, R = unknown> {
  readonly kind: 'sent' | 'received';
  readonly key: string;
  readonly subject: string;
  readonly status: string;
  readonly activity_at: string;
  readonly item: S | R | null;
}

/** The server's rows as list rows, in the server's order (the clients never re-sort or filter). */
export function rowsFromAgreementsPage<S extends AgreementSentInput, R extends AgreementReceivedInput>(items: readonly AgreementsPageItem<S, R>[]): AgreementRow<S, R>[] {
  const rows: AgreementRow<S, R>[] = [];
  for (const i of items) {
    if (i.item === null) continue;
    if (i.kind === 'sent') {
      const e = i.item as S;
      rows.push({ kind: 'sent', key: i.key, envelopeId: e.id, subject: i.subject, status: e.status, activityAt: i.activity_at, item: e });
    } else {
      const r = i.item as R;
      rows.push({ kind: 'received', key: i.key, inboxItemId: r.id, subject: i.subject, status: r.envelope_status, activityAt: i.activity_at, item: r });
    }
  }
  return rows;
}

/**
 * The ONE highlighted menu entry (§3.1 highlight rule: exactly one, the most specific). A folder
 * wins over a view; Deleted, Drafts, In progress and Completed win over "Agreements".
 */
export function menuEntryOf(q: Pick<AgreementsQuery, 'view' | 'folder'>): { readonly kind: 'folder'; readonly id: string } | { readonly kind: 'view'; readonly view: AgreementView } {
  return q.folder !== null ? { kind: 'folder', id: q.folder } : { kind: 'view', view: q.view };
}

/** The list address of a view (the menu links; defaults left out). */
export function viewParams(view: AgreementView): string {
  return view === 'all' ? '' : `?view=${view}`;
}

/** The optional columns (web, §3.7). Name is always shown. */
export const LIST_COLUMNS = ['status', 'last_change', 'folder'] as const;
export type ListColumn = (typeof LIST_COLUMNS)[number];
export const LIST_COLUMN_LABEL: Readonly<Record<ListColumn, string>> = { status: 'Status', last_change: 'Last change', folder: 'Folder' };

/** "From: …" on a received row, "To: …" on a sent one (§3.7 Name column). */
export function partyLine(row: AgreementRow): string {
  if (row.kind === 'received') return `From: ${row.item.from ?? 'An Aramo Sign sender'}`;
  if (row.kind === 'sent') {
    const names = row.item.recipients.map((r) => r.name).filter((n) => n.trim() !== '');
    return names.length === 0 ? 'To: no recipients yet' : `To: ${names.join(', ')}`;
  }
  return 'Not sent yet';
}

/** The page position, e.g. "26–50 of 112". */
export function pageRangeLabel(offset: number, shown: number, total: number): string {
  if (total === 0 || shown === 0) return `0 of ${total}`;
  return `${offset + 1}–${offset + shown} of ${total}`;
}

// ── LM-5 — Home / Dashboard cards (§3.9): one place for the words, the list each opens and
// the count. The count is the list's own rule over the same rows, so a card never disagrees
// with the list it opens. ──────────────────────────────────────────────────────────────

export const HOME_CARDS = ['needs_signature', 'awaiting', 'drafts', 'completed_month', 'declined_expired'] as const;
export type HomeCardKey = (typeof HOME_CARDS)[number];
/** The card targets plus the Expiring soon "See all" link. */
export type HomeTargetKey = HomeCardKey | 'expiring_soon';

export const HOME_CARD: Readonly<Record<HomeTargetKey, { readonly label: string; readonly sub: string; readonly zero: string; readonly query: Partial<AgreementsQuery> }>> = {
  needs_signature: { label: 'Needs your signature', sub: 'waiting for you', zero: 'You’re all caught up', query: { quick: 'action_required' } },
  awaiting: { label: 'Awaiting signatures', sub: 'envelopes in progress', zero: 'Nothing here', query: { quick: 'waiting_for_others' } },
  drafts: { label: 'Drafts to finish', sub: 'drafts', zero: 'Nothing here', query: { view: 'drafts' } },
  completed_month: { label: 'Completed this month', sub: 'fully executed', zero: 'Nothing here', query: { view: 'completed', date: 'month' } },
  declined_expired: { label: 'Declined or expired', sub: 'need a follow-up', zero: 'Nothing here', query: { statuses: ['DECLINED', 'EXPIRED'] } },
  expiring_soon: { label: 'Expiring soon', sub: 'in the next 3 days', zero: 'Nothing here', query: { quick: 'expiring_soon' } },
};

/** The list a card opens: its own layers over every date unless the card names one. */
export function homeCardQuery(key: HomeTargetKey): AgreementsQuery {
  return { ...DEFAULT_QUERY, date: 'all', ...HOME_CARD[key].query };
}

/** The card's list address as URL parameters (web: `?…`; app: the Agreements route `query`). */
export function homeCardParams(key: HomeTargetKey): string {
  return toQueryString(agreementsQueryParams(homeCardQuery(key)));
}

/** Every card's count by the list rule (the server's GET …/agreements/home; offline, the app). */
export function homeCardCounts(rows: readonly AgreementRow[], now: Date = new Date()): Record<HomeTargetKey, number> {
  const out = {} as Record<HomeTargetKey, number>;
  for (const key of [...HOME_CARDS, 'expiring_soon'] as const) {
    const q = homeCardQuery(key);
    out[key] = rows.filter((r) => matchesAgreementsQuery(r, q, now)).length;
  }
  return out;
}

/** The words under a card's number: the sub-text, or the zero text so the layout never shifts. */
export function homeCardSub(key: HomeTargetKey, count: number): string {
  return count === 0 ? HOME_CARD[key].zero : HOME_CARD[key].sub;
}

// Query strings without URLSearchParams (the app's JavaScript engine need not provide it).

/** "a=1&b=x%2Cy" from pairs. */
export function toQueryString(pairs: ReadonlyArray<readonly [string, string]>): string {
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

/** A query string ("?a=1&b=2" or "a=1") read like URLSearchParams.get. */
export function readQueryString(qs: string): { get(name: string): string | null } {
  const map = new Map<string, string>();
  for (const part of qs.replace(/^\?/, '').split('&')) {
    if (part === '') continue;
    const i = part.indexOf('=');
    const dec = (x: string) => {
      try {
        return decodeURIComponent(x.replace(/\+/g, ' '));
      } catch {
        return x;
      }
    };
    const k = dec(i < 0 ? part : part.slice(0, i));
    if (!map.has(k)) map.set(k, dec(i < 0 ? '' : part.slice(i + 1)));
  }
  return { get: (name) => map.get(name) ?? null };
}
