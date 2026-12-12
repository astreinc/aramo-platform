// LIST-MODEL-1 (Directive v1.0 LOCKED 2026-12-10) LM-1 — the Agreements list: the server filters
// and pages; Sign web and the Aramo Sign app only display (§3.6).
//
//   sent      the caller's envelopes (SenderEnvelopeService.list, with the row facts the list
//             model reads and the Sender filter for read-all callers), bounded by
//             AGREEMENTS_SENT_BOUND rows;
//   received  the caller's inbox (RecipientInboxService.list: bound and W2 discovered items,
//             which come from any organization by email, so they cannot join the sent query);
//   then      the ONE list model (@aramo/sign-client agreements-query): view, statuses, quick
//             view, search, date (sender and the location — Deleted, a folder — are applied while
//             reading), newest activity first, one page and the view counts.
import { Injectable, Optional } from '@nestjs/common';
import type { AuthContextType } from '@aramo/auth';
import {
  homeCardCounts,
  matchesAgreementsQuery,
  mergeAgreements,
  pageOf,
  parseAgreementsQuery,
  sortForList,
  viewCounts,
  type AgreementRow,
  type AgreementsQuery,
  type HomeTargetKey,
} from '@aramo/sign-client';

import { RecipientInboxService } from '../inbox/recipient-inbox.service.js';

import { SenderEnvelopeService } from './sender-envelope.service.js';

/** Sent rows read per request before the list model applies (G-1 was 200 on the client). */
export const AGREEMENTS_SENT_BOUND = 5000;

export interface AgreementListRow {
  readonly kind: 'sent' | 'received';
  readonly key: string;
  readonly subject: string;
  readonly status: string;
  readonly activity_at: string;
  readonly item: unknown;
}

export interface AgreementListPage {
  readonly items: AgreementListRow[];
  readonly next_cursor: string | null;
  readonly total: number;
  readonly counts: { readonly all: number; readonly drafts: number; readonly in_progress: number; readonly completed: number };
  /** The query the server applied (normalized), so a client can show exactly what is filtered. */
  readonly query: AgreementsQuery;
  /**
   * LM-3 — the people who sent the envelopes read (id + name), for the Sender filter. Only a
   * caller who may read the whole organization's envelopes sees anyone but themselves.
   */
  readonly senders: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

@Injectable()
export class AgreementsService {
  constructor(
    private readonly sent: SenderEnvelopeService,
    @Optional() private readonly inbox?: RecipientInboxService,
  ) {}

  async list(auth: AuthContextType, raw: Readonly<Record<string, unknown>>, requestId: string, now: Date = new Date()): Promise<AgreementListPage> {
    const query = parseAgreementsQuery({ get: (k) => (typeof raw[k] === 'string' ? (raw[k] as string) : null) });
    // The location: Deleted, a user folder, or everything else (the server's own folder rules).
    const folder = query.view === 'deleted' ? 'deleted' : (query.folder ?? undefined);
    // Sender (Business, read-all only — SenderEnvelopeService ignores it for everyone else).
    const createdBy = query.sender === 'any' ? undefined : query.sender === 'me' ? auth.sub : query.sender;
    const sentPage = await this.sent.list(auth, { tab: 'all', ...(folder !== undefined ? { folder } : {}) }, requestId, {
      limit: AGREEMENTS_SENT_BOUND,
      facts: true,
      ...(createdBy !== undefined ? { createdBy } : {}),
    });
    // Received items have no sender id the caller may filter on: any Sender filter hides them.
    const inbox = query.sender === 'any' && this.inbox !== undefined ? await this.inbox.list(auth, folder, requestId) : {};
    const rows = mergeAgreements(sentPage.items as never[], inbox as never) as AgreementRow[];
    const filtered = sortForList(rows.filter((r) => matchesAgreementsQuery(r, query, now)));
    const page = pageOf(filtered, query.pageSize, query.cursor);
    return {
      items: page.items.map((r) => ({
        kind: r.kind === 'received' ? 'received' : 'sent',
        key: r.key,
        subject: r.subject,
        status: r.status,
        activity_at: r.activityAt,
        item: r.kind === 'local-draft' ? null : r.item,
      })),
      next_cursor: page.next_cursor,
      total: page.total,
      counts: viewCounts(rows, query, now),
      query,
      senders: sendersOf(sentPage.items, auth.sub),
    };
  }

  /** LM-5 — the card counts over the same rows the list reads (Sender: anyone; every location but Deleted). */
  async home(auth: AuthContextType, requestId: string, now: Date = new Date()): Promise<AgreementsHome> {
    const sentPage = await this.sent.list(auth, { tab: 'all' }, requestId, { limit: AGREEMENTS_SENT_BOUND, facts: true });
    const inbox = this.inbox !== undefined ? await this.inbox.list(auth, undefined, requestId) : {};
    const rows = mergeAgreements(sentPage.items as never[], inbox as never) as AgreementRow[];
    return { counts: homeCardCounts(rows, now) };
  }
}

export interface AgreementsHome {
  /** Each Home / Dashboard card's count (and Expiring soon), by the list rule of its target. */
  readonly counts: Readonly<Record<HomeTargetKey, number>>;
}

/**
 * LM-3 — the Sender filter's members. The caller is left out: "Me" already stands for them (UAT
 * 2026-12-12: the list showed both "Me" and the caller's own name).
 */
function sendersOf(items: readonly unknown[], me: string): Array<{ id: string; name: string }> {
  const seen = new Map<string, string>();
  for (const raw of items) {
    const e = raw as { sender_id?: string | null; sender_name?: string | null; sender_email?: string | null };
    if (typeof e.sender_id !== 'string' || e.sender_id === me || seen.has(e.sender_id)) continue;
    seen.set(e.sender_id, e.sender_name ?? e.sender_email ?? 'A member');
  }
  return [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}
