// LIST-MODEL-1 (Directive v1.0 LOCKED 2026-12-10) LM-4 — the Agreements list reads the server's
// pages (GET /v1/sign/sender/agreements): the server merges sent and received, applies the ONE
// list model (@aramo/sign-client agreements-query) and pages; the app only displays, exactly as
// Sign web (LM-3). The query is the shared model's state; the route can carry the same URL
// parameters web uses (`query`), or the older `filter` / `range` (mapped by the shared rule).
import {
  agreementsQueryParams,
  parseAgreementsQuery,
  readQueryString,
  rowsFromAgreementsPage,
  type AgreementsQuery,
  type HomeTargetKey,
} from '@aramo/sign-client';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';

import { isApiError } from '../../api/errors';
import type { WorkspaceClient } from '../../api/workspaceClient';
import { useServices } from '../../app/ServicesContext';
import type { AgreementRow } from './agreementsModel';
import { signKeys } from './queries';
import type { InboxItem, SenderListItem } from './types';

export interface AgreementsServerPage {
  readonly items: ReadonlyArray<{
    readonly kind: 'sent' | 'received';
    readonly key: string;
    readonly subject: string;
    readonly status: string;
    readonly activity_at: string;
    readonly item: unknown;
  }>;
  readonly next_cursor: string | null;
  readonly total: number;
  readonly counts: { readonly all: number; readonly drafts: number; readonly in_progress: number; readonly completed: number };
  readonly senders?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

/** Under the sender list key, so every list refresh (row actions, send) reloads it too. */
export const agreementsKey = (query: AgreementsQuery) =>
  [...signKeys.senderList, 'agreements', agreementsQueryParams({ ...query, cursor: null })] as const;

/** The route's list state: web's URL parameters, or the older filter / range. */
export function queryFromRoute(params: { readonly query?: string; readonly filter?: string; readonly range?: string } | undefined): AgreementsQuery {
  if (params?.query !== undefined) return parseAgreementsQuery(readQueryString(params.query));
  const legacy = new Map<string, string>();
  if (params?.filter !== undefined && params.filter !== 'all') legacy.set('tab', params.filter);
  if (params?.range !== undefined) legacy.set('date', params.range);
  return parseAgreementsQuery({ get: (k) => legacy.get(k) ?? null });
}

/** One page, or null when the caller may not read sent envelopes (403: the inbox alone is listed). */
export async function fetchAgreementsPage(workspace: WorkspaceClient, query: AgreementsQuery, cursor: string | null): Promise<AgreementsServerPage | null> {
  try {
    const params = Object.fromEntries(agreementsQueryParams({ ...query, cursor }));
    return (await workspace.call('/v1/sign/sender/agreements', 'get', { query: params } as never)) as unknown as AgreementsServerPage;
  } catch (e) {
    if (isApiError(e) && e.status === 403) return null;
    throw e;
  }
}

/** The server's rows as the app's list rows, in the server's order. */
export function rowsOfPages(pages: ReadonlyArray<AgreementsServerPage | null> | undefined): AgreementRow[] {
  const out: AgreementRow[] = [];
  for (const p of pages ?? []) if (p !== null) out.push(...rowsFromAgreementsPage<SenderListItem, InboxItem>(p.items as never));
  return out;
}

export function useAgreements(query: AgreementsQuery) {
  const { workspace } = useServices();
  return useInfiniteQuery({
    queryKey: agreementsKey(query),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => fetchAgreementsPage(workspace, query, pageParam),
    getNextPageParam: (last) => last?.next_cursor ?? undefined,
    meta: { persist: true },
  });
}

/** LM-5 — the Home card counts (each = the count of the list it opens); null on 403. */
export async function fetchAgreementsHome(workspace: WorkspaceClient): Promise<Record<HomeTargetKey, number> | null> {
  try {
    const r = (await workspace.call('/v1/sign/sender/agreements/home', 'get', {} as never)) as unknown as { counts: Record<HomeTargetKey, number> };
    return r.counts;
  } catch (e) {
    if (isApiError(e) && e.status === 403) return null;
    throw e;
  }
}

export function useAgreementsHome() {
  const { workspace } = useServices();
  return useQuery({
    queryKey: [...signKeys.senderList, 'agreements-home'] as const,
    queryFn: () => fetchAgreementsHome(workspace),
    meta: { persist: true },
  });
}
