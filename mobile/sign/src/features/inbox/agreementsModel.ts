// Agreements list model (handoff §2A, §4.2; M-A4 §3; directive §7 C-12).
// WEB-AGREEMENTS-1 (LOCKED) WA-2 — the list RULE (merge, filters, counts, pill, status line,
// sort, ranges, search) is the ONE shared rule in @aramo/sign-client (agreements.ts), used by
// Sign web too. This module keeps the app-only parts — the drafts saved on this phone and the
// date formats — and re-exports the rule with the app's own row types.
import {
  agreementRowDisplay as rowDisplayShared,
  mergeAgreements as mergeShared,
  needsSignatureSummary as needsSignatureSummaryShared,
  type AgreementRow as SharedAgreementRow,
} from '@aramo/sign-client';

import type { LocalDraft } from '../../state/draftStore';
import type { InboxItem, InboxList, SenderListItem } from './types';

export {
  CHIP_FILTERS,
  DEFAULT_RANGE,
  EMPTY_STATE,
  FILTERS,
  FILTER_HEADING,
  FILTER_LABEL,
  RANGES,
  RANGE_LABEL,
  SORTS,
  SORT_LABEL,
  agreementRowDisplay,
  asListFilter,
  asListRange,
  awaitingYou,
  countFor,
  filterAgreements,
  inRange,
  inboxItemToSign,
  isUpcomingItem,
  listHeading,
  matchesFilter,
  matchesSearch,
  needsMe,
  selfSignNow,
  sortAgreements,
  statusIcon,
  tileTone,
  upcoming,
  type ListFilter,
  type ListRange,
  type ListSort,
  type StatusIcon,
} from '@aramo/sign-client';

/**
 * LIST-STATUS-1 L-3 — the app's one-line row status: the shared label (the envelope status) and,
 * when there is one, the shared detail. Never re-derived here.
 */
export function rowStatusLine(row: SharedAgreementRow): string {
  const d = rowDisplayShared(row);
  return d.detail ? `${d.label} · ${d.detail}` : d.label;
}

/** One Agreements row with the app's generated sender / inbox types. */
export type AgreementRow = SharedAgreementRow<SenderListItem, InboxItem>;

/** Interleave sent, received and the drafts saved on this phone into one list, newest first. */
export function mergeAgreements(
  sent: readonly SenderListItem[] | null | undefined,
  inbox: InboxList | null | undefined,
  localDrafts: readonly LocalDraft[] = [],
): AgreementRow[] {
  return mergeShared<SenderListItem, InboxItem>(
    sent,
    inbox,
    localDrafts.map((d) => ({ localId: d.localId, envelopeId: d.envelopeId, subject: draftSubject(d), updatedAt: d.updatedAt })),
  );
}

function draftSubject(d: LocalDraft): string {
  const p = d.payload as { subject?: unknown } | null;
  return typeof p?.subject === 'string' && p.subject.trim() ? p.subject : 'Untitled draft';
}

/** The newest received envelope that needs the user (needs-signature card). */
export function needsSignatureSummary(rows: readonly AgreementRow[]): {
  count: number;
  newest: Extract<AgreementRow, { kind: 'received' }> | null;
} {
  return needsSignatureSummaryShared(rows);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** now / 5m / 3h / 2d / Oct 12 (handoff §4.2). */
export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)}d`;
  const d = new Date(t);
  return `${MONTHS[d.getMonth()] ?? ''} ${d.getDate()}`;
}

/** "Oct 12, 2026" (local). */
export function shortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const d = new Date(t);
  return `${MONTHS[d.getMonth()] ?? ''} ${d.getDate()}, ${d.getFullYear()}`;
}

/** "Oct 12, 2026, 3:05 PM" (local) — exact times, never "tomorrow" (C-3). */
export function dateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const d = new Date(t);
  const h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, '0');
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${shortDate(iso)}, ${h12}:${m} ${h < 12 ? 'AM' : 'PM'}`;
}
