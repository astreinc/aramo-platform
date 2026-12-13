import { apiClient } from '@aramo/fe-foundation';
import type { SharePointCopyView, SharePointLibraryView } from '@aramo/sign-client';

import type { UploadedDocument } from './api';
import type { CloudItemsPage } from './cloud-storage-api';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 — SharePoint on the sender surface.
// The server decides everything (Business only, the plan key, the organization's granted sites);
// the page only lists and asks.

const BASE = '/v1/sign/sender';
const enc = encodeURIComponent;

export interface SharePointFiling {
  available: boolean;
  can_manage: boolean;
  connected: boolean;
  sites: { site_id: string; site_url: string; display_name: string }[];
  filing: {
    enabled: boolean;
    site_id: string;
    site_name: string;
    drive_id: string;
    drive_name: string;
    folder_path: string;
    configured_at: string;
    site_granted: boolean;
  } | null;
}

export interface SharePointItemsQuery {
  folder_id?: string | null;
  q?: string | null;
  cursor?: string | null;
  folders?: boolean;
  include_word?: boolean;
}

export const sharePointApi = {
  filing: () => apiClient.get<SharePointFiling>(`${BASE}/sharepoint/filing`),
  putFiling: (body: { site_id: string; drive_id: string; folder_path: string }) => apiClient.put<SharePointFiling>(`${BASE}/sharepoint/filing`, body),
  disableFiling: () => apiClient.delete<SharePointFiling>(`${BASE}/sharepoint/filing`),
  libraries: (site_id: string) => apiClient.get<{ libraries: SharePointLibraryView[] }>(`${BASE}/sharepoint/sites/${enc(site_id)}/libraries`).then((r) => r.libraries ?? []),
  sources: () => apiClient.get<{ available: boolean; libraries: SharePointLibraryView[] }>(`${BASE}/sharepoint/sources`),
  items: (lib: Pick<SharePointLibraryView, 'site_id' | 'drive_id'>, q: SharePointItemsQuery = {}) => {
    const p = new URLSearchParams({ site_id: lib.site_id, drive_id: lib.drive_id });
    if (q.folder_id) p.set('folder_id', q.folder_id);
    if (q.q) p.set('q', q.q);
    if (q.cursor) p.set('cursor', q.cursor);
    if (q.folders === true) p.set('folders', '1');
    if (q.include_word === true) p.set('include_word', '1');
    return apiClient.get<CloudItemsPage>(`${BASE}/sharepoint/items?${p.toString()}`);
  },
  importFile: (envelope_id: string, lib: Pick<SharePointLibraryView, 'site_id' | 'drive_id'>, file_id: string) =>
    apiClient.post<UploadedDocument>(`${BASE}/envelopes/${enc(envelope_id)}/documents/sharepoint-import`, { site_id: lib.site_id, drive_id: lib.drive_id, file_id }),
  copy: (envelope_id: string) => apiClient.get<SharePointCopyView>(`${BASE}/envelopes/${enc(envelope_id)}/sharepoint-copy`),
};

export type SharePointApi = typeof sharePointApi;
