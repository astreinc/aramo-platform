import { createHmac, timingSafeEqual } from 'node:crypto';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-2 — the commerce service-to-service request scheme
// `aramo-commerce-s2s-v1`. Every other service reaches plans, subscriptions, plan access,
// allowances, seats and usage only through commerce-service's signed /internal/commerce/ routes.
//
//   - The caller is part of what is signed: the canonical string is
//       aramo-commerce-s2s-v1 \n <caller> \n <METHOD> \n <path> \n <normalized query> \n <timestamp>
//     and the header `x-aramo-commerce-s2s-caller` names it (ats | sign | org | documents | platform).
//   - One key per caller (COMMERCE_S2S_KEY_ENV). Each calling service holds only its own key;
//     commerce-service holds all of them and picks the key BY THE DECLARED CALLER, so one product's
//     key never opens a route another product may call.
//   - Each internal route lists its callers (COMMERCE_S2S_ROUTE_CALLERS). An unknown caller, or a
//     caller not on the route's list, is refused (403) before the signature is checked; a bad, stale
//     or missing signature is 401; an unset key is 503.
//
// HMAC-SHA256, ±300 s, constant-time compare: the same construction as aramo-org-s2s-v2
// (libs/org-connections org-s2s.ts), with its own scheme string, headers and keys, so an
// organization request can never be replayed as a commerce request (or the other way round).
// Private network only; nginx never exposes /internal/.

export const COMMERCE_S2S_SCHEME = 'aramo-commerce-s2s-v1';
export const COMMERCE_S2S_CALLER_HEADER = 'x-aramo-commerce-s2s-caller';
export const COMMERCE_S2S_TIMESTAMP_HEADER = 'x-aramo-commerce-s2s-timestamp';
export const COMMERCE_S2S_SIGNATURE_HEADER = 'x-aramo-commerce-s2s-signature';
export const COMMERCE_S2S_TIMESTAMP_TOLERANCE_SEC = 300;

export const COMMERCE_S2S_CALLERS = ['ats', 'sign', 'org', 'documents', 'platform'] as const;
/** Who signs a commerce S2S request. */
export type CommerceS2sCaller = (typeof COMMERCE_S2S_CALLERS)[number];

/** The key of each caller (R-2 key table). */
export const COMMERCE_S2S_KEY_ENV: Readonly<Record<CommerceS2sCaller, string>> = {
  ats: 'COMMERCE_S2S_KEY_ATS', // ats-service → commerce-service
  sign: 'COMMERCE_S2S_KEY_SIGN', // sign-service → commerce-service
  org: 'COMMERCE_S2S_KEY_ORG', // org-service → commerce-service
  documents: 'COMMERCE_S2S_KEY_DOCUMENTS', // documents-service → commerce-service
  platform: 'COMMERCE_S2S_KEY_PLATFORM', // platform-admin → commerce-service
};

/**
 * The keys each service holds, and refuses to boot without (an unset key is never "skip").
 * commerce-service holds every caller's key; each caller holds only its own (S2: every caller reads
 * plan access). The talent-intake-worker runs the ATS image and signs as `ats`.
 */
export const COMMERCE_S2S_SERVICE_KEYS = {
  'commerce-service': [
    COMMERCE_S2S_KEY_ENV.ats,
    COMMERCE_S2S_KEY_ENV.sign,
    COMMERCE_S2S_KEY_ENV.org,
    COMMERCE_S2S_KEY_ENV.documents,
    COMMERCE_S2S_KEY_ENV.platform,
  ],
  'ats-service': [COMMERCE_S2S_KEY_ENV.ats],
  'talent-intake-worker': [COMMERCE_S2S_KEY_ENV.ats],
  'sign-service': [COMMERCE_S2S_KEY_ENV.sign],
  'org-service': [COMMERCE_S2S_KEY_ENV.org],
  'documents-service': [COMMERCE_S2S_KEY_ENV.documents],
  'platform-admin': [COMMERCE_S2S_KEY_ENV.platform],
} as const satisfies Record<string, readonly string[]>;
export type CommerceS2sKeyHolder = keyof typeof COMMERCE_S2S_SERVICE_KEYS;

export function isCommerceS2sCaller(v: unknown): v is CommerceS2sCaller {
  return typeof v === 'string' && (COMMERCE_S2S_CALLERS as readonly string[]).includes(v);
}

/** The caller's key from the environment; undefined when unset or empty. */
export function commerceS2sKey(caller: CommerceS2sCaller, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[COMMERCE_S2S_KEY_ENV[caller]];
  return v === undefined || v.length === 0 ? undefined : v;
}

/** The names of the keys a service needs that are unset (empty = all present). */
export function missingCommerceS2sKeys(service: CommerceS2sKeyHolder, env: NodeJS.ProcessEnv = process.env): string[] {
  return COMMERCE_S2S_SERVICE_KEYS[service].filter((name) => {
    const v = env[name];
    return v === undefined || v.length === 0;
  });
}

/** Boot check: throws (the service does not start) when any of its keys is unset. Never prints a value. */
export function assertCommerceS2sKeys(service: CommerceS2sKeyHolder, env: NodeJS.ProcessEnv = process.env): void {
  const missing = missingCommerceS2sKeys(service, env);
  if (missing.length > 0) {
    throw new Error(`${service} refuses to start: commerce service-to-service key(s) not set: ${missing.join(', ')}`);
  }
}

export type CommerceS2sVerifyReason =
  | 'MISSING'
  | 'UNKNOWN_CALLER'
  | 'CALLER_NOT_ALLOWED'
  | 'NO_SECRET'
  | 'MALFORMED'
  | 'STALE'
  | 'BAD_SIGNATURE';

export type CommerceS2sVerifyResult = { ok: true; caller: CommerceS2sCaller } | { ok: false; reason: CommerceS2sVerifyReason };

/** The HTTP status of a refusal: 403 for a caller the route does not take, 503 unconfigured, else 401. */
export function commerceS2sRefusalStatus(reason: CommerceS2sVerifyReason): 401 | 403 | 503 {
  if (reason === 'UNKNOWN_CALLER' || reason === 'CALLER_NOT_ALLOWED') return 403;
  if (reason === 'NO_SECRET') return 503;
  return 401;
}

// Sorted, re-encoded query; a repeated key cannot be signed (null).
export function normalizeCommerceS2sQuery(rawQuery: string): string | null {
  const q = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
  if (q.length === 0) return '';
  const pairs: [string, string][] = [];
  const seen = new Set<string>();
  for (const [k, v] of new URLSearchParams(q)) {
    if (seen.has(k)) return null;
    seen.add(k);
    pairs.push([k, v]);
  }
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

function canonical(caller: string, method: string, path: string, query: string, timestamp: string): string {
  return [COMMERCE_S2S_SCHEME, caller, method.toUpperCase(), path, query, timestamp].join('\n');
}

function signature(text: string, secret: string): string {
  return createHmac('sha256', secret).update(text, 'utf8').digest('base64');
}

export function signCommerceServiceRequest(input: {
  method: string;
  url: string;
  caller: CommerceS2sCaller;
  secret: string;
  nowSec: number;
}): Record<string, string> {
  const u = new URL(input.url);
  const query = normalizeCommerceS2sQuery(u.search);
  if (query === null) throw new Error('commerce s2s: repeated query parameter cannot be signed');
  const timestamp = String(Math.floor(input.nowSec));
  return {
    [COMMERCE_S2S_CALLER_HEADER]: input.caller,
    [COMMERCE_S2S_TIMESTAMP_HEADER]: timestamp,
    [COMMERCE_S2S_SIGNATURE_HEADER]: signature(canonical(input.caller, input.method, u.pathname, query, timestamp), input.secret),
  };
}

export function verifyCommerceServiceRequest(input: {
  method: string;
  path: string;
  rawQuery: string;
  callerHeader: string | undefined;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  /** The route's caller list (COMMERCE_S2S_ROUTE_CALLERS); an empty list refuses everyone. */
  allowedCallers: readonly CommerceS2sCaller[];
  /** commerce-service's key for a caller (undefined: unset). */
  keyFor: (caller: CommerceS2sCaller) => string | undefined;
  nowSec: number;
  toleranceSec?: number;
}): CommerceS2sVerifyResult {
  const tolerance = input.toleranceSec ?? COMMERCE_S2S_TIMESTAMP_TOLERANCE_SEC;
  const declared = input.callerHeader;
  if (declared === undefined || declared.length === 0) return { ok: false, reason: 'MISSING' };
  // The caller is checked BEFORE the signature: unknown or not on the route's list ⇒ 403.
  if (!isCommerceS2sCaller(declared)) return { ok: false, reason: 'UNKNOWN_CALLER' };
  if (!input.allowedCallers.includes(declared)) return { ok: false, reason: 'CALLER_NOT_ALLOWED' };
  const secret = input.keyFor(declared);
  if (secret === undefined || secret.length === 0) return { ok: false, reason: 'NO_SECRET' };
  const ts = input.timestampHeader;
  const sig = input.signatureHeader;
  if (ts === undefined || ts.length === 0 || sig === undefined || sig.length === 0) return { ok: false, reason: 'MISSING' };
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: 'MALFORMED' };
  if (Math.abs(input.nowSec - Number(ts)) > tolerance) return { ok: false, reason: 'STALE' };
  if (!input.path.startsWith('/') || input.path.includes('?')) return { ok: false, reason: 'MALFORMED' };
  const query = normalizeCommerceS2sQuery(input.rawQuery);
  if (query === null) return { ok: false, reason: 'MALFORMED' };
  const expected = Buffer.from(signature(canonical(declared, input.method, input.path, query, ts), secret), 'utf8');
  const provided = Buffer.from(sig, 'utf8');
  if (expected.length !== provided.length) return { ok: false, reason: 'BAD_SIGNATURE' };
  return timingSafeEqual(expected, provided) ? { ok: true, caller: declared } : { ok: false, reason: 'BAD_SIGNATURE' };
}
