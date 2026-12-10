import { CLOUD_PROVIDERS, CLOUD_PROVIDER_FEATURE_KEYS, type CloudProviderId } from '@aramo/sign-client';
import type { OAuthClientCredentials } from '@aramo/sign-cloud-storage';
import { FEATURE_PREVIEW } from '@aramo/subscription';

import { cloudTokenKeyAvailable } from './cloud-token-crypto.js';

// SIGN-FREE-PARITY-1 S6 — when a provider is offered. ALL of:
//   1. its launch key (sign.cloud_<provider>) is AVAILABLE (libs/subscription; NOT_AVAILABLE
//      until the PO authorizes it), OR — Amendment A1 (LOCKED ce3c3eff) — the key is in
//      FEATURE_PREVIEW and the caller's Aramo user id is listed in SIGN_CLOUD_PREVIEW_USERS,
//   2. its OAuth app is configured: SIGN_CLOUD_<PROVIDER>_CLIENT_ID and _CLIENT_SECRET,
//   3. SIGN_CLOUD_TOKEN_KEY is set (tokens can be stored encrypted),
//   4. the public base the provider redirects back to is known: SIGN_CLOUD_REDIRECT_BASE_URL,
//      else ARAMO_SIGN_BASE_URL, else SIGN_WEB_BASE_URL (https://sign.aramo.ai).
// Every route checks the same rule; the sender context reports the same list.

export const CLOUD_ENV_PREFIX: Readonly<Record<CloudProviderId, string>> = {
  google_drive: 'SIGN_CLOUD_GOOGLE_DRIVE',
  onedrive: 'SIGN_CLOUD_ONEDRIVE',
  dropbox: 'SIGN_CLOUD_DROPBOX',
  box: 'SIGN_CLOUD_BOX',
};

/** Where the Aramo Sign app gets the connect result (its registered URL scheme). */
export const CLOUD_APP_RETURN_URL = 'aramosign://cloud-storage';

const trimmed = (v: string | undefined): string | null => (v === undefined || v.trim() === '' ? null : v.trim());

export function cloudCredentials(provider: CloudProviderId, env: NodeJS.ProcessEnv = process.env): OAuthClientCredentials | null {
  const id = trimmed(env[`${CLOUD_ENV_PREFIX[provider]}_CLIENT_ID`]);
  const secret = trimmed(env[`${CLOUD_ENV_PREFIX[provider]}_CLIENT_SECRET`]);
  return id === null || secret === null ? null : { client_id: id, client_secret: secret };
}

/** The public https origin of Aramo Sign (no trailing slash), or null. */
export function cloudRedirectBase(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = trimmed(env['SIGN_CLOUD_REDIRECT_BASE_URL']) ?? trimmed(env['ARAMO_SIGN_BASE_URL']) ?? trimmed(env['SIGN_WEB_BASE_URL']);
  if (raw === null) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  // Providers accept only https redirect URLs (http only for a local stack on localhost).
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))) return null;
  return `${u.protocol}//${u.host}`;
}

export function cloudCallbackUrl(base: string, provider: CloudProviderId): string {
  return `${base}/v1/sign/sender/cloud-storage/${provider}/callback`;
}

export const CLOUD_PREVIEW_USERS_ENV = 'SIGN_CLOUD_PREVIEW_USERS';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A1 P-2 — SIGN_CLOUD_PREVIEW_USERS: comma-separated Aramo user ids (UUIDs, any case).
 * Malformed entries are dropped (reported in `dropped`); an empty or malformed value lists
 * nobody — never "everyone".
 */
export function cloudPreviewUsers(env: NodeJS.ProcessEnv = process.env): { users: ReadonlySet<string>; dropped: number } {
  const entries = (env[CLOUD_PREVIEW_USERS_ENV] ?? '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => s !== '');
  const users = new Set(entries.filter((s) => UUID_RE.test(s)));
  return { users, dropped: entries.filter((s) => !UUID_RE.test(s)).length };
}

/** Condition 1: launched for everyone, or in preview for this user (A1 P-3). */
function cloudProviderLaunched(
  provider: CloudProviderId,
  isAvailable: (featureKey: string) => boolean,
  env: NodeJS.ProcessEnv,
  user_id: string | null,
  preview: Readonly<Record<string, boolean>>,
): boolean {
  const key = CLOUD_PROVIDER_FEATURE_KEYS[provider];
  if (isAvailable(key)) return true;
  return preview[key] === true && user_id !== null && cloudPreviewUsers(env).users.has(user_id.toLowerCase());
}

/**
 * The one rule (A1 P-3). `user_id` is the caller (or the user of a pending connect); null =
 * no user, so nothing in preview is offered.
 */
export function cloudProviderOffered(
  provider: CloudProviderId,
  isAvailable: (featureKey: string) => boolean,
  env: NodeJS.ProcessEnv = process.env,
  user_id: string | null = null,
  preview: Readonly<Record<string, boolean>> = FEATURE_PREVIEW,
): boolean {
  return (
    cloudProviderLaunched(provider, isAvailable, env, user_id, preview) &&
    cloudCredentials(provider, env) !== null &&
    cloudTokenKeyAvailable(env) &&
    cloudRedirectBase(env) !== null
  );
}

/** The providers offered right now to `user_id`, in display order. */
export function offeredCloudProviders(
  isAvailable: (featureKey: string) => boolean,
  env: NodeJS.ProcessEnv = process.env,
  user_id: string | null = null,
  preview: Readonly<Record<string, boolean>> = FEATURE_PREVIEW,
): CloudProviderId[] {
  return CLOUD_PROVIDERS.filter((p) => cloudProviderOffered(p, isAvailable, env, user_id, preview));
}
