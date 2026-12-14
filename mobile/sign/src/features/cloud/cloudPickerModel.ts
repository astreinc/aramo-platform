// SIGN-FREE-PARITY-1 A3 §5 — the app's cloud picker: the listing transport, where the picker
// opens (the user's last place this app session, else Recent / the top folder), what a row
// says to a screen reader, and running the chosen files' imports one call each, in order.
// Every rule (which files can be added, the order, the 10-file cap, the views each provider
// has) and every visible string come from @aramo/sign-client (cloud-picker.ts); none is
// copied here.
import {
  CLOUD_PICKER_COPY,
  SHAREPOINT_COPY,
  cloudPickerFirstView,
  isCloudWordFile,
  sharePointAddedMeta,
  type CloudPick,
  type CloudProviderId,
  type CloudView,
} from '@aramo/sign-client';

import { isApiError } from '../../api/errors';
import type { components } from '../../api/generated/sign';
import { fillPath } from '../../api/types';
import type { WorkspaceClient } from '../../api/workspaceClient';
import type { CloudImportOutcome } from '../send/sendFlowController';

export type CloudItemsPage = components['schemas']['CloudStorageItems'];

/** The picker's tabs: Recent, the provider's top folder ("root") and Shared with me. */
export type CloudTab = CloudView | 'root';

/** Where the picker is: a tab, and the folders opened from it (outermost first). */
export interface CloudPlace {
  readonly tab: CloudTab;
  readonly path: readonly { readonly id: string; readonly name: string }[];
}

export interface CloudListQuery {
  readonly place: CloudPlace;
  readonly q: string;
  readonly includeWord: boolean;
  readonly cursor?: string | null;
}

/** GET …/cloud-storage/{provider}/items for a place or a search (A3 §6: `view` only at a tab's top). */
export async function listCloudItems(workspace: WorkspaceClient, provider: CloudProviderId, query: CloudListQuery): Promise<CloudItemsPage> {
  const q = query.q.trim();
  const folder = query.place.path[query.place.path.length - 1];
  const params: Record<string, string> = {};
  if (q) params['q'] = q;
  else if (folder) params['folder_id'] = folder.id;
  else if (query.place.tab !== 'root') params['view'] = query.place.tab;
  if (query.includeWord) params['include_word'] = '1';
  if (query.cursor) params['cursor'] = query.cursor;
  const r = await workspace.request<CloudItemsPage>({
    method: 'GET',
    path: fillPath('/v1/sign/sender/cloud-storage/{provider}/items', { provider }),
    query: params,
  });
  return { items: Array.isArray(r.data?.items) ? r.data.items : [], next_cursor: r.data?.next_cursor ?? null };
}

/** The listing the shared order applies to (sortCloudItems' `view`). */
export function sortViewOf(place: CloudPlace, q: string): CloudView | 'folder' | 'search' {
  if (q.trim()) return 'search';
  if (place.path.length > 0 || place.tab === 'root') return 'folder';
  return place.tab;
}

/** The storage must be connected again (the grant was revoked or expired), or was never connected. */
export function needsReconnect(e: unknown): boolean {
  return isApiError(e) && (e.reason === 'cloud_reconnect_required' || e.reason === 'cloud_not_connected');
}

// ── where the picker opens (A3 §4.3 / §5: the last place this app session) ──

const lastPlace = new Map<CloudProviderId, CloudPlace>();

export function openingPlace(provider: CloudProviderId): CloudPlace {
  const last = lastPlace.get(provider);
  if (last) return last;
  return { tab: cloudPickerFirstView(provider) === 'recent' ? 'recent' : 'root', path: [] };
}

export function rememberPlace(provider: CloudProviderId, place: CloudPlace): void {
  lastPlace.set(provider, place);
}

/** Tests: forget every remembered place. */
export function forgetCloudPlaces(): void {
  lastPlace.clear();
}

// ── accessibility (A3 §5.5): the row label and spoken age are shared rules (@aramo/sign-client) ──
export { cloudRowLabel, spokenAge } from '@aramo/sign-client';

// ── adding (A3 §4.8, §5.4) ──

/** A chosen file on the Documents list while it is added, or after it failed. */
/** Where an import comes from: a provider, or the organization's SharePoint (Phase 3 R-7). */
export type CloudImportSourceKey = CloudProviderId | 'sharepoint';

/** "Adding from Google Drive…" / "Adding from SharePoint…" (shared words). */
export function cloudImportAddingLabel(source: CloudImportSourceKey): string {
  return source === 'sharepoint' ? SHAREPOINT_COPY.adding : CLOUD_PICKER_COPY.adding(source);
}

export interface CloudImportRow {
  readonly id: string;
  readonly provider: CloudImportSourceKey;
  readonly name: string;
  readonly size: number | null;
  readonly status: 'adding' | 'failed';
  readonly message: string | null;
}

export interface CloudImportReport {
  /** The added documents' keys with their "From Google Drive · 1.2 MB" line. */
  readonly added: readonly { readonly docKey: string; readonly meta: string }[];
  readonly failed: number;
}

/**
 * Import the chosen files one call each, in the order they were chosen. Every file is tried:
 * a refusal marks that file's row and the others still import.
 */
export async function importCloudPicks(
  provider: CloudImportSourceKey,
  picks: readonly CloudPick[],
  importOne: (pick: CloudPick) => Promise<CloudImportOutcome>,
  onRow: (row: CloudImportRow | { readonly id: string; readonly status: 'done' }) => void,
): Promise<CloudImportReport> {
  const added: { docKey: string; meta: string }[] = [];
  let failed = 0;
  for (const p of picks) onRow({ id: p.id, provider, name: p.name, size: p.size, status: 'adding', message: null });
  for (const p of picks) {
    let out: CloudImportOutcome;
    try {
      out = await importOne(p);
    } catch {
      out = { ok: false, message: 'Something went wrong. Try again.' };
    }
    if (out.ok) {
      const word = isCloudWordFile({ kind: 'file', name: p.name });
      added.push({ docKey: out.docKey, meta: provider === 'sharepoint' ? sharePointAddedMeta(p.size, word) : CLOUD_PICKER_COPY.added_meta(provider, p.size, word) });
      onRow({ id: p.id, status: 'done' });
    } else {
      failed += 1;
      onRow({ id: p.id, provider, name: p.name, size: p.size, status: 'failed', message: out.message });
    }
  }
  return { added, failed };
}
