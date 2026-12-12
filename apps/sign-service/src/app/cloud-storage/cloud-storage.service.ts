import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { SignCloudStorageRepository, backoffMs, type CloudAutoSaveRow, type CloudConnectionRow, type CloudOwner, type CloudSavedBy } from '@aramo/sign';
import {
  CLOUD_EXPORT_FOLDER,
  CLOUD_PICKER_MAX_FILES,
  CLOUD_PROVIDER_FEATURE_KEYS,
  CLOUD_PROVIDER_LABELS,
  GOOGLE_PICKER_PAGE_PATH,
  MAX_PDF_BYTES,
  MAX_WORD_BYTES,
  cloudProviderHasView,
  googlePickerMimeTypes,
  isCloudProvider,
  isCloudView,
  signedCopyName,
  titleFromFilename,
  type CloudProviderId,
  type CloudView,
} from '@aramo/sign-client';
import {
  CloudProviderError,
  OAUTH_SPECS,
  authorizeUrl,
  cloudDriveClient,
  exchangeCode,
  extensionOf,
  randomToken,
  refreshAccessToken,
  revokeGrant,
  sha256Hex,
  type CloudDriveClient,
  type CloudItem,
  type FetchLike,
  type TokenSet,
} from '@aramo/sign-cloud-storage';

import { SenderContextService } from '../sender/sender-context.service.js';
import { SenderEnvelopeService } from '../sender/sender-envelope.service.js';
import { SignFeatureGate } from '../sign-feature.gate.js';
import { WORD_CONVERSION_PORT, type WordConversionPort } from '../word-conversion/word-conversion.port.js';

import {
  CLOUD_APP_RETURN_URL,
  CLOUD_PREVIEW_USERS_ENV,
  cloudCallbackUrl,
  cloudCredentials,
  cloudPreviewUsers,
  cloudProviderOffered,
  cloudRedirectBase,
  googlePickerConfig,
  offeredCloudProviders,
} from './cloud-storage.config.js';
import { decryptCloudToken, encryptCloudToken } from './cloud-token-crypto.js';

// SIGN-FREE-PARITY-1 S6 (FP-R7) — cloud storage import and export for the signed-in user.
//
//   connect     POST …/cloud-storage/:provider/connect  → the provider's authorize URL. A
//               pending state row keeps sha256(state), the encrypted PKCE verifier and where
//               to return; it lives 10 minutes and is used once.
//   callback    GET  …/cloud-storage/:provider/callback  (no session: the single-use state is
//               the authority) → tokens exchanged server-side, encrypted, stored per
//               (tenant, user, provider) → 302 back to the Sign web app or the Aramo Sign app.
//   browse      folders, PDFs (and Word files when the upload converts Word and the client asks).
//   import      the file's bytes are fetched server-side and go through the SAME upload as a
//               file from the device (SenderEnvelopeService.upload: author check, revision,
//               idempotency, Word conversion, SafePdfPipeline, page measure, storage
//               reservation, owned source). Nothing here re-implements a gate.
//   export      the executed PDFs (SenderEnvelopeService.executed: a COMPLETED, unpurged
//               envelope, downloadStateRefusal) are saved to the chosen folder, or to
//               "Aramo Sign". A6 R-4: one copy per (envelope, user, provider, document) —
//               saving again replaces the recorded file's content in that folder; a copy
//               deleted at the provider (or another folder) gets a new file.
//   save-back   A6 R-1/R-2: an import records where the document came from; when the
//               envelope completes, SignCloudSaveBackWorker saves the signed copy back to
//               that provider (runAutoSave), unless the user turned it off (R-3).
//   disconnect  revoke at the provider (best effort) and delete the tokens.
//   picker      A4 (LOCKED 1029237b) — Google Drive is picked in Google's own picker (drive.file).
//               POST …/google_drive/picker-session hands the signed-in browser a fresh,
//               short-lived access token plus the picker's public key and App ID (the refresh
//               token never leaves the server). The app has no browser session, so
//               POST …/google_drive/picker-link issues a single-use, 5-minute code for the
//               sign-web page that hosts the picker; that page redeems it (no session) at
//               POST …/google_drive/picker-session/redeem. The code is a pending-state row marked
//               GOOGLE_PICKER_MARKER; the OAuth callback refuses such a row.
// Every route needs the provider offered (cloud-storage.config.ts); otherwise 403
// ESIGN_FEATURE_NOT_AVAILABLE with the provider's launch key.

export const CLOUD_STORAGE_FETCH = 'CLOUD_STORAGE_FETCH';
export const CLOUD_STORAGE_ENV = 'CLOUD_STORAGE_ENV';

export const CLOUD_STATE_TTL_MS = 10 * 60 * 1000;
/** A4 G-4 — the app's picker link lives 5 minutes and is used once. */
export const GOOGLE_PICKER_LINK_TTL_MS = 5 * 60 * 1000;
/** A4 — a pending-state row that is a picker code, not an OAuth connect (return_path never starts with "#" otherwise). */
export const GOOGLE_PICKER_MARKER = '#google-picker';
/** A picker token is refreshed when it has less than this left (the picker can stay open a while). */
const PICKER_TOKEN_MIN_MS = 10 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PICKER_CODE = /^[A-Za-z0-9_-]{20,128}$/;
const REFRESH_SKEW_MS = 60 * 1000;
const MAX_QUERY = 100;
const MAX_ID = 512;
const MAX_CURSOR = 4096;
// A return path inside the user's own workspace: /sign/… or /personal/…, no query, no "//",
// no "." or ".." segment.
const RETURN_PATH = /^\/(sign|personal)(\/(?!\.+(\/|$))[A-Za-z0-9._~-]+)*\/?$/;

export type CloudClientKind = 'web' | 'app';

export interface CloudProviderView {
  provider: CloudProviderId;
  label: string;
  connected: boolean;
  account_label: string | null;
  connected_at: string | null;
  /** Saving to a folder the user chooses works (false on Google Drive). */
  folder_choice: boolean;
}

/** A4 G-2 — what Google's picker needs in the browser (the access token is drive.file only). */
export interface GooglePickerSession {
  access_token: string;
  expires_at: string | null;
  api_key: string;
  app_id: string;
  mime_types: string[];
  max_files: number;
}

/** A4 G-1 — a Google connection that still holds the restricted drive.readonly grant reconnects once. */
export function staleGoogleGrant(row: Pick<CloudConnectionRow, 'provider' | 'scopes'>): boolean {
  return row.provider === 'google_drive' && /(^|\s|\/)drive\.readonly(\s|$)/.test(row.scopes ?? '');
}

/** A6 R-2 — attempts before an auto-save is given up (the same budget as the notification fan-out). */
export const MAX_AUTO_SAVE_ATTEMPTS = 8;

export interface CloudExportView {
  provider: CloudProviderId;
  folder: { id: string; name: string };
  saved: Array<{ name: string; web_url: string | null; replaced: boolean }>;
}

/** A6 R-5 — what the agreement page shows per provider. */
export interface CloudCopyView {
  provider: CloudProviderId;
  label: string;
  saved: { saved_at: string; web_url: string | null; files: number; saved_by: CloudSavedBy } | null;
  auto_save: 'pending' | 'failed' | null;
  reason: string | null;
}

function refusal(code: 'INVALID_REQUEST' | 'VALIDATION_ERROR' | 'NOT_FOUND', status: number, message: string, reason: string, requestId: string, extra: Record<string, unknown> = {}): AramoError {
  return new AramoError(code, message, status, { requestId, details: { reason, ...extra } });
}

@Injectable()
export class CloudStorageService {
  private readonly log = new Logger('CloudStorage');
  private readonly fetchFn: FetchLike;
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly repo: SignCloudStorageRepository,
    private readonly envelopes: SenderEnvelopeService,
    private readonly context: SenderContextService,
    @Optional() private readonly features?: SignFeatureGate,
    @Optional() @Inject(WORD_CONVERSION_PORT) private readonly wordConversion?: WordConversionPort,
    @Optional() @Inject(CLOUD_STORAGE_FETCH) fetchFn?: FetchLike,
    @Optional() @Inject(CLOUD_STORAGE_ENV) env?: NodeJS.ProcessEnv,
  ) {
    this.fetchFn = fetchFn ?? ((url, init) => fetch(url, init));
    this.env = env ?? process.env;
    // A1 P-2 — the preview list, reported once at start-up (counts only, never the ids).
    const preview = cloudPreviewUsers(this.env);
    if (preview.users.size > 0 || preview.dropped > 0) {
      this.log.log(`${CLOUD_PREVIEW_USERS_ENV}: ${preview.users.size} user(s) listed${preview.dropped > 0 ? `, ${preview.dropped} malformed entr${preview.dropped === 1 ? 'y' : 'ies'} ignored` : ''}`);
    }
  }

  private gate(): SignFeatureGate {
    return this.features ?? new SignFeatureGate();
  }

  /** The providers offered to this user (A1: a provider in preview only to a listed user). */
  offered(user_id: string | null): CloudProviderId[] {
    return offeredCloudProviders((k) => this.gate().isAvailable(k), this.env, user_id);
  }

  private owner(auth: AuthContextType): CloudOwner {
    return { tenant_id: auth.tenant_id, user_id: auth.sub };
  }

  private provider(raw: unknown, requestId: string, user_id: string): CloudProviderId {
    if (!isCloudProvider(raw)) throw refusal('NOT_FOUND', 404, 'Unknown storage provider', 'cloud_provider_unknown', requestId);
    if (!cloudProviderOffered(raw, (k) => this.gate().isAvailable(k), this.env, user_id)) {
      throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'This feature is not available in Aramo Sign yet', 403, { requestId, details: { feature_key: CLOUD_PROVIDER_FEATURE_KEYS[raw] } });
    }
    return raw;
  }

  // ── connections ──

  async list(auth: AuthContextType): Promise<{ providers: CloudProviderView[] }> {
    const offered = this.offered(auth.sub);
    const rows = offered.length === 0 ? [] : await this.repo.listConnections(this.owner(auth));
    return {
      providers: offered.map((p) => {
        const row = rows.find((r) => r.provider === p);
        return {
          provider: p,
          label: CLOUD_PROVIDER_LABELS[p],
          connected: row !== undefined && !staleGoogleGrant(row),
          account_label: row !== undefined && !staleGoogleGrant(row) ? row.account_label : null,
          connected_at: row !== undefined && !staleGoogleGrant(row) ? row.created_at.toISOString() : null,
          folder_choice: OAUTH_SPECS[p].export_folder_choice,
        };
      }),
    };
  }

  async connect(auth: AuthContextType, rawProvider: string, body: { client?: unknown; return_path?: unknown } | undefined, requestId: string, now: Date = new Date()): Promise<{ authorize_url: string }> {
    const provider = this.provider(rawProvider, requestId, auth.sub);
    const client: CloudClientKind = body?.client === 'app' ? 'app' : 'web';
    if (body?.client !== undefined && body.client !== 'web' && body.client !== 'app') {
      throw refusal('VALIDATION_ERROR', 400, 'client must be web or app', 'invalid_client', requestId, { field: 'client' });
    }
    // The web returns to a page of the user's own workspace (default: Settings → Connected
    // storage); the app returns to its URL scheme.
    let return_path: string | null = null;
    if (client === 'web') {
      const workspace = (await this.context.tenantKind(auth.tenant_id, requestId)) === 'BUSINESS' ? 'sign' : 'personal';
      const p = body?.return_path ?? `/${workspace}/settings/storage`;
      if (typeof p !== 'string' || p.length > 200 || !RETURN_PATH.test(p) || !(p === `/${workspace}` || p.startsWith(`/${workspace}/`))) {
        throw refusal('VALIDATION_ERROR', 400, 'return_path must be a page of this workspace', 'invalid_return_path', requestId, { field: 'return_path' });
      }
      return_path = p;
    }
    const creds = cloudCredentials(provider, this.env);
    const base = cloudRedirectBase(this.env);
    if (creds === null || base === null) throw new Error('cloud provider offered without its configuration');
    const state = randomToken();
    const code_verifier = randomToken();
    await this.repo.createState(
      {
        tenant_id: auth.tenant_id,
        user_id: auth.sub,
        provider,
        state_sha256: sha256Hex(state),
        code_verifier_ciphertext: encryptCloudToken(code_verifier, this.env),
        client,
        return_path,
        expires_at: new Date(now.getTime() + CLOUD_STATE_TTL_MS),
      },
      now,
    );
    return { authorize_url: authorizeUrl(provider, creds, { redirect_uri: cloudCallbackUrl(base, provider), state, code_verifier }) };
  }

  /**
   * The provider's redirect. Never throws: always answers with the address to send the
   * browser to, carrying cloud_storage=connected|cancelled|failed and the provider.
   */
  async callback(rawProvider: string, query: { code?: unknown; state?: unknown; error?: unknown }, now: Date = new Date()): Promise<string> {
    const base = cloudRedirectBase(this.env) ?? '';
    const provider = isCloudProvider(rawProvider) ? rawProvider : null;
    const fallback = `${base}/?cloud_storage=failed`;
    if (provider === null || typeof query.state !== 'string' || query.state.length === 0 || query.state.length > 512) return fallback;
    const pending = await this.repo.consumeState(sha256Hex(query.state), provider, now).catch(() => null);
    // A4 — a picker code is never an OAuth state (it is used up here and refused).
    if (pending === null || pending.return_path === GOOGLE_PICKER_MARKER) return fallback;
    const back = (status: 'connected' | 'cancelled' | 'failed'): string => {
      const q = `cloud_storage=${status}&provider=${provider}`;
      if (pending.client === 'app') return `${CLOUD_APP_RETURN_URL}?${q}`;
      return `${base}${pending.return_path ?? '/'}?${q}`;
    };
    if (typeof query.error === 'string' && query.error.length > 0) return back('cancelled');
    if (typeof query.code !== 'string' || query.code.length === 0 || query.code.length > 4096) return back('failed');
    const creds = cloudCredentials(provider, this.env);
    // A1 P-3 — the pending connect's own user: a connect started by a listed user can finish.
    if (creds === null || base === '' || !cloudProviderOffered(provider, (k) => this.gate().isAvailable(k), this.env, pending.user_id)) return back('failed');
    try {
      const code_verifier = decryptCloudToken(pending.code_verifier_ciphertext, this.env);
      const tokens = await exchangeCode(provider, creds, { code: query.code, redirect_uri: cloudCallbackUrl(base, provider), code_verifier }, this.fetchFn, now);
      const account = await cloudDriveClient(provider, tokens.access_token, this.fetchFn)
        .account()
        .catch(() => ({ label: null }));
      await this.repo.upsertConnection(
        { tenant_id: pending.tenant_id, user_id: pending.user_id },
        provider,
        {
          account_label: account.label === null ? null : account.label.slice(0, 320),
          access_token_ciphertext: encryptCloudToken(tokens.access_token, this.env),
          refresh_token_ciphertext: tokens.refresh_token === null ? null : encryptCloudToken(tokens.refresh_token, this.env),
          access_token_expires_at: tokens.expires_at,
          scopes: tokens.scope ?? OAUTH_SPECS[provider].scopes.join(' '),
        },
        now,
      );
      return back('connected');
    } catch (e) {
      this.log.warn(`cloud storage connect failed (${provider}): ${(e as Error).name}`);
      return back('failed');
    }
  }

  async disconnect(auth: AuthContextType, rawProvider: string, requestId: string): Promise<void> {
    // Disconnect works even when the provider was switched off since: the user can always
    // remove their tokens. Only an unknown provider is refused.
    if (!isCloudProvider(rawProvider)) throw refusal('NOT_FOUND', 404, 'Unknown storage provider', 'cloud_provider_unknown', requestId);
    const owner = this.owner(auth);
    const row = await this.repo.getConnection(owner, rawProvider);
    if (row === null) return;
    const creds = cloudCredentials(rawProvider, this.env);
    if (creds !== null) {
      try {
        const access_token = decryptCloudToken(row.access_token_ciphertext, this.env);
        const refresh_token = row.refresh_token_ciphertext === null ? null : decryptCloudToken(row.refresh_token_ciphertext, this.env);
        await revokeGrant(rawProvider, creds, { access_token, refresh_token }, this.fetchFn);
      } catch {
        // Best effort: the tokens are deleted below either way.
      }
    }
    await this.repo.deleteConnection(owner, rawProvider);
    // A6 R-6 — the copies saved there are forgotten; after a reconnect the next save makes one new file.
    await this.repo.deleteSavedCopies(owner, rawProvider);
  }

  // ── an authorized client (refreshing the access token when it is due) ──

  /**
   * The owner's stored grant, decrypted, with a refresh that stores the new tokens. A grant that
   * can't be decrypted, or a Google grant still holding drive.readonly (A4 G-1), is removed and
   * the caller is asked to connect again.
   */
  private async grant(owner: CloudOwner, provider: CloudProviderId, requestId: string, now: Date) {
    const row = await this.repo.getConnection(owner, provider);
    if (row === null) throw refusal('INVALID_REQUEST', 409, `Connect ${CLOUD_PROVIDER_LABELS[provider]} first`, 'cloud_not_connected', requestId, { provider });
    let access: string;
    let refresh: string | null;
    try {
      access = decryptCloudToken(row.access_token_ciphertext, this.env);
      refresh = row.refresh_token_ciphertext === null ? null : decryptCloudToken(row.refresh_token_ciphertext, this.env);
    } catch {
      await this.repo.deleteConnection(owner, provider);
      throw this.reconnect(provider, requestId);
    }
    if (staleGoogleGrant(row)) {
      // Revoke the old (wider) grant at Google too, best effort; the next connect asks for drive.file only.
      const creds = cloudCredentials(provider, this.env);
      if (creds !== null) await revokeGrant(provider, creds, { access_token: access, refresh_token: refresh }, this.fetchFn).catch(() => false);
      await this.repo.deleteConnection(owner, provider);
      throw this.reconnect(provider, requestId);
    }
    const doRefresh = async (): Promise<TokenSet> => {
      const creds = cloudCredentials(provider, this.env);
      if (refresh === null || creds === null) throw new CloudProviderError('unauthorized', null, 'no refresh token');
      const t: TokenSet = await refreshAccessToken(provider, creds, refresh, this.fetchFn, now);
      await this.repo.updateTokens(
        owner,
        provider,
        {
          access_token_ciphertext: encryptCloudToken(t.access_token, this.env),
          ...(t.refresh_token !== null ? { refresh_token_ciphertext: encryptCloudToken(t.refresh_token, this.env) } : {}),
          access_token_expires_at: t.expires_at,
        },
        now,
      );
      if (t.refresh_token !== null) refresh = t.refresh_token;
      return t;
    };
    return { row, access, doRefresh };
  }

  /** A provider error that means the grant is gone: drop the tokens and ask for a new connect. */
  private async grantFailure(owner: CloudOwner, provider: CloudProviderId, e: unknown, requestId: string): Promise<never> {
    if (e instanceof CloudProviderError) {
      if (e.kind === 'unauthorized') {
        await this.repo.deleteConnection(owner, provider).catch(() => undefined);
        throw this.reconnect(provider, requestId);
      }
      throw this.providerHttp(e, requestId);
    }
    throw e;
  }

  private async withClient<T>(auth: AuthContextType, provider: CloudProviderId, requestId: string, fn: (c: CloudDriveClient) => Promise<T>, now: Date = new Date()): Promise<T> {
    const owner = this.owner(auth);
    const g = await this.grant(owner, provider, requestId, now);
    const { row, doRefresh } = g;
    let access = g.access;
    try {
      let refreshed = false;
      if (row.access_token_expires_at !== null && row.access_token_expires_at.getTime() - REFRESH_SKEW_MS <= now.getTime()) {
        access = (await doRefresh()).access_token;
        refreshed = true;
      }
      let out: T;
      try {
        out = await fn(cloudDriveClient(provider, access, this.fetchFn));
      } catch (e) {
        if (!(e instanceof CloudProviderError) || e.kind !== 'unauthorized' || refreshed) throw e;
        out = await fn(cloudDriveClient(provider, (await doRefresh()).access_token, this.fetchFn));
      }
      await this.repo.touch(owner, provider, now).catch(() => undefined);
      return out;
    } catch (e) {
      // The grant is gone (revoked at the provider, expired): the stored tokens are useless.
      return this.grantFailure(owner, provider, e, requestId);
    }
  }

  private reconnect(provider: CloudProviderId, requestId: string): AramoError {
    return refusal('INVALID_REQUEST', 409, `Connect ${CLOUD_PROVIDER_LABELS[provider]} again`, 'cloud_reconnect_required', requestId, { provider });
  }

  private providerHttp(e: CloudProviderError, requestId: string): AramoError {
    if (e.kind === 'not_found') return refusal('NOT_FOUND', 404, 'The file or folder was not found', 'cloud_file_not_found', requestId);
    if (e.kind === 'too_large') return refusal('VALIDATION_ERROR', 413, 'The file is larger than 25 MB', 'cloud_file_too_large', requestId);
    if (e.kind === 'forbidden') return refusal('INVALID_REQUEST', 409, 'The storage provider refused this folder', 'cloud_folder_not_writable', requestId);
    return new AramoError('INTERNAL_ERROR', 'The storage provider did not answer', 502, { requestId, details: { reason: 'cloud_provider_unavailable' } });
  }

  private wordOffered(): boolean {
    return this.wordConversion?.enabled === true;
  }

  // ── Google's picker (A4) ──

  private googleOnly(provider: CloudProviderId, requestId: string): void {
    if (provider !== 'google_drive') throw refusal('VALIDATION_ERROR', 400, 'This storage has no picker', 'cloud_picker_unsupported', requestId, { provider });
  }

  /** A drive.file access token good for at least PICKER_TOKEN_MIN_MS, plus the picker's public settings. */
  private async pickerSessionFor(owner: CloudOwner, requestId: string, now: Date): Promise<GooglePickerSession> {
    const cfg = googlePickerConfig(this.env);
    if (cfg === null) throw new Error('google_drive offered without its picker configuration');
    const g = await this.grant(owner, 'google_drive', requestId, now);
    let access_token = g.access;
    let expires_at = g.row.access_token_expires_at;
    try {
      if (expires_at === null || expires_at.getTime() - PICKER_TOKEN_MIN_MS <= now.getTime()) {
        const t = await g.doRefresh();
        access_token = t.access_token;
        expires_at = t.expires_at;
      }
    } catch (e) {
      return this.grantFailure(owner, 'google_drive', e, requestId);
    }
    await this.repo.touch(owner, 'google_drive', now).catch(() => undefined);
    return {
      access_token,
      expires_at: expires_at?.toISOString() ?? null,
      api_key: cfg.api_key,
      app_id: cfg.app_id,
      mime_types: googlePickerMimeTypes(this.wordOffered()),
      max_files: CLOUD_PICKER_MAX_FILES,
    };
  }

  /** A4 G-2 / G-3 — the signed-in web page opens Google's picker with this. */
  async pickerSession(auth: AuthContextType, rawProvider: string, requestId: string, now: Date = new Date()): Promise<GooglePickerSession> {
    const provider = this.provider(rawProvider, requestId, auth.sub);
    this.googleOnly(provider, requestId);
    return this.pickerSessionFor(this.owner(auth), requestId, now);
  }

  /**
   * A4 G-4 — the app's way to Google's picker: a single-use, 5-minute link to the sign-web page
   * that hosts it. The code travels in the address fragment (never in a request line or a log).
   */
  async pickerLink(auth: AuthContextType, rawProvider: string, requestId: string, now: Date = new Date()): Promise<{ url: string; expires_at: string }> {
    const provider = this.provider(rawProvider, requestId, auth.sub);
    this.googleOnly(provider, requestId);
    const owner = this.owner(auth);
    // Connected first (a stale grant reconnects): the page can't connect on the app's behalf.
    await this.grant(owner, provider, requestId, now);
    const base = cloudRedirectBase(this.env);
    if (base === null) throw new Error('cloud provider offered without its configuration');
    const code = randomToken();
    const expires_at = new Date(now.getTime() + GOOGLE_PICKER_LINK_TTL_MS);
    await this.repo.createState(
      {
        tenant_id: owner.tenant_id,
        user_id: owner.user_id,
        provider,
        state_sha256: sha256Hex(code),
        // No PKCE here; the column is required, so it holds an unused random value.
        code_verifier_ciphertext: encryptCloudToken(randomToken(), this.env),
        client: 'app',
        return_path: GOOGLE_PICKER_MARKER,
        expires_at,
      },
      now,
    );
    return { url: `${base}${GOOGLE_PICKER_PAGE_PATH}#code=${code}`, expires_at: expires_at.toISOString() };
  }

  /**
   * A4 G-4 — the hosted picker page (no Sign session) redeems the app's code once. The code's
   * own user must still be offered Google Drive (A1 P-3, as the OAuth callback).
   */
  async redeemPicker(rawProvider: string, body: { code?: unknown } | undefined, requestId: string, now: Date = new Date()): Promise<GooglePickerSession> {
    if (!isCloudProvider(rawProvider)) throw refusal('NOT_FOUND', 404, 'Unknown storage provider', 'cloud_provider_unknown', requestId);
    this.googleOnly(rawProvider, requestId);
    const expired = () => refusal('NOT_FOUND', 404, 'This link has expired', 'cloud_picker_link_expired', requestId);
    const code = body?.code;
    if (typeof code !== 'string' || !PICKER_CODE.test(code)) throw expired();
    const pending = await this.repo.consumeState(sha256Hex(code), rawProvider, now);
    if (pending === null || pending.return_path !== GOOGLE_PICKER_MARKER) throw expired();
    if (!cloudProviderOffered(rawProvider, (k) => this.gate().isAvailable(k), this.env, pending.user_id)) {
      throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'This feature is not available in Aramo Sign yet', 403, { requestId, details: { feature_key: CLOUD_PROVIDER_FEATURE_KEYS[rawProvider] } });
    }
    return this.pickerSessionFor({ tenant_id: pending.tenant_id, user_id: pending.user_id }, requestId, now);
  }

  // ── browse ──

  async items(
    auth: AuthContextType,
    rawProvider: string,
    q: { folder_id?: unknown; q?: unknown; cursor?: unknown; folders?: unknown; include_word?: unknown; view?: unknown },
    requestId: string,
  ): Promise<{ items: CloudItem[]; next_cursor: string | null }> {
    const provider = this.provider(rawProvider, requestId, auth.sub);
    const text = (v: unknown, max: number, field: string): string | null => {
      if (v === undefined || v === null || v === '') return null;
      if (typeof v !== 'string' || v.length > max) throw refusal('VALIDATION_ERROR', 400, `${field} is invalid`, 'invalid_query', requestId, { field });
      return v;
    };
    const query = text(q.q, MAX_QUERY, 'q')?.trim() || null;
    const folder_id = text(q.folder_id, MAX_ID, 'folder_id');
    const cursor = text(q.cursor, MAX_CURSOR, 'cursor');
    const folders_only = q.folders === '1' || q.folders === 'true';
    // Word only when the upload converts it AND the client says it uploads Word (the web keeps
    // PDF only: C4 parity record).
    const word = (q.include_word === '1' || q.include_word === 'true') && this.wordOffered();
    // A3 §6 — recent / shared, only where the provider has that listing (one table, sign-client).
    // Ignored with a search or a folder (a shared folder is opened with its folder_id).
    let view: CloudView | null = null;
    if (q.view !== undefined && q.view !== null && q.view !== '') {
      if (!isCloudView(q.view)) throw refusal('VALIDATION_ERROR', 400, 'view is invalid', 'invalid_query', requestId, { field: 'view' });
      if (!cloudProviderHasView(provider, q.view)) throw refusal('VALIDATION_ERROR', 400, 'This storage has no such list', 'cloud_view_unsupported', requestId, { field: 'view' });
      if (query === null && folder_id === null && !folders_only) view = q.view;
    }
    return this.withClient(auth, provider, requestId, (c) => c.list({ folder_id, query, cursor, folders_only, extensions: word ? ['pdf', 'docx', 'doc'] : ['pdf'], view }));
  }

  // ── import ──

  async importFile(
    auth: AuthContextType,
    envelope_id: string,
    body: { provider?: unknown; file_id?: unknown } | undefined,
    requestId: string,
    opts: { ifMatch?: string; idempotencyKey?: string } = {},
  ) {
    const provider = this.provider(body?.provider, requestId, auth.sub);
    const file_id = body?.file_id;
    if (typeof file_id !== 'string' || file_id.length === 0 || file_id.length > MAX_ID) throw refusal('VALIDATION_ERROR', 400, 'file_id is required', 'invalid_file_id', requestId, { field: 'file_id' });
    // The same author check the upload makes, before anything is fetched from the provider.
    await this.context.assertCanAuthor(auth, requestId);
    const file = await this.withClient(auth, provider, requestId, async (c) => {
      const meta = await c.metadata(file_id);
      if (meta.kind !== 'file') throw refusal('VALIDATION_ERROR', 400, 'Choose a file, not a folder', 'cloud_not_a_file', requestId);
      const ext = extensionOf(meta.name);
      const word = ext === 'docx' || ext === 'doc';
      const limit = word ? MAX_WORD_BYTES : MAX_PDF_BYTES;
      if (meta.size !== null && meta.size > limit) throw new CloudProviderError('too_large', null, 'declared size over the limit');
      return { name: meta.name, bytes: await c.download(file_id, limit) };
    });
    // The upload decides everything else, exactly as for a file from the device.
    const doc = await this.envelopes.upload(
      auth,
      envelope_id,
      { filename: file.name, title: titleFromFilename(file.name), content_base64: Buffer.from(file.bytes).toString('base64') },
      requestId,
      opts,
    );
    // A6 R-1 — remember where it came from (the document is already added: a failure here only
    // costs the auto-save, never the import).
    await this.repo.recordOrigin(this.owner(auth), envelope_id, doc.id, provider, new Date()).catch((e: unknown) => {
      this.log.warn(`cloud origin not recorded (${provider}): ${(e as Error).name}`);
    });
    return doc;
  }

  // ── export ──

  async exportExecuted(
    auth: AuthContextType,
    envelope_id: string,
    body: { provider?: unknown; folder_id?: unknown; include_certificate?: unknown } | undefined,
    requestId: string,
  ): Promise<CloudExportView> {
    const provider = this.provider(body?.provider, requestId, auth.sub);
    const folder_id = body?.folder_id;
    if (folder_id !== undefined && folder_id !== null && (typeof folder_id !== 'string' || folder_id.length === 0 || folder_id.length > MAX_ID)) {
      throw refusal('VALIDATION_ERROR', 400, 'folder_id is invalid', 'invalid_folder_id', requestId, { field: 'folder_id' });
    }
    if (typeof folder_id === 'string' && !OAUTH_SPECS[provider].export_folder_choice) {
      throw refusal('INVALID_REQUEST', 409, 'This provider saves to the Aramo Sign folder', 'cloud_folder_not_writable', requestId);
    }
    return this.saveSignedCopy(auth, envelope_id, provider, {
      ...(typeof folder_id === 'string' ? { folder_id } : {}),
      include_certificate: body?.include_certificate === true,
      saved_by: 'MANUAL',
      requestId,
    });
  }

  /**
   * A6 R-4 — save the executed copy once per document: a recorded file in the same folder is
   * replaced in place; otherwise (first save, deleted at the provider, another folder) a new
   * file is added and the record follows it. The certificate is keyed by the envelope id.
   */
  private async saveSignedCopy(
    auth: AuthContextType,
    envelope_id: string,
    provider: CloudProviderId,
    o: { folder_id?: string; include_certificate: boolean; saved_by: CloudSavedBy; requestId: string },
    now: Date = new Date(),
  ): Promise<CloudExportView> {
    // The same source and rule as GET envelopes/:id/executed (a COMPLETED, unpurged envelope).
    const bundle = await this.envelopes.executed(auth, envelope_id, o.requestId);
    const files = bundle.documents.map((d) => ({ key: d.envelope_document_id, name: signedCopyName(d.title), bytes: new Uint8Array(Buffer.from(d.executed_base64, 'base64')) }));
    if (o.include_certificate && bundle.certificate !== null && bundle.certificate !== undefined) {
      const cert = bundle.certificate as { certificate_base64?: unknown };
      if (typeof cert.certificate_base64 === 'string') files.push({ key: envelope_id, name: `${bundle.documents[0]?.title ?? 'Envelope'} (certificate).pdf`, bytes: new Uint8Array(Buffer.from(cert.certificate_base64, 'base64')) });
    }
    const owner = this.owner(auth);
    const recorded = new Map((await this.repo.savedCopies(owner, envelope_id, provider)).map((r) => [r.document_id, r]));
    return this.withClient(auth, provider, o.requestId, async (c) => {
      const folder = o.folder_id !== undefined ? await c.folder(o.folder_id) : await c.ensureFolder(CLOUD_EXPORT_FOLDER);
      const saved: CloudExportView['saved'] = [];
      for (const f of files) {
        const rec = recorded.get(f.key);
        let out: { id: string; name: string; web_url: string | null } | null = null;
        let replaced = false;
        if (rec !== undefined && rec.folder_id === folder.id) {
          try {
            out = await c.replace(rec.file_id, f.bytes, 'application/pdf');
            replaced = true;
          } catch (e) {
            // Deleted (or trashed) at the provider: save a new file below.
            if (!(e instanceof CloudProviderError) || e.kind !== 'not_found') throw e;
          }
        }
        if (out === null) out = await c.upload(folder, f.name, f.bytes, 'application/pdf');
        await this.repo.putSavedCopy(owner, envelope_id, provider, { document_id: f.key, file_id: out.id, folder_id: folder.id, name: out.name, web_url: out.web_url, saved_by: o.saved_by }, now);
        saved.push({ name: out.name, web_url: out.web_url, replaced });
      }
      return { provider, folder, saved };
    });
  }

  /** A6 R-5 — the caller's saved copies and auto-saves of one envelope, per provider. */
  async cloudCopies(auth: AuthContextType, envelope_id: string, requestId: string): Promise<{ providers: CloudCopyView[] }> {
    if (!UUID_RE.test(envelope_id)) throw new AramoError('ENVELOPE_NOT_FOUND', `envelope ${envelope_id.slice(0, 64)} not found`, 404, { requestId });
    const owner = this.owner(auth);
    const [copies, jobs] = await Promise.all([this.repo.savedCopies(owner, envelope_id), this.repo.autoSavesFor(owner, envelope_id)]);
    const providers = new Set<string>([...copies.map((c) => c.provider), ...jobs.map((j) => j.provider)]);
    const out: CloudCopyView[] = [];
    for (const p of providers) {
      if (!isCloudProvider(p)) continue;
      const mine = copies.filter((c) => c.provider === p).sort((a, b) => a.saved_at.getTime() - b.saved_at.getTime());
      const latest = mine[mine.length - 1];
      const job = jobs.find((j) => j.provider === p);
      const auto_save = job?.status === 'PENDING' ? 'pending' : job?.status === 'FAILED' ? 'failed' : null;
      out.push({
        provider: p,
        label: CLOUD_PROVIDER_LABELS[p],
        saved:
          latest === undefined
            ? null
            : { saved_at: latest.saved_at.toISOString(), web_url: mine[0]?.web_url ?? null, files: mine.length, saved_by: latest.saved_by === 'AUTO' ? 'AUTO' : 'MANUAL' },
        // A copy saved by hand after a failed auto-save supersedes the failure.
        auto_save: auto_save === 'failed' && latest !== undefined ? null : auto_save,
        reason: auto_save === 'failed' && latest === undefined ? (job?.reason ?? null) : null,
      });
    }
    return { providers: out };
  }

  // ── A6 R-2 auto-save (run by SignCloudSaveBackWorker) ──

  /** One auto-save job: the outcome to record. Never throws. */
  async runAutoSave(job: CloudAutoSaveRow, now: Date = new Date()): Promise<{ status: 'DONE' | 'SKIPPED' | 'FAILED' | 'PENDING'; reason: string | null; attempts: number; next_attempt_at: Date }> {
    const owner: CloudOwner = { tenant_id: job.tenant_id, user_id: job.user_id };
    const attempts = job.attempts + 1;
    const done = (status: 'DONE' | 'SKIPPED' | 'FAILED', reason: string | null) => ({ status, reason, attempts, next_attempt_at: now });
    if (!isCloudProvider(job.provider)) return done('SKIPPED', 'cloud_provider_unknown');
    const provider = job.provider;
    if (!this.offered(job.user_id).includes(provider)) return done('SKIPPED', 'provider_not_offered');
    if (!(await this.repo.saveBackEnabled(owner))) return done('SKIPPED', 'setting_off');
    if ((await this.repo.getConnection(owner, provider)) === null) return done('SKIPPED', 'cloud_not_connected');
    // The user who imported the document reads the envelope under their own rule (owner, or a
    // Business admin), exactly as a request of theirs would.
    const auth: AuthContextType = {
      sub: job.user_id,
      consumer_type: 'sign',
      actor_kind: 'user',
      tenant_id: job.tenant_id,
      scopes: ['sign:envelope:read'],
      iat: Math.floor(now.getTime() / 1000),
      exp: Math.floor(now.getTime() / 1000) + 300,
    } as AuthContextType;
    try {
      await this.saveSignedCopy(auth, job.envelope_id, provider, { include_certificate: false, saved_by: 'AUTO', requestId: `cloud-save-back-${job.id}` }, now);
      return done('DONE', null);
    } catch (e) {
      const reason = e instanceof AramoError ? ((e.context.details as { reason?: unknown } | undefined)?.reason as string | undefined) : undefined;
      const status = e instanceof AramoError ? e.statusCode : 0;
      if (reason === 'cloud_reconnect_required' || reason === 'cloud_not_connected') return done('FAILED', reason);
      // The envelope is gone, purged or not readable by this user: nothing to save.
      if (status === 404 || status === 409 || status === 410) return done('SKIPPED', reason ?? 'envelope_unavailable');
      if (attempts >= MAX_AUTO_SAVE_ATTEMPTS) return done('FAILED', reason ?? 'cloud_provider_unavailable');
      this.log.warn(`cloud auto-save attempt ${attempts} failed (${provider}): ${(e as Error).name}`);
      return { status: 'PENDING', reason: reason ?? 'cloud_provider_unavailable', attempts, next_attempt_at: new Date(now.getTime() + backoffMs(attempts)) };
    }
  }
}
