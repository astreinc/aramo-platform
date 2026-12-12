// SIGN-FREE-PARITY-1 S6 (FP-R7) — cloud storage in the Aramo Sign app: Account → Connected
// storage (connect / disconnect), "Save to cloud storage" on a completed envelope, and (A4)
// Google's picker for Google Drive. The same server routes as the web; the server decides which
// providers are offered (sender context `cloud_storage`).
//
// Connect: POST …/connect {client: 'app'} → the provider's sign-in page in the OS auth session
// (ASWebAuthenticationSession / Custom Tabs) → sign-service → aramosign://cloud-storage?…
import {
  CLOUD_STORAGE_COPY,
  GOOGLE_PICKER_APP_RETURN_URL,
  cloudConnectResultOf,
  cloudProvidersOf,
  googlePickerResultOf,
  type CloudCopyView,
  type CloudProviderId,
  type GooglePickerResult,
} from '@aramo/sign-client';

import { isApiError } from '../../api/errors';
import type { components } from '../../api/generated/sign';
import { refusalMessage } from '../../api/refusalMessages';
import { fillPath } from '../../api/types';
import type { WorkspaceClient } from '../../api/workspaceClient';

export type CloudProviderRow = components['schemas']['CloudStorageConnections']['providers'][number];
export type CloudExportResult = components['schemas']['CloudExportResult'];

/** Where sign-service sends the app back (the app's registered URL scheme). */
export const CLOUD_APP_RETURN_URL = 'aramosign://cloud-storage';

export const cloudKeys = {
  all: ['sign', 'cloud-storage'] as const,
  /** A6 R-5 — one envelope's saved copies (under `all`, so a disconnect refreshes them too). */
  copies: (envelopeId: string) => ['sign', 'cloud-storage', 'copies', envelopeId] as const,
};

export { cloudProvidersOf, CLOUD_STORAGE_COPY };

export async function loadCloudProviders(workspace: WorkspaceClient): Promise<CloudProviderRow[]> {
  const r = await workspace.request<components['schemas']['CloudStorageConnections']>({ method: 'GET', path: '/v1/sign/sender/cloud-storage' });
  return Array.isArray(r.data?.providers) ? r.data.providers : [];
}

/** The OS auth session (expo-web-browser openAuthSessionAsync's shape). */
export type OpenAuthSession = (url: string, redirectUrl: string) => Promise<{ type: string; url?: string }>;

export type ConnectOutcome = 'connected' | 'cancelled' | 'failed';

export async function connectCloudProvider(workspace: WorkspaceClient, provider: CloudProviderId, openAuth: OpenAuthSession): Promise<ConnectOutcome> {
  const r = await workspace.request<{ authorize_url: string }>({
    method: 'POST',
    path: fillPath('/v1/sign/sender/cloud-storage/{provider}/connect', { provider }),
    body: { client: 'app' },
  });
  const url = r.data?.authorize_url;
  if (typeof url !== 'string' || !url.startsWith('https://')) return 'failed';
  const res = await openAuth(url, CLOUD_APP_RETURN_URL);
  if (res.type !== 'success' || typeof res.url !== 'string') return 'cancelled';
  if (!res.url.startsWith(CLOUD_APP_RETURN_URL)) return 'failed';
  return cloudConnectResultOf(res.url)?.status ?? 'failed';
}

/**
 * SIGN-FREE-PARITY-1 A4 (LOCKED 1029237b) G-4 — Google Drive through Google's own picker. The
 * server issues a single-use, 5-minute link to the sign-web page that hosts the picker; the OS
 * auth session opens it and comes back at aramosign://cloud-storage/picked with the picked
 * files (ids, names, sizes; never a token). The app then imports them through its own route.
 */
export async function pickFromGoogleDrive(workspace: WorkspaceClient, openAuth: OpenAuthSession): Promise<GooglePickerResult> {
  const r = await workspace.request<{ url: string }>({
    method: 'POST',
    path: fillPath('/v1/sign/sender/cloud-storage/{provider}/picker-link', { provider: 'google_drive' }),
    body: {},
  });
  const url = r.data?.url;
  if (typeof url !== 'string' || !url.startsWith('https://')) return { status: 'failed', reason: null };
  const res = await openAuth(url, GOOGLE_PICKER_APP_RETURN_URL);
  if (res.type !== 'success' || typeof res.url !== 'string') return { status: 'cancelled' };
  return googlePickerResultOf(res.url);
}

export async function disconnectCloudProvider(workspace: WorkspaceClient, provider: CloudProviderId): Promise<void> {
  await workspace.request<unknown>({ method: 'DELETE', path: fillPath('/v1/sign/sender/cloud-storage/{provider}', { provider }) });
}

/** Save the signed copy (the same documents as Download) to the provider's "Aramo Sign" folder. */
export async function saveSignedCopyToCloud(workspace: WorkspaceClient, envelopeId: string, provider: CloudProviderId): Promise<CloudExportResult> {
  const r = await workspace.request<CloudExportResult>({
    method: 'POST',
    path: fillPath('/v1/sign/sender/envelopes/{id}/cloud-export', { id: envelopeId }),
    body: { provider },
  });
  if (!r.data) throw new Error('empty cloud export response');
  return r.data;
}

/** A6 R-5 — the caller's saved copies and auto-saves of one envelope. */
export async function loadCloudCopies(workspace: WorkspaceClient, envelopeId: string): Promise<CloudCopyView[]> {
  const r = await workspace.request<components['schemas']['CloudCopies']>({
    method: 'GET',
    path: fillPath('/v1/sign/sender/envelopes/{id}/cloud-copies', { id: envelopeId }),
  });
  return Array.isArray(r.data?.providers) ? (r.data.providers as CloudCopyView[]) : [];
}

/**
 * SIGN-FREE-PARITY-1 A3 §5.1 — a "Connect" tile: connect, and say whether the picker can open.
 * The words for a cancelled or failed connect are Account → Connected storage's.
 */
export async function connectForImport(
  workspace: WorkspaceClient,
  provider: CloudProviderId,
  openAuth: OpenAuthSession,
): Promise<{ readonly connected: boolean; readonly message: string | null }> {
  try {
    const outcome = await connectCloudProvider(workspace, provider, openAuth);
    return { connected: outcome === 'connected', message: outcome === 'connected' ? null : connectOutcomeMessage(outcome, provider) };
  } catch (e) {
    return { connected: false, message: isApiError(e) ? refusalMessage(e) : CLOUD_STORAGE_COPY.failed };
  }
}

export function connectOutcomeMessage(outcome: ConnectOutcome, provider: CloudProviderId): string | null {
  if (outcome === 'connected') return CLOUD_STORAGE_COPY.connected(provider);
  if (outcome === 'failed') return CLOUD_STORAGE_COPY.failed;
  return null;
}
