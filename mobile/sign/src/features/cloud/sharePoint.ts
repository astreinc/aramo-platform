// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 — SharePoint in the Aramo Sign
// app: the organization's granted libraries as a source in New envelope → Documents, and
// "Filed in SharePoint · Open" on a completed agreement. The same server routes as the web; the
// server decides who sees what (Business, the plan key sign.cloud_sharepoint, the granted sites).
import type { SharePointCopyView, SharePointLibraryView } from '@aramo/sign-client';

import type { components } from '../../api/generated/sign';
import { fillPath } from '../../api/types';
import type { WorkspaceClient } from '../../api/workspaceClient';

export type SharePointItemsPage = components['schemas']['CloudStorageItems'];

export const sharePointKeys = {
  all: ['sign', 'sharepoint'] as const,
  sources: ['sign', 'sharepoint', 'sources'] as const,
  copy: (envelopeId: string) => ['sign', 'sharepoint', 'copy', envelopeId] as const,
};

/** The organization's granted libraries (empty when SharePoint is not available to this user). */
export async function loadSharePointSources(workspace: WorkspaceClient): Promise<SharePointLibraryView[]> {
  const r = await workspace.request<{ available?: boolean; libraries?: SharePointLibraryView[] }>({ method: 'GET', path: '/v1/sign/sender/sharepoint/sources' });
  return r.data?.available === true && Array.isArray(r.data.libraries) ? r.data.libraries : [];
}

/** One page of a library's folders and files (the same item shape as a cloud listing). */
export async function listSharePointItems(
  workspace: WorkspaceClient,
  lib: Pick<SharePointLibraryView, 'site_id' | 'drive_id'>,
  opts: { readonly folderId: string | null; readonly q: string; readonly includeWord: boolean; readonly cursor: string | null },
): Promise<SharePointItemsPage> {
  const params: Record<string, string> = { site_id: lib.site_id, drive_id: lib.drive_id };
  const q = opts.q.trim();
  if (q) params['q'] = q;
  else if (opts.folderId) params['folder_id'] = opts.folderId;
  if (opts.cursor) params['cursor'] = opts.cursor;
  if (opts.includeWord) params['include_word'] = '1';
  const r = await workspace.request<SharePointItemsPage>({ method: 'GET', path: '/v1/sign/sender/sharepoint/items', query: params });
  return { items: Array.isArray(r.data?.items) ? r.data.items : [], next_cursor: r.data?.next_cursor ?? null };
}

/** The organization's filed copy of one envelope (sender's view). */
export async function loadSharePointCopy(workspace: WorkspaceClient, envelopeId: string): Promise<SharePointCopyView | null> {
  const r = await workspace.request<SharePointCopyView>({ method: 'GET', path: fillPath('/v1/sign/sender/envelopes/{id}/sharepoint-copy', { id: envelopeId }) });
  return r.data ?? null;
}
