import { createHmac, timingSafeEqual } from 'node:crypto';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-1 (D-1 (a)) — the
// organization service-to-service request scheme `aramo-org-s2s-v2`. It replaces v1 in one cut:
// nothing signs or accepts v1 afterwards.
//
//   - The caller is part of what is signed: the canonical string is
//       aramo-org-s2s-v2 \n <caller> \n <METHOD> \n <path> \n <normalized query> \n <timestamp>
//     and the header `x-aramo-org-s2s-caller` names it (ats | sign | documents | auth | platform | org).
//     D-7(b) (LOCKED) R-1 adds `auth` (auth-service) and `platform` (platform-admin): both call the
//     authorization endpoint, each with its own key. COMMERCE-OWNER-1 (LOCKED bddec0fe) F-5 adds
//     `commerce` (commerce-service) with its own key ORG_S2S_KEY_COMMERCE; its routes are listed in S4.
//   - One key per direction (ORG_S2S_KEY_ENV). Each service holds only the keys it uses; the
//     verifier picks the key BY THE DECLARED CALLER, so one product's key never opens a route that
//     another product may call.
//   - Each internal route lists its callers (ORG_S2S_ROUTE_CALLERS). An unknown caller, or a caller
//     not on the route's list, is refused (403) before the signature is checked; a bad, stale or
//     missing signature is 401.
//
// HMAC-SHA256, ±300 s, constant-time compare. The same construction as the aramo-sign-s2s-v1
// precedent (libs/documents-contracts esign-service-request-auth.ts), with its own scheme string,
// headers and keys, so a Sign request can never be replayed as an organization request (or the
// other way round). Private network only; nginx never exposes /internal/.

export const ORG_S2S_SCHEME = 'aramo-org-s2s-v2';
export const ORG_S2S_CALLER_HEADER = 'x-aramo-org-s2s-caller';
export const ORG_S2S_TIMESTAMP_HEADER = 'x-aramo-org-s2s-timestamp';
export const ORG_S2S_SIGNATURE_HEADER = 'x-aramo-org-s2s-signature';
export const ORG_S2S_TIMESTAMP_TOLERANCE_SEC = 300;

export const ORG_S2S_CALLERS = ['ats', 'sign', 'documents', 'auth', 'platform', 'commerce', 'org'] as const;
/** Who signs an organization S2S request. `org` is org-service calling ats-service. */
export type OrgS2sCaller = (typeof ORG_S2S_CALLERS)[number];
/** The products that call org-service's internal routes. */
export type OrgS2sProductCaller = Exclude<OrgS2sCaller, 'org'>;

/** The key of each direction (A2-1 key table). */
export const ORG_S2S_KEY_ENV: Readonly<Record<OrgS2sCaller, string>> = {
  sign: 'ORG_S2S_KEY_SIGN', // sign-service → org-service
  ats: 'ORG_S2S_KEY_ATS', // ats-service → org-service
  documents: 'ORG_S2S_KEY_DOCUMENTS', // documents-service → org-service
  auth: 'ORG_S2S_KEY_AUTH', // auth-service → org-service (D-7(b) R-1)
  platform: 'ORG_S2S_KEY_PLATFORM', // platform-admin → org-service (D-7(b) R-1)
  commerce: 'ORG_S2S_KEY_COMMERCE', // commerce-service → org-service (COMMERCE-OWNER-1 F-5)
  org: 'ORG_TO_ATS_S2S_KEY', // org-service → ats-service (the financials-audit setting read)
};

/** The keys each service holds, and refuses to boot without (A2-1: an unset key is never "skip"). */
export const ORG_S2S_SERVICE_KEYS = {
  'org-service': [
    ORG_S2S_KEY_ENV.sign,
    ORG_S2S_KEY_ENV.ats,
    ORG_S2S_KEY_ENV.documents,
    ORG_S2S_KEY_ENV.auth,
    ORG_S2S_KEY_ENV.platform,
    ORG_S2S_KEY_ENV.commerce,
    ORG_S2S_KEY_ENV.org,
  ],
  'sign-service': [ORG_S2S_KEY_ENV.sign],
  'ats-service': [ORG_S2S_KEY_ENV.ats, ORG_S2S_KEY_ENV.org],
  'documents-service': [ORG_S2S_KEY_ENV.documents],
  'auth-service': [ORG_S2S_KEY_ENV.auth],
  'platform-admin': [ORG_S2S_KEY_ENV.platform],
  'commerce-service': [ORG_S2S_KEY_ENV.commerce],
} as const satisfies Record<string, readonly string[]>;
export type OrgS2sKeyHolder = keyof typeof ORG_S2S_SERVICE_KEYS;

export function isOrgS2sCaller(v: unknown): v is OrgS2sCaller {
  return typeof v === 'string' && (ORG_S2S_CALLERS as readonly string[]).includes(v);
}

/** The caller's key from the environment; undefined when unset or empty. */
export function orgS2sKey(caller: OrgS2sCaller, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[ORG_S2S_KEY_ENV[caller]];
  return v === undefined || v.length === 0 ? undefined : v;
}

/** The names of the keys a service needs that are unset (empty = all present). */
export function missingOrgS2sKeys(service: OrgS2sKeyHolder, env: NodeJS.ProcessEnv = process.env): string[] {
  return ORG_S2S_SERVICE_KEYS[service].filter((name) => {
    const v = env[name];
    return v === undefined || v.length === 0;
  });
}

/** Boot check: throws (the service does not start) when any of its keys is unset. Never prints a value. */
export function assertOrgS2sKeys(service: OrgS2sKeyHolder, env: NodeJS.ProcessEnv = process.env): void {
  const missing = missingOrgS2sKeys(service, env);
  if (missing.length > 0) {
    throw new Error(`${service} refuses to start: organization service-to-service key(s) not set: ${missing.join(', ')}`);
  }
}

export type OrgS2sVerifyReason =
  | 'MISSING'
  | 'UNKNOWN_CALLER'
  | 'CALLER_NOT_ALLOWED'
  | 'NO_SECRET'
  | 'MALFORMED'
  | 'STALE'
  | 'BAD_SIGNATURE';

export type OrgS2sVerifyResult = { ok: true; caller: OrgS2sCaller } | { ok: false; reason: OrgS2sVerifyReason };

/** The HTTP status of a refusal: 403 for a caller the route does not take, 503 unconfigured, else 401. */
export function orgS2sRefusalStatus(reason: OrgS2sVerifyReason): 401 | 403 | 503 {
  if (reason === 'UNKNOWN_CALLER' || reason === 'CALLER_NOT_ALLOWED') return 403;
  if (reason === 'NO_SECRET') return 503;
  return 401;
}

// Sorted, re-encoded query; a repeated key cannot be signed (null).
export function normalizeOrgS2sQuery(rawQuery: string): string | null {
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
  return [ORG_S2S_SCHEME, caller, method.toUpperCase(), path, query, timestamp].join('\n');
}

function signature(text: string, secret: string): string {
  return createHmac('sha256', secret).update(text, 'utf8').digest('base64');
}

export function signOrgServiceRequest(input: {
  method: string;
  url: string;
  caller: OrgS2sCaller;
  secret: string;
  nowSec: number;
}): Record<string, string> {
  const u = new URL(input.url);
  const query = normalizeOrgS2sQuery(u.search);
  if (query === null) throw new Error('org s2s: repeated query parameter cannot be signed');
  const timestamp = String(Math.floor(input.nowSec));
  return {
    [ORG_S2S_CALLER_HEADER]: input.caller,
    [ORG_S2S_TIMESTAMP_HEADER]: timestamp,
    [ORG_S2S_SIGNATURE_HEADER]: signature(canonical(input.caller, input.method, u.pathname, query, timestamp), input.secret),
  };
}

export function verifyOrgServiceRequest(input: {
  method: string;
  path: string;
  rawQuery: string;
  callerHeader: string | undefined;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  /** The route's caller list (ORG_S2S_ROUTE_CALLERS); an empty list refuses everyone. */
  allowedCallers: readonly OrgS2sCaller[];
  /** The verifying service's key for a caller (undefined: it holds none for that caller). */
  keyFor: (caller: OrgS2sCaller) => string | undefined;
  nowSec: number;
  toleranceSec?: number;
}): OrgS2sVerifyResult {
  const tolerance = input.toleranceSec ?? ORG_S2S_TIMESTAMP_TOLERANCE_SEC;
  const declared = input.callerHeader;
  if (declared === undefined || declared.length === 0) return { ok: false, reason: 'MISSING' };
  // The caller is checked BEFORE the signature (A2-1): unknown or not on the route's list ⇒ 403.
  if (!isOrgS2sCaller(declared)) return { ok: false, reason: 'UNKNOWN_CALLER' };
  if (!input.allowedCallers.includes(declared)) return { ok: false, reason: 'CALLER_NOT_ALLOWED' };
  const secret = input.keyFor(declared);
  if (secret === undefined || secret.length === 0) return { ok: false, reason: 'NO_SECRET' };
  const ts = input.timestampHeader;
  const sig = input.signatureHeader;
  if (ts === undefined || ts.length === 0 || sig === undefined || sig.length === 0) return { ok: false, reason: 'MISSING' };
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: 'MALFORMED' };
  if (Math.abs(input.nowSec - Number(ts)) > tolerance) return { ok: false, reason: 'STALE' };
  if (!input.path.startsWith('/') || input.path.includes('?')) return { ok: false, reason: 'MALFORMED' };
  const query = normalizeOrgS2sQuery(input.rawQuery);
  if (query === null) return { ok: false, reason: 'MALFORMED' };
  const expected = Buffer.from(signature(canonical(declared, input.method, input.path, query, ts), secret), 'utf8');
  const provided = Buffer.from(sig, 'utf8');
  if (expected.length !== provided.length) return { ok: false, reason: 'BAD_SIGNATURE' };
  return timingSafeEqual(expected, provided) ? { ok: true, caller: declared } : { ok: false, reason: 'BAD_SIGNATURE' };
}
