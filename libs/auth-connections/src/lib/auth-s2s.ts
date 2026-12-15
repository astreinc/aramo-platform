import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / R-5 and PO ruling H1 (2026-12-15) —
// auth-service's inbound service-to-service request scheme `aramo-auth-s2s-v1`. The sign-in link data
// (ExternalIdentity, ExternalIdentityIdp, PendingIdentityLink) is auth-service's own; other services reach
// it only through auth-service's private /internal/auth/ routes, signed with this scheme.
//
// The construction mirrors aramo-org-s2s-v2 (libs/org-connections org-s2s.ts) with its own scheme string,
// headers and keys, so an organization (or Sign) request can never be replayed as an auth request:
//
//   - The caller is part of what is signed: the canonical string is
//       aramo-auth-s2s-v1 \n <caller> \n <METHOD> \n <path> \n <normalized query> \n <timestamp>
//     and the header `x-aramo-auth-s2s-caller` names it (org | sign).
//   - One key per caller (AUTH_S2S_KEY_ENV). Each service holds only the keys it uses; auth-service
//     verifies with the key OF THE DECLARED CALLER, so one caller's key never opens another's route.
//   - Each internal route lists its callers (AUTH_S2S_ROUTE_CALLERS). An unknown caller, or a caller not
//     on the route's list, is refused (403) before the signature is checked; a bad, stale or missing
//     signature is 401; an unset verifying key 503 (and auth-service refuses to boot without its keys).
//   - A POST body is bound by the signed query parameter body_sha256 (canonical JSON, the org precedent).
//
// HMAC-SHA256, ±300 s, constant-time compare. Private network only; nginx never exposes /internal/.

export const AUTH_S2S_SCHEME = 'aramo-auth-s2s-v1';
export const AUTH_S2S_CALLER_HEADER = 'x-aramo-auth-s2s-caller';
export const AUTH_S2S_TIMESTAMP_HEADER = 'x-aramo-auth-s2s-timestamp';
export const AUTH_S2S_SIGNATURE_HEADER = 'x-aramo-auth-s2s-signature';
export const AUTH_S2S_TIMESTAMP_TOLERANCE_SEC = 300;
export const AUTH_S2S_BODY_DIGEST_PARAM = 'body_sha256';

export const AUTH_S2S_CALLERS = ['org', 'sign'] as const;
/** Who signs an auth S2S request: org-service (account retirement, H1) or sign-service (sign-in provider read). */
export type AuthS2sCaller = (typeof AUTH_S2S_CALLERS)[number];

/** The key of each direction. */
export const AUTH_S2S_KEY_ENV: Readonly<Record<AuthS2sCaller, string>> = {
  org: 'AUTH_S2S_KEY_ORG', // org-service → auth-service (sign-in link facts + removal, H1)
  sign: 'AUTH_S2S_KEY_SIGN', // sign-service → auth-service (the recorded sign-in providers of a user)
};

/** The keys each service holds, and refuses to boot without (an unset key is never "skip"). */
export const AUTH_S2S_SERVICE_KEYS = {
  'auth-service': [AUTH_S2S_KEY_ENV.org, AUTH_S2S_KEY_ENV.sign],
  'org-service': [AUTH_S2S_KEY_ENV.org],
  'sign-service': [AUTH_S2S_KEY_ENV.sign],
} as const satisfies Record<string, readonly string[]>;
export type AuthS2sKeyHolder = keyof typeof AUTH_S2S_SERVICE_KEYS;

export function isAuthS2sCaller(v: unknown): v is AuthS2sCaller {
  return typeof v === 'string' && (AUTH_S2S_CALLERS as readonly string[]).includes(v);
}

/** The caller's key from the environment; undefined when unset or empty. */
export function authS2sKey(caller: AuthS2sCaller, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[AUTH_S2S_KEY_ENV[caller]];
  return v === undefined || v.length === 0 ? undefined : v;
}

/** The names of the keys a service needs that are unset (empty = all present). */
export function missingAuthS2sKeys(service: AuthS2sKeyHolder, env: NodeJS.ProcessEnv = process.env): string[] {
  return AUTH_S2S_SERVICE_KEYS[service].filter((name) => {
    const v = env[name];
    return v === undefined || v.length === 0;
  });
}

/** Boot check: throws (the service does not start) when any of its keys is unset. Never prints a value. */
export function assertAuthS2sKeys(service: AuthS2sKeyHolder, env: NodeJS.ProcessEnv = process.env): void {
  const missing = missingAuthS2sKeys(service, env);
  if (missing.length > 0) {
    throw new Error(`${service} refuses to start: auth service-to-service key(s) not set: ${missing.join(', ')}`);
  }
}

export type AuthS2sVerifyReason = 'MISSING' | 'UNKNOWN_CALLER' | 'CALLER_NOT_ALLOWED' | 'NO_SECRET' | 'MALFORMED' | 'STALE' | 'BAD_SIGNATURE';

export type AuthS2sVerifyResult = { ok: true; caller: AuthS2sCaller } | { ok: false; reason: AuthS2sVerifyReason };

/** The HTTP status of a refusal: 403 for a caller the route does not take, 503 unconfigured, else 401. */
export function authS2sRefusalStatus(reason: AuthS2sVerifyReason): 401 | 403 | 503 {
  if (reason === 'UNKNOWN_CALLER' || reason === 'CALLER_NOT_ALLOWED') return 403;
  if (reason === 'NO_SECRET') return 503;
  return 401;
}

// Sorted, re-encoded query; a repeated key cannot be signed (null).
export function normalizeAuthS2sQuery(rawQuery: string): string | null {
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
  return [AUTH_S2S_SCHEME, caller, method.toUpperCase(), path, query, timestamp].join('\n');
}

function signature(text: string, secret: string): string {
  return createHmac('sha256', secret).update(text, 'utf8').digest('base64');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** The body digest a signed POST carries in its query (hex SHA-256 of the canonical JSON). */
export function authS2sBodyDigest(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

export function signAuthServiceRequest(input: { method: string; url: string; caller: AuthS2sCaller; secret: string; nowSec: number }): Record<string, string> {
  const u = new URL(input.url);
  const query = normalizeAuthS2sQuery(u.search);
  if (query === null) throw new Error('auth s2s: repeated query parameter cannot be signed');
  const timestamp = String(Math.floor(input.nowSec));
  return {
    [AUTH_S2S_CALLER_HEADER]: input.caller,
    [AUTH_S2S_TIMESTAMP_HEADER]: timestamp,
    [AUTH_S2S_SIGNATURE_HEADER]: signature(canonical(input.caller, input.method, u.pathname, query, timestamp), input.secret),
  };
}

export function verifyAuthServiceRequest(input: {
  method: string;
  path: string;
  rawQuery: string;
  callerHeader: string | undefined;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  /** The route's caller list (AUTH_S2S_ROUTE_CALLERS); an empty list refuses everyone. */
  allowedCallers: readonly AuthS2sCaller[];
  /** auth-service's key for a caller (undefined: it holds none for that caller). */
  keyFor: (caller: AuthS2sCaller) => string | undefined;
  nowSec: number;
  toleranceSec?: number;
}): AuthS2sVerifyResult {
  const tolerance = input.toleranceSec ?? AUTH_S2S_TIMESTAMP_TOLERANCE_SEC;
  const declared = input.callerHeader;
  if (declared === undefined || declared.length === 0) return { ok: false, reason: 'MISSING' };
  // The caller is checked BEFORE the signature: unknown or not on the route's list ⇒ 403.
  if (!isAuthS2sCaller(declared)) return { ok: false, reason: 'UNKNOWN_CALLER' };
  if (!input.allowedCallers.includes(declared)) return { ok: false, reason: 'CALLER_NOT_ALLOWED' };
  const secret = input.keyFor(declared);
  if (secret === undefined || secret.length === 0) return { ok: false, reason: 'NO_SECRET' };
  const ts = input.timestampHeader;
  const sig = input.signatureHeader;
  if (ts === undefined || ts.length === 0 || sig === undefined || sig.length === 0) return { ok: false, reason: 'MISSING' };
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: 'MALFORMED' };
  if (Math.abs(input.nowSec - Number(ts)) > tolerance) return { ok: false, reason: 'STALE' };
  if (!input.path.startsWith('/') || input.path.includes('?')) return { ok: false, reason: 'MALFORMED' };
  const query = normalizeAuthS2sQuery(input.rawQuery);
  if (query === null) return { ok: false, reason: 'MALFORMED' };
  const expected = Buffer.from(signature(canonical(declared, input.method, input.path, query, ts), secret), 'utf8');
  const provided = Buffer.from(sig, 'utf8');
  if (expected.length !== provided.length) return { ok: false, reason: 'BAD_SIGNATURE' };
  return timingSafeEqual(expected, provided) ? { ok: true, caller: declared } : { ok: false, reason: 'BAD_SIGNATURE' };
}
