import { apiClient } from '@aramo/fe-foundation';
import type { CloudCopyView, CloudProviderId, CloudView } from '@aramo/sign-client';

import type { GooglePickerSettings } from '../google-picker';

import type { UploadedDocument } from './api';

// SIGN-FREE-PARITY-1 S6 (FP-R7) — the cloud storage routes on the sender surface. The server
// decides everything (which providers are offered, the OAuth flow, the upload gates); the
// page follows the provider's sign-in URL and shows lists. The one provider script is Google's
// picker for Google Drive (A4, google-picker.ts).

const BASE = '/v1/sign/sender';
const enc = encodeURIComponent;

export interface CloudProviderRow {
  provider: CloudProviderId;
  label: string;
  connected: boolean;
  account_label: string | null;
  connected_at: string | null;
  folder_choice: boolean;
}

export interface CloudItem {
  id: string;
  name: string;
  kind: 'folder' | 'file';
  mime_type: string | null;
  size: number | null;
  modified_at: string | null;
}

export interface CloudItemsPage {
  items: CloudItem[];
  next_cursor: string | null;
}

export interface CloudExportResult {
  provider: CloudProviderId;
  folder: { id: string; name: string };
  // A6 R-4 — replaced: the file saved earlier was updated in place (older servers omit it).
  saved: { name: string; web_url: string | null; replaced?: boolean }[];
}

export interface CloudItemsQuery {
  folder_id?: string | null;
  q?: string | null;
  cursor?: string | null;
  folders?: boolean;
  /** WEB-WORD-1 / A3 — list Word files too (the web uploads Word when the server converts it). */
  include_word?: boolean;
  /** A3 §6 — Recent or Shared with me instead of a folder (providers in CLOUD_PROVIDER_VIEWS). */
  view?: CloudView | null;
}

export const cloudApi = {
  list: () => apiClient.get<{ providers: CloudProviderRow[] }>(`${BASE}/cloud-storage`).then((r) => r.providers ?? []),
  /** The provider's sign-in URL; the page then navigates to it. `return_path`: this page. */
  connect: (provider: CloudProviderId, return_path?: string) =>
    apiClient.post<{ authorize_url: string }>(`${BASE}/cloud-storage/${enc(provider)}/connect`, { client: 'web', ...(return_path !== undefined ? { return_path } : {}) }),
  disconnect: (provider: CloudProviderId) => apiClient.delete<void>(`${BASE}/cloud-storage/${enc(provider)}`),
  items: (provider: CloudProviderId, q: CloudItemsQuery = {}) => {
    const p = new URLSearchParams();
    if (q.folder_id) p.set('folder_id', q.folder_id);
    if (q.q) p.set('q', q.q);
    if (q.cursor) p.set('cursor', q.cursor);
    if (q.folders === true) p.set('folders', '1');
    if (q.include_word === true) p.set('include_word', '1');
    if (q.view) p.set('view', q.view);
    const qs = p.toString();
    return apiClient.get<CloudItemsPage>(`${BASE}/cloud-storage/${enc(provider)}/items${qs ? `?${qs}` : ''}`);
  },
  /** A4 G-2 — a short-lived drive.file token and the settings for Google's picker. */
  pickerSession: (provider: CloudProviderId) => apiClient.post<GooglePickerSettings & { expires_at: string | null }>(`${BASE}/cloud-storage/${enc(provider)}/picker-session`, {}),
  importFile: (envelope_id: string, provider: CloudProviderId, file_id: string) =>
    apiClient.post<UploadedDocument>(`${BASE}/envelopes/${enc(envelope_id)}/documents/cloud-import`, { provider, file_id }),
  exportExecuted: (envelope_id: string, provider: CloudProviderId, folder_id?: string) =>
    apiClient.post<CloudExportResult>(`${BASE}/envelopes/${enc(envelope_id)}/cloud-export`, { provider, ...(folder_id !== undefined ? { folder_id } : {}) }),
  /** A6 R-5 — the caller's saved copies and auto-saves of one envelope. */
  copies: (envelope_id: string) => apiClient.get<{ providers: CloudCopyView[] }>(`${BASE}/envelopes/${enc(envelope_id)}/cloud-copies`),
};

export type CloudApi = typeof cloudApi;

/** Go to the provider's sign-in page (a full navigation; the server brings the user back). */
export function navigateTo(url: string): void {
  window.location.assign(url);
}
