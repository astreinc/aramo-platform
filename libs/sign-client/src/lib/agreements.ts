// WEB-AGREEMENTS-1 (Aramo-Sign-Web-Agreements-1-Directive-v1_0-LOCKED) WA-1 — the ONE Agreements
// list rule for Sign web and the Aramo Sign app (PO 2026-11-21 "one rule, one place, all UIs";
// PO 2026-11-30 "App model on both"). Moved from the app's agreementsModel (handoff §2A, §4.2;
// M-A4 §3; directive §7 C-12). Pure TypeScript ESM, no dependency (type:client-shared): the
// inputs are structural, so each client passes its own row types and keeps them.
//
// Merges the sender list (GET /v1/sign/sender/envelopes) with the recipient inbox
// (GET /v1/sign/inbox) and any drafts the client keeps locally into one list, then filters it
// into All · Needs me · Upcoming · Waiting for others · Drafts · Completed, and by last activity.
//
//   All      — every row
//   Needs me — received items the server says the user can sign now (`can_sign`); W2
//              discovered items exactly like added ones
//   Upcoming — W2 (A3.2): received items whose turn is later (`my_status` 'upcoming');
//              never Needs me
//   Waiting  — every other open envelope: sent ones in SENT / IN_PROGRESS unless the
//              server says only the user's own signature remains (`awaiting_you`: the
//              row reads "Waiting for you" and offers Sign), and received ones still open
//              where the user has not finished their part. W2 R-8: a received row the
//              user signed counts here only when the server says the user also sent that
//              envelope (`i_am_sender`); otherwise it stays in the received history (All)
//   Drafts   — the user's DRAFT envelopes (server drafts + local drafts not yet synced)
//   Completed ('done') — the end states COMPLETED · DECLINED · VOIDED · EXPIRED (sent and
//              received), labelled "Completed" (M-A4 §3.1)
//
// All 7 statuses render (SENT included). Sorting is latest activity first. Search matches the
// subject and, for a sent envelope, its recipients' names and emails (WA-1). The last-activity
// range (M-A4 §3.2) is applied over the rows already loaded: the server's `days` filters by
// creation date.
import { SIGNABLE_ENVELOPE_STATUSES, TERMINAL_ENVELOPE_STATUSES } from './envelope-lifecycle.js';
import { listSignRoute, type ListSignRow } from './list-sign-route.js';

const END_STATUSES: ReadonlySet<string> = new Set(TERMINAL_ENVELOPE_STATUSES);
const OPEN_STATUSES: ReadonlySet<string> = new Set(SIGNABLE_ENVELOPE_STATUSES);

/** A sent envelope (one row of GET /v1/sign/sender/envelopes `items`) — the fields the rule reads. */
export interface AgreementSentInput {
  readonly id: string;
  readonly subject: string;
  readonly status: string;
  readonly created_at: string;
  readonly sent_at?: string | null;
  readonly completed_at?: string | null;
  readonly last_activity_at?: string | null;
  readonly awaiting_you?: boolean | null;
  readonly my_inbox_item_id?: string | null;
  readonly can_self_sign_now?: boolean | null;
  readonly recipients: ReadonlyArray<{
    readonly name: string;
    readonly email?: string | null;
    readonly status: string;
    readonly recipient_kind?: string | null;
  }>;
}

/** A received item (one item of GET /v1/sign/inbox) — recipient facts only (§4.6). */
export interface AgreementReceivedInput {
  /** A binding id or (W2) an opaque discovered-item handle; passed back unchanged. */
  readonly id: string;
  readonly subject: string;
  readonly envelope_status: string;
  readonly my_status: string;
  readonly can_sign: boolean;
  readonly i_am_sender?: boolean | null;
  readonly from?: string | null;
  readonly sent_at?: string | null;
  readonly completed_at?: string | null;
  readonly signed_at?: string | null;
}

/** GET /v1/sign/inbox — its three lists (an item may repeat across them; it is listed once). */
export interface AgreementInboxInput<R extends AgreementReceivedInput = AgreementReceivedInput> {
  readonly waiting?: readonly R[] | null;
  readonly completed?: readonly R[] | null;
  readonly other?: readonly R[] | null;
}

/** A draft a client keeps locally (the app's Send flow); listed until it has a server envelope. */
export interface AgreementLocalDraftInput {
  readonly localId: string;
  readonly envelopeId: string | null;
  readonly subject: string;
  readonly updatedAt: string;
}

export type AgreementRow<S extends AgreementSentInput = AgreementSentInput, R extends AgreementReceivedInput = AgreementReceivedInput> =
  | {
      readonly kind: 'sent';
      readonly key: string;
      readonly envelopeId: string;
      readonly subject: string;
      readonly status: S['status'];
      readonly activityAt: string;
      readonly item: S;
    }
  | {
      readonly kind: 'received';
      readonly key: string;
      /** A binding id or (W2) an opaque discovered-item handle; passed back unchanged. */
      readonly inboxItemId: string;
      readonly subject: string;
      readonly status: R['envelope_status'];
      readonly activityAt: string;
      readonly item: R;
    }
  | {
      readonly kind: 'local-draft';
      readonly key: string;
      readonly localDraftId: string;
      readonly subject: string;
      readonly status: 'DRAFT';
      readonly activityAt: string;
    };

/** The status filter (a superset of the app's navigation filter; mapped at the screen). */
// UAT Ap-506 (PO 2026-12-09, option a; amends WEB-AGREEMENTS-1 WA-3) — 'declined_expired', the
// dashboard's "Declined or expired" card: DECLINED or EXPIRED only. Like Voided/Canceled it is a
// filter-sheet entry, not a chip; 'done' (Completed) still holds every finished envelope.
export type ListFilter = 'all' | 'needs_me' | 'upcoming' | 'waiting' | 'drafts' | 'done' | 'voided' | 'declined_expired';
/** Last activity range, applied over the loaded rows (M-A4 §3.2). */
export type ListRange = '30d' | '6m' | '12m' | 'all';

export const FILTERS: readonly ListFilter[] = ['all', 'needs_me', 'upcoming', 'waiting', 'drafts', 'done', 'voided', 'declined_expired'];

/** The status chips (the Voided/Canceled filter is in the filter sheet only, M-A12 W1-D.2). */
export const CHIP_FILTERS: readonly ListFilter[] = FILTERS.filter((f) => f !== 'voided' && f !== 'declined_expired');

/** Chip labels (handoff §2A "Status chips"). */
export const FILTER_LABEL: Record<ListFilter, string> = {
  all: 'All',
  needs_me: 'Needs me',
  upcoming: 'Upcoming',
  waiting: 'Waiting for others',
  drafts: 'Drafts',
  done: 'Completed',
  voided: 'Voided/Canceled',
  declined_expired: 'Declined or expired',
};

/** The filter name in the header row and the filter sheet. */
export const FILTER_HEADING: Record<ListFilter, string> = {
  ...FILTER_LABEL,
  all: 'All agreements',
};

export const RANGES: readonly ListRange[] = ['30d', '6m', '12m', 'all'];

export const RANGE_LABEL: Record<ListRange, string> = {
  '30d': 'Last 30 days',
  '6m': 'Last 6 months',
  '12m': 'Last 12 months',
  all: 'All time',
};

/** Days back from now per range (the prototype's cut-offs); null = no limit. */
const RANGE_DAYS: Record<ListRange, number | null> = {
  '30d': 30,
  '6m': 183,
  '12m': 366,
  all: null,
};

/** The list opens on "Last 6 months" (the prototype). */
export const DEFAULT_RANGE: ListRange = '6m';

export function asListFilter(v: unknown): ListFilter | undefined {
  return typeof v === 'string' && (FILTERS as readonly string[]).includes(v) ? (v as ListFilter) : undefined;
}

export function asListRange(v: unknown): ListRange | undefined {
  return typeof v === 'string' && (RANGES as readonly string[]).includes(v) ? (v as ListRange) : undefined;
}

/** Header row text: "{filter} · {range}" (e.g. "All agreements · Last 6 months"). */
export function listHeading(filter: ListFilter, range: ListRange): string {
  return `${FILTER_HEADING[filter]} · ${RANGE_LABEL[range]}`;
}

/** Whether the row's last activity falls inside the range. */
export function inRange(row: AgreementRow, range: ListRange, now: number = Date.now()): boolean {
  const days = RANGE_DAYS[range];
  if (days === null) return true;
  const t = Date.parse(row.activityAt);
  return Number.isNaN(t) || t >= now - days * 86_400_000;
}

export const EMPTY_STATE: Record<ListFilter | 'search' | 'range', { title: string; body: string }> = {
  all: { title: 'No agreements yet', body: 'Agreements you send or receive show up here.' },
  needs_me: { title: 'You’re all caught up', body: 'Nothing needs your signature right now.' },
  upcoming: { title: 'Nothing upcoming', body: 'Envelopes you sign later in the order show up here.' },
  waiting: { title: 'Nothing waiting on others', body: 'Envelopes you send show up here until everyone signs.' },
  drafts: { title: 'No drafts', body: 'Envelopes you save for later show up here.' },
  done: { title: 'Nothing finished yet', body: 'Completed, declined and expired envelopes show up here.' },
  voided: { title: 'Nothing voided', body: 'Envelopes that were voided or canceled show up here.' },
  declined_expired: { title: 'Nothing declined or expired', body: 'Envelopes a signer declined or that expired before everyone signed show up here.' },
  search: { title: 'No matches', body: 'Try a different search.' },
  range: { title: 'Nothing here', body: 'Try another status or a longer time range.' },
};

function latest(...isos: (string | null | undefined)[]): string {
  let best = '';
  for (const v of isos) if (v && v > best) best = v;
  return best || new Date(0).toISOString();
}

function inboxItems<R extends AgreementReceivedInput>(inbox: AgreementInboxInput<R> | null | undefined): R[] {
  if (!inbox) return [];
  const seen = new Set<string>();
  const out: R[] = [];
  for (const i of [...(inbox.waiting ?? []), ...(inbox.completed ?? []), ...(inbox.other ?? [])]) {
    if (seen.has(i.id)) continue;
    seen.add(i.id);
    out.push(i);
  }
  return out;
}

/** Interleave sent, received and local-only drafts into one list, newest activity first. */
export function mergeAgreements<S extends AgreementSentInput, R extends AgreementReceivedInput>(
  sent: readonly S[] | null | undefined,
  inbox: AgreementInboxInput<R> | null | undefined,
  localDrafts: readonly AgreementLocalDraftInput[] = [],
): AgreementRow<S, R>[] {
  const rows: AgreementRow<S, R>[] = [];
  for (const e of sent ?? []) {
    rows.push({
      kind: 'sent',
      key: `s:${e.id}`,
      envelopeId: e.id,
      subject: e.subject,
      status: e.status,
      activityAt: latest(e.last_activity_at, e.completed_at, e.sent_at, e.created_at),
      item: e,
    });
  }
  for (const i of inboxItems(inbox)) {
    rows.push({
      kind: 'received',
      key: `r:${i.id}`,
      inboxItemId: i.id,
      subject: i.subject,
      status: i.envelope_status,
      activityAt: latest(i.completed_at, i.signed_at, i.sent_at),
      item: i,
    });
  }
  for (const d of localDrafts) {
    // A draft that already has a server envelope is listed from the server.
    if (d.envelopeId !== null) continue;
    rows.push({
      kind: 'local-draft',
      key: `l:${d.localId}`,
      localDraftId: d.localId,
      subject: d.subject,
      status: 'DRAFT',
      activityAt: d.updatedAt,
    });
  }
  return rows.sort((a, b) => (a.activityAt < b.activityAt ? 1 : a.activityAt > b.activityAt ? -1 : 0));
}

export function needsMe(row: AgreementRow): boolean {
  return row.kind === 'received' && row.item.can_sign;
}

/** W2 (A3.2) — a received item whose turn is later: "Upcoming", never Needs me. The ONE rule. */
export function isUpcomingItem(i: Pick<AgreementReceivedInput, 'can_sign' | 'my_status'>): boolean {
  return !i.can_sign && i.my_status === 'upcoming';
}

export function upcoming(row: AgreementRow): boolean {
  return row.kind === 'received' && isUpcomingItem(row.item);
}

/** W2 (A3.5) — a sent row the server says waits only for the user's own signature. */
export function awaitingYou(row: AgreementRow): boolean {
  return row.kind === 'sent' && row.item.awaiting_you === true && OPEN_STATUSES.has(row.status);
}

/**
 * M-A12 W1-A.4 — the server says the caller is a recipient bound to them with can_sign
 * (`can_self_sign_now`): "Sign now" opens a SELF session on the sender envelope.
 */
export function selfSignNow(row: AgreementRow): boolean {
  // LIST-SELF-SIGN-1 — the shared rule (web ≡ app): a self-sign session comes first.
  return row.kind === 'sent' && listSignRoute({ ...(row.item as ListSignRow), status: row.status }) === 'self';
}

/**
 * W2 — the inbox item id to sign a sent row that is waiting for the user: the server's
 * `my_inbox_item_id` (a binding id or a discovered-item handle), or null (open Needs me).
 */
export function inboxItemToSign(row: AgreementRow): string | null {
  // LIST-SELF-SIGN-1 — the shared rule; the server sets my_inbox_item_id and awaiting_you together.
  if (row.kind !== 'sent' || !awaitingYou(row)) return null;
  return listSignRoute({ ...(row.item as ListSignRow), status: row.status }) === 'inbox' ? (row.item.my_inbox_item_id ?? null) : null;
}

export function waitingForOthers(row: AgreementRow): boolean {
  if (!OPEN_STATUSES.has(row.status) || needsMe(row) || upcoming(row) || awaitingYou(row) || selfSignNow(row)) return false;
  // R-8 — a received row the user signed is "Waiting for others" only for its sender.
  if (row.kind === 'received' && row.item.my_status === 'SIGNED') return row.item.i_am_sender === true;
  return true;
}

export function matchesFilter(row: AgreementRow, filter: ListFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'needs_me':
      return needsMe(row);
    case 'upcoming':
      return upcoming(row);
    case 'waiting':
      return waitingForOthers(row);
    case 'drafts':
      return row.status === 'DRAFT' && row.kind !== 'received';
    case 'done':
      return END_STATUSES.has(row.status);
    case 'voided':
      return row.status === 'VOIDED';
    case 'declined_expired':
      return row.status === 'DECLINED' || row.status === 'EXPIRED';
  }
}

/** WA-1 — the subject, and a sent envelope's recipients (name or email); case-insensitive. */
export function matchesSearch(row: AgreementRow, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === '' || row.subject.toLowerCase().includes(q)) return true;
  if (row.kind !== 'sent') return false;
  return row.item.recipients.some((r) => r.name.toLowerCase().includes(q) || (r.email ?? '').toLowerCase().includes(q));
}

export function filterAgreements<S extends AgreementSentInput, R extends AgreementReceivedInput>(
  rows: readonly AgreementRow<S, R>[],
  filter: ListFilter,
  query = '',
  range: ListRange = 'all',
  now: number = Date.now(),
): AgreementRow<S, R>[] {
  return rows.filter((r) => matchesFilter(r, filter) && matchesSearch(r, query) && inRange(r, range, now));
}

// ── M-A12 W1-D.2 — sort ──────────────────────────────────────────────────────

export type ListSort = 'newest' | 'oldest' | 'name' | 'status';

export const SORTS: readonly ListSort[] = ['newest', 'oldest', 'name', 'status'];

export const SORT_LABEL: Record<ListSort, string> = {
  newest: 'Newest',
  oldest: 'Oldest',
  name: 'Name A–Z',
  status: 'Status',
};

/** Status order for "Status": what needs the user first, then open, drafts, end states. */
const STATUS_RANK: Record<string, number> = {
  NEEDS_ME: 0,
  SENT: 1,
  IN_PROGRESS: 1,
  DRAFT: 2,
  COMPLETED: 3,
  DECLINED: 4,
  VOIDED: 5,
  EXPIRED: 6,
};

export function sortAgreements<S extends AgreementSentInput, R extends AgreementReceivedInput>(
  rows: readonly AgreementRow<S, R>[],
  sort: ListSort,
): AgreementRow<S, R>[] {
  const byNewest = (a: AgreementRow<S, R>, b: AgreementRow<S, R>) => (a.activityAt < b.activityAt ? 1 : a.activityAt > b.activityAt ? -1 : 0);
  const out = [...rows];
  switch (sort) {
    case 'newest':
      return out.sort(byNewest);
    case 'oldest':
      return out.sort((a, b) => -byNewest(a, b));
    case 'name':
      return out.sort((a, b) => a.subject.localeCompare(b.subject, undefined, { sensitivity: 'base' }) || byNewest(a, b));
    case 'status':
      return out.sort((a, b) => (STATUS_RANK[pillFor(a)] ?? 9) - (STATUS_RANK[pillFor(b)] ?? 9) || byNewest(a, b));
  }
}

export function countFor(rows: readonly AgreementRow[], filter: ListFilter): number {
  return rows.filter((r) => matchesFilter(r, filter)).length;
}

/**
 * The pill a row shows: "Sign now" when it needs the user (a received item it can sign, or
 * W2 a sent envelope waiting only for the user), else its status (all 7).
 */
export function pillFor<S extends AgreementSentInput, R extends AgreementReceivedInput>(row: AgreementRow<S, R>): AgreementRow<S, R>['status'] | 'NEEDS_ME' {
  return needsMe(row) || awaitingYou(row) || selfSignNow(row) ? 'NEEDS_ME' : row.status;
}

/**
 * The status line under the subject (handoff §2A "Status line copy"; M-A4 §3.4).
 * Sent rows may name signers from the sender list. Received rows NEVER name or count
 * other recipients (A8/A9; directive C-6, §4.6): only the sender organization and the
 * user's own part.
 */
export function secondaryLine(row: AgreementRow): string {
  if (row.kind === 'local-draft') return 'Draft · not sent · saved on this phone';
  if (row.kind === 'received') {
    const i = row.item;
    if (i.can_sign) return i.from ? `Needs your signature · from ${i.from}` : 'Needs your signature';
    if (isUpcomingItem(i)) return i.from ? `Not your turn yet · from ${i.from}` : 'Not your turn yet';
    return receivedStatusText(i) ?? (i.from ? `From ${i.from}` : 'Received');
  }
  const e = row.item;
  // Copy recipients (M-A5 RECEIVES_COPY) never sign: they are not counted or named here.
  const signers = e.recipients.filter((r) => r.recipient_kind !== 'RECEIVES_COPY');
  const signed = signers.filter((s) => s.status === 'SIGNED').length;
  switch (e.status) {
    case 'DRAFT':
      return 'Draft · not sent';
    case 'COMPLETED': {
      // The list carries no per-signer signed_at, so "the last signer" is only known when
      // there is exactly one signer; otherwise the line stays "Completed".
      const only = signers.length === 1 ? signers[0] : undefined;
      return only ? `Completed by ${only.name}` : 'Completed';
    }
    case 'DECLINED': {
      const by = signers.find((s) => s.status === 'DECLINED');
      return by ? `Declined by ${by.name}` : 'Declined by a signer';
    }
    case 'EXPIRED':
      return 'Expired';
    case 'VOIDED':
      return 'Voided';
    default:
      // W2 (A3.5) — only the user's own signature remains.
      return `${e.awaiting_you === true ? 'Waiting for you' : 'Waiting for others'} · ${signed} of ${signers.length} signed`;
  }
}

/**
 * A received item's own status in words (no sender, never other recipients), or null for one
 * still waiting with nothing to say. UAT 2026-12-09 — the web "Waiting for me → Other" list
 * showed the raw status ("in_progress", "sent"); web and app now say the same words.
 */
export function receivedStatusText(i: Pick<AgreementReceivedInput, 'envelope_status' | 'my_status'>): string | null {
  switch (i.envelope_status) {
    case 'COMPLETED':
      return 'Completed';
    case 'DECLINED':
      return i.my_status === 'DECLINED' ? 'You declined' : 'Declined';
    case 'VOIDED':
      return 'Voided';
    case 'EXPIRED':
      return 'Expired';
    default:
      return i.my_status === 'SIGNED' ? 'You signed · waiting for others' : null;
  }
}

/** Status icon (handoff §2A "Agreement row"): what the leading icon shows. */
export type StatusIcon = 'needs' | 'waiting' | 'draft' | 'completed' | 'stopped' | 'expired';

export function statusIcon(row: AgreementRow): StatusIcon {
  if (needsMe(row) || awaitingYou(row)) return 'needs';
  switch (row.status) {
    case 'DRAFT':
      return 'draft';
    case 'COMPLETED':
      return 'completed';
    case 'DECLINED':
    case 'VOIDED':
      return 'stopped';
    case 'EXPIRED':
      return 'expired';
    default:
      return 'waiting';
  }
}

/** Leading-tile tone (handoff §4.2): needs me tint, completed green, declined red, else fill. */
export function tileTone(row: AgreementRow): 'needs' | 'completed' | 'declined' | 'other' {
  if (needsMe(row) || awaitingYou(row)) return 'needs';
  if (row.status === 'COMPLETED') return 'completed';
  if (row.status === 'DECLINED') return 'declined';
  return 'other';
}

/** The newest received envelope that needs the user (needs-signature card). */
export function needsSignatureSummary<S extends AgreementSentInput, R extends AgreementReceivedInput>(
  rows: readonly AgreementRow<S, R>[],
): { count: number; newest: Extract<AgreementRow<S, R>, { kind: 'received' }> | null } {
  const needs = rows.filter((r): r is Extract<AgreementRow<S, R>, { kind: 'received' }> => r.kind === 'received' && needsMe(r));
  return { count: needs.length, newest: needs[0] ?? null };
}

/**
 * WA-3 — the web's old `?tab=` values (8 server tabs) mapped to the shared filters, so existing
 * links and bookmarks keep working: the finished tabs are Completed; anything unknown is All.
 */
export function filterFromLegacyTab(tab: string | null | undefined): ListFilter {
  const f = asListFilter(tab);
  if (f !== undefined) return f;
  switch (tab) {
    case 'completed':
      return 'done';
    // Ap-506 — the old declined / expired / follow-up tabs now open their own filter.
    case 'declined':
    case 'expired':
    case 'follow_up':
      return 'declined_expired';
    default:
      return 'all';
  }
}
