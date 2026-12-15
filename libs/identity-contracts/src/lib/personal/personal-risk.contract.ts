import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED §2 / R-5 (stream S4b) — the Personal risk
// state (TenantRiskState) is Sign's: it lives in the `sign` schema and only sign-service touches it. The two
// other services that need it reach it through these private sign-service routes:
//
//   GET  /internal/sign/personal-risk/state?caller=&tenant_id=        platform  → SignPersonalRiskStateV1 | 404
//   GET  /internal/sign/personal-risk/review-states?caller=&limit=    platform  → SignPersonalRiskReviewStatesV1
//   POST /internal/sign/personal-risk/clear-review?caller=&body_sha256=  platform  → SignPersonalRiskStateV1
//   POST /internal/sign/personal-risk/restrict?caller=&body_sha256=      platform  → SignPersonalRiskStateV1
//   POST /internal/sign/personal-risk/reinstate?caller=&body_sha256=     platform  → SignPersonalRiskStateV1
//   POST /internal/sign/personal-risk/close?caller=&body_sha256=         platform  → SignPersonalRiskStateV1
//   POST /internal/sign/personal-risk/closed-tenants?caller=&body_sha256=  org, platform → { tenant_ids }
//   POST /internal/sign/personal-risk/phone-held?caller=&body_sha256=      org           → { held }
//   POST /internal/sign/personal-risk/seed?caller=&body_sha256=            org           → { tenant_id }
//
// platform = the operator console (platform-admin's review queue and the four audited actions);
// org = org-service's Personal signup (the "phone already used" check, the pilot cap's closed tenants, the
// new tenant's risk state).
//
// Scheme `aramo-sign-s2s-v1` — the SAME canonical form as @aramo/documents-contracts
// (`aramo-sign-s2s-v1 \n METHOD \n exact-path \n normalized-query \n timestamp`, HMAC-SHA256 base64, ±300 s),
// with two additions carried INSIDE the signed query, so the canonical form is unchanged:
//   - `caller` names the calling service; sign-service verifies with THAT caller's key
//     (SIGN_S2S_KEY_PLATFORM / SIGN_S2S_KEY_ORG) and refuses a caller not on the route's list (403) before
//     the signature is checked. One caller's key never opens another's route.
//   - `body_sha256` binds a POST body (hex SHA-256 of the key-sorted JSON), as the signup-SMS route does.
// Private network only: nginx proxies no /internal/ path to sign-service. Callers fail closed (503
// SIGN_SERVICE_UNAVAILABLE) on an unset key, an unreachable sign-service, an unexpected status or a malformed
// answer; a Sign refusal (400 / 404) is passed through unchanged.

export const SIGN_S2S_SCHEME = 'aramo-sign-s2s-v1';
export const SIGN_S2S_TIMESTAMP_HEADER = 'x-aramo-sign-s2s-timestamp';
export const SIGN_S2S_SIGNATURE_HEADER = 'x-aramo-sign-s2s-signature';
export const SIGN_S2S_TIMESTAMP_TOLERANCE_SEC = 300;
export const SIGN_S2S_CALLER_PARAM = 'caller';
export const SIGN_S2S_BODY_DIGEST_PARAM = 'body_sha256';

export const SIGN_S2S_CALLERS = ['org', 'platform'] as const;
export type SignS2sCaller = (typeof SIGN_S2S_CALLERS)[number];

/** The key of each direction (each caller holds only its own; sign-service holds both). */
export const SIGN_S2S_KEY_ENV: Readonly<Record<SignS2sCaller, string>> = {
  org: 'SIGN_S2S_KEY_ORG', // org-service → sign-service (Personal signup's risk-state port)
  platform: 'SIGN_S2S_KEY_PLATFORM', // platform-admin → sign-service (the operator's Personal risk console)
};

/** The keys each service holds, and refuses to boot without (an unset key is never "skip"). */
export const SIGN_S2S_SERVICE_KEYS = {
  'sign-service': [SIGN_S2S_KEY_ENV.org, SIGN_S2S_KEY_ENV.platform],
  'org-service': [SIGN_S2S_KEY_ENV.org],
  'platform-admin': [SIGN_S2S_KEY_ENV.platform],
} as const satisfies Record<string, readonly string[]>;
export type SignS2sKeyHolder = keyof typeof SIGN_S2S_SERVICE_KEYS;

/** Boot check: throws (the service does not start) when any of its keys is unset. Never prints a value. */
export function assertSignS2sKeys(service: SignS2sKeyHolder, env: NodeJS.ProcessEnv = process.env): void {
  const missing = SIGN_S2S_SERVICE_KEYS[service].filter((name) => (env[name] ?? '').length === 0);
  if (missing.length > 0) {
    throw new Error(`${service} refuses to start: sign service-to-service key(s) not set: ${missing.join(', ')}`);
  }
}

export const SIGN_PERSONAL_RISK_STATE_PATH = '/internal/sign/personal-risk/state';
export const SIGN_PERSONAL_RISK_REVIEW_STATES_PATH = '/internal/sign/personal-risk/review-states';
export const SIGN_PERSONAL_RISK_CLEAR_REVIEW_PATH = '/internal/sign/personal-risk/clear-review';
export const SIGN_PERSONAL_RISK_RESTRICT_PATH = '/internal/sign/personal-risk/restrict';
export const SIGN_PERSONAL_RISK_REINSTATE_PATH = '/internal/sign/personal-risk/reinstate';
export const SIGN_PERSONAL_RISK_CLOSE_PATH = '/internal/sign/personal-risk/close';
export const SIGN_PERSONAL_RISK_CLOSED_TENANTS_PATH = '/internal/sign/personal-risk/closed-tenants';
export const SIGN_PERSONAL_RISK_PHONE_HELD_PATH = '/internal/sign/personal-risk/phone-held';
export const SIGN_PERSONAL_RISK_SEED_PATH = '/internal/sign/personal-risk/seed';

/** Who may call each /internal/sign/ route (sign-service's guard looks the exact path up here). */
export const SIGN_S2S_ROUTE_CALLERS: Readonly<Record<string, readonly SignS2sCaller[]>> = {
  [SIGN_PERSONAL_RISK_STATE_PATH]: ['platform'],
  [SIGN_PERSONAL_RISK_REVIEW_STATES_PATH]: ['platform'],
  [SIGN_PERSONAL_RISK_CLEAR_REVIEW_PATH]: ['platform'],
  [SIGN_PERSONAL_RISK_RESTRICT_PATH]: ['platform'],
  [SIGN_PERSONAL_RISK_REINSTATE_PATH]: ['platform'],
  [SIGN_PERSONAL_RISK_CLOSE_PATH]: ['platform'],
  [SIGN_PERSONAL_RISK_CLOSED_TENANTS_PATH]: ['org', 'platform'],
  [SIGN_PERSONAL_RISK_PHONE_HELD_PATH]: ['org'],
  [SIGN_PERSONAL_RISK_SEED_PATH]: ['org'],
};

export const SIGN_SERVICE_URL_ENV = 'SIGN_SERVICE_URL';
export const DEFAULT_SIGN_SERVICE_URL = 'http://localhost:3003';
export const SIGN_PERSONAL_RISK_TIMEOUT_MS = 5_000;
/** The most tenants one closed-tenants request names. */
export const SIGN_PERSONAL_RISK_TENANT_IDS_MAX = 500;
/** The longest review-states page. */
export const SIGN_PERSONAL_RISK_REVIEW_LIMIT_MAX = 500;
const REASON_MAX = 500;

export const TENANT_RISK_STATE_VALUES = ['clear', 'review', 'restricted', 'closed'] as const;
export type TenantRiskStateValueV1 = (typeof TENANT_RISK_STATE_VALUES)[number];

/** The risk state on the wire. The phone number and the step-up code columns never leave Sign. */
export interface SignPersonalRiskStateV1 {
  tenant_id: string;
  state: TenantRiskStateValueV1;
  step_up_required: boolean;
  review_pending: boolean;
  phone_verified_at: string | null;
  restricted_until: string | null;
  reason: string | null;
  decided_by: string | null;
  step_up_cleared_by: string | null;
  /** Would clearing the review also lift the phone step (SMS unavailable, step outstanding)? */
  review_clears_phone_step: boolean;
  created_at: string;
  updated_at: string;
}

export interface SignPersonalRiskReviewStatesV1 {
  /** Accounts held for review or restricted, oldest change first. */
  items: SignPersonalRiskStateV1[];
  /** Can a phone code be sent at all (an SMS provider configured on sign-service)? */
  phone_verification_available: boolean;
}

export interface SignPersonalRiskActionRequestV1 {
  tenant_id: string;
  /** The operator deciding (platform user id). */
  actor_id: string;
  reason: string | null;
}

export interface SignPersonalRiskRestrictRequestV1 {
  tenant_id: string;
  actor_id: string;
  reason: string;
  /** ISO-8601 end of a temporary restriction; null = indefinite. */
  until: string | null;
}

export interface SignPersonalRiskClosedTenantsRequestV1 {
  tenant_ids: string[];
}
export interface SignPersonalRiskClosedTenantsV1 {
  tenant_ids: string[];
}

export interface SignPersonalRiskPhoneHeldRequestV1 {
  phone_e164: string;
  except_tenant_id: string | null;
}
export interface SignPersonalRiskPhoneHeldV1 {
  held: boolean;
}

export interface SignPersonalRiskSeedRequestV1 {
  tenant_id: string;
  state: TenantRiskStateValueV1;
  step_up_required: boolean;
  phone_e164: string | null;
  phone_verified_at: string | null;
  reason: string | null;
  now: string;
}
export interface SignPersonalRiskSeedV1 {
  tenant_id: string;
}

// ── the scheme ───────────────────────────────────────────────────────────────────────────────────

export function isSignS2sCaller(v: unknown): v is SignS2sCaller {
  return typeof v === 'string' && (SIGN_S2S_CALLERS as readonly string[]).includes(v);
}

/** The callers a route takes (an unlisted path takes none). */
export function signS2sRouteCallers(path: string): readonly SignS2sCaller[] {
  return Object.prototype.hasOwnProperty.call(SIGN_S2S_ROUTE_CALLERS, path) ? (SIGN_S2S_ROUTE_CALLERS[path] ?? []) : [];
}

/** The caller's key from the environment; undefined when unset or empty. */
export function signS2sKey(caller: SignS2sCaller, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[SIGN_S2S_KEY_ENV[caller]];
  return v === undefined || v.length === 0 ? undefined : v;
}

// Sorted, re-encoded query (identical to @aramo/documents-contracts normalizeEsignS2sQuery); a repeated key
// cannot be signed (null).
export function normalizeSignS2sQuery(rawQuery: string): string | null {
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

function canonical(method: string, path: string, query: string, timestamp: string): string {
  return [SIGN_S2S_SCHEME, method.toUpperCase(), path, query, timestamp].join('\n');
}

function hmac(text: string, secret: string): string {
  return createHmac('sha256', secret).update(text, 'utf8').digest('base64');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
  return `{${entries.join(',')}}`;
}

/** The body digest a signed POST carries in its query (hex SHA-256 of the key-sorted JSON). */
export function signS2sBodyDigest(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

/** Signer side: the headers for `url` (its query must already carry `caller`). */
export function signSignServiceRequest(input: { method: string; url: string; secret: string; nowSec: number }): Record<string, string> {
  const u = new URL(input.url);
  const query = normalizeSignS2sQuery(u.search);
  if (query === null) throw new Error('sign s2s: repeated query parameter cannot be signed');
  const timestamp = String(Math.floor(input.nowSec));
  return { [SIGN_S2S_TIMESTAMP_HEADER]: timestamp, [SIGN_S2S_SIGNATURE_HEADER]: hmac(canonical(input.method, u.pathname, query, timestamp), input.secret) };
}

export type SignS2sVerifyReason = 'MISSING' | 'UNKNOWN_CALLER' | 'CALLER_NOT_ALLOWED' | 'NO_SECRET' | 'MALFORMED' | 'STALE' | 'BAD_SIGNATURE';
export type SignS2sVerifyResult = { ok: true; caller: SignS2sCaller } | { ok: false; reason: SignS2sVerifyReason };

/** The HTTP status of a refusal: 403 for a caller the route does not take, 503 unconfigured, else 401. */
export function signS2sRefusalStatus(reason: SignS2sVerifyReason): 401 | 403 | 503 {
  if (reason === 'UNKNOWN_CALLER' || reason === 'CALLER_NOT_ALLOWED') return 403;
  if (reason === 'NO_SECRET') return 503;
  return 401;
}

/**
 * Verifier side. Order: caller present → known → on the route's list (403) → its key (503) → headers →
 * timestamp shape and window → path / query shape → constant-time compare.
 */
export function verifySignServiceRequest(input: {
  method: string;
  path: string;
  rawQuery: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  allowedCallers: readonly SignS2sCaller[];
  keyFor: (caller: SignS2sCaller) => string | undefined;
  nowSec: number;
  toleranceSec?: number;
}): SignS2sVerifyResult {
  const tolerance = input.toleranceSec ?? SIGN_S2S_TIMESTAMP_TOLERANCE_SEC;
  const query = normalizeSignS2sQuery(input.rawQuery);
  if (query === null) return { ok: false, reason: 'MALFORMED' };
  const declared = new URLSearchParams(input.rawQuery.startsWith('?') ? input.rawQuery.slice(1) : input.rawQuery).get(SIGN_S2S_CALLER_PARAM);
  if (declared === null || declared.length === 0) return { ok: false, reason: 'MISSING' };
  if (!isSignS2sCaller(declared)) return { ok: false, reason: 'UNKNOWN_CALLER' };
  if (!input.allowedCallers.includes(declared)) return { ok: false, reason: 'CALLER_NOT_ALLOWED' };
  const secret = input.keyFor(declared);
  if (secret === undefined || secret.length === 0) return { ok: false, reason: 'NO_SECRET' };
  const ts = input.timestampHeader;
  const sig = input.signatureHeader;
  if (ts === undefined || ts.length === 0 || sig === undefined || sig.length === 0) return { ok: false, reason: 'MISSING' };
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: 'MALFORMED' };
  if (Math.abs(input.nowSec - Number(ts)) > tolerance) return { ok: false, reason: 'STALE' };
  if (!input.path.startsWith('/') || input.path.includes('?')) return { ok: false, reason: 'MALFORMED' };
  const expected = Buffer.from(hmac(canonical(input.method, input.path, query, ts), secret), 'utf8');
  const provided = Buffer.from(sig, 'utf8');
  if (expected.length !== provided.length) return { ok: false, reason: 'BAD_SIGNATURE' };
  return timingSafeEqual(expected, provided) ? { ok: true, caller: declared } : { ok: false, reason: 'BAD_SIGNATURE' };
}

// ── server-side body checks: the first bad field, or null (exact keys) ─────────────────────────────

export const SIGN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const E164_RE = /^\+[1-9]\d{6,14}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isUuid = (v: unknown): v is string => isStr(v) && SIGN_UUID_RE.test(v);
const isIso = (v: unknown): v is string => isStr(v) && ISO_RE.test(v) && !Number.isNaN(Date.parse(v));
const isReason = (v: unknown): v is string => isStr(v) && v.length > 0 && v.length <= REASON_MAX;

function exactKeys(o: Obj, keys: readonly string[]): string | null {
  for (const k of Object.keys(o)) if (!keys.includes(k)) return k;
  for (const k of keys) if (!(k in o)) return k;
  return null;
}

export function signPersonalRiskActionRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const k = exactKeys(v, ['tenant_id', 'actor_id', 'reason']);
  if (k !== null) return k;
  if (!isUuid(v['tenant_id'])) return 'tenant_id';
  if (!isUuid(v['actor_id'])) return 'actor_id';
  if (v['reason'] !== null && !isReason(v['reason'])) return 'reason';
  return null;
}

export function signPersonalRiskRestrictRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const k = exactKeys(v, ['tenant_id', 'actor_id', 'reason', 'until']);
  if (k !== null) return k;
  if (!isUuid(v['tenant_id'])) return 'tenant_id';
  if (!isUuid(v['actor_id'])) return 'actor_id';
  if (!isReason(v['reason'])) return 'reason';
  if (v['until'] !== null && !isIso(v['until'])) return 'until';
  return null;
}

export function signPersonalRiskClosedTenantsRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const k = exactKeys(v, ['tenant_ids']);
  if (k !== null) return k;
  const ids = v['tenant_ids'];
  if (!Array.isArray(ids) || ids.length > SIGN_PERSONAL_RISK_TENANT_IDS_MAX || !ids.every(isUuid)) return 'tenant_ids';
  return null;
}

export function signPersonalRiskPhoneHeldRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const k = exactKeys(v, ['phone_e164', 'except_tenant_id']);
  if (k !== null) return k;
  if (!isStr(v['phone_e164']) || !E164_RE.test(v['phone_e164'])) return 'phone_e164';
  if (v['except_tenant_id'] !== null && !isUuid(v['except_tenant_id'])) return 'except_tenant_id';
  return null;
}

export function signPersonalRiskSeedRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const k = exactKeys(v, ['tenant_id', 'state', 'step_up_required', 'phone_e164', 'phone_verified_at', 'reason', 'now']);
  if (k !== null) return k;
  if (!isUuid(v['tenant_id'])) return 'tenant_id';
  if (!(TENANT_RISK_STATE_VALUES as readonly unknown[]).includes(v['state'])) return 'state';
  if (typeof v['step_up_required'] !== 'boolean') return 'step_up_required';
  if (v['phone_e164'] !== null && (!isStr(v['phone_e164']) || !E164_RE.test(v['phone_e164']))) return 'phone_e164';
  if (v['phone_verified_at'] !== null && !isIso(v['phone_verified_at'])) return 'phone_verified_at';
  if (v['reason'] !== null && !isReason(v['reason'])) return 'reason';
  if (!isIso(v['now'])) return 'now';
  return null;
}

// ── answer shape checks ──────────────────────────────────────────────────────────────────────────

const isNullableIso = (v: unknown): boolean => v === null || isIso(v);
const isNullableStr = (v: unknown): boolean => v === null || isStr(v);

export function isSignPersonalRiskStateV1(v: unknown): v is SignPersonalRiskStateV1 {
  return (
    isObj(v) &&
    isUuid(v['tenant_id']) &&
    (TENANT_RISK_STATE_VALUES as readonly unknown[]).includes(v['state']) &&
    typeof v['step_up_required'] === 'boolean' &&
    typeof v['review_pending'] === 'boolean' &&
    isNullableIso(v['phone_verified_at']) &&
    isNullableIso(v['restricted_until']) &&
    isNullableStr(v['reason']) &&
    isNullableStr(v['decided_by']) &&
    isNullableStr(v['step_up_cleared_by']) &&
    typeof v['review_clears_phone_step'] === 'boolean' &&
    isIso(v['created_at']) &&
    isIso(v['updated_at'])
  );
}

export function isSignPersonalRiskReviewStatesV1(v: unknown): v is SignPersonalRiskReviewStatesV1 {
  return isObj(v) && Array.isArray(v['items']) && v['items'].every(isSignPersonalRiskStateV1) && typeof v['phone_verification_available'] === 'boolean';
}

export function isSignPersonalRiskClosedTenantsV1(v: unknown): v is SignPersonalRiskClosedTenantsV1 {
  return isObj(v) && Array.isArray(v['tenant_ids']) && v['tenant_ids'].every(isUuid);
}

export function isSignPersonalRiskPhoneHeldV1(v: unknown): v is SignPersonalRiskPhoneHeldV1 {
  return isObj(v) && typeof v['held'] === 'boolean';
}

export function isSignPersonalRiskSeedV1(v: unknown): v is SignPersonalRiskSeedV1 {
  return isObj(v) && isUuid(v['tenant_id']);
}

// ── request builders (the client and the Pact consumers use these) ───────────────────────────────

export type SignSignedPost = { url: string; method: 'POST'; headers: Record<string, string>; body: string };
export type SignSignedGet = { url: string; method: 'GET'; headers: Record<string, string> };

/** A signed POST: `caller` and the body digest in the signed query. `secret` = the caller's key. */
export function buildSignS2sPost(input: { baseUrl: string; path: string; body: object; caller: SignS2sCaller; secret: string; nowSec: number }): SignSignedPost {
  const base = input.baseUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams({ [SIGN_S2S_CALLER_PARAM]: input.caller, [SIGN_S2S_BODY_DIGEST_PARAM]: signS2sBodyDigest(input.body) }).toString();
  const url = `${base}${input.path}?${qs}`;
  const signed = signSignServiceRequest({ method: 'POST', url, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'POST', headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(input.body) };
}

/** A signed GET: `caller` and every parameter in the signed query. */
export function buildSignS2sGet(input: { baseUrl: string; path: string; query: Record<string, string>; caller: SignS2sCaller; secret: string; nowSec: number }): SignSignedGet {
  const base = input.baseUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams({ [SIGN_S2S_CALLER_PARAM]: input.caller, ...input.query }).toString();
  const url = `${base}${input.path}?${qs}`;
  const signed = signSignServiceRequest({ method: 'GET', url, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

// ── the HTTP client ──────────────────────────────────────────────────────────────────────────────

export type SignS2sFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The default "sign-service is not available" error (the services pass their own AramoError). */
export class SignServiceUnavailableError extends Error {
  readonly code = 'SIGN_SERVICE_UNAVAILABLE';
  readonly statusCode = 503;
  constructor(
    readonly reason: string,
    readonly requestId: string,
  ) {
    super(`The Personal risk state could not be reached (${reason}).`);
    this.name = 'SignServiceUnavailableError';
  }
}

/** A Sign refusal (400 / 404) as answered: code, status and details, passed through by the caller. */
export interface SignRefusal {
  status: number;
  code: string;
  message: string;
  details: Record<string, unknown>;
}

export interface SignPersonalRiskClientOptions {
  caller: SignS2sCaller;
  fetchFn?: SignS2sFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  unavailable?: (reason: string, requestId: string) => Error;
  /** Turns a Sign 400 / 404 refusal into the caller's error (default: an Error carrying the refusal). */
  refused?: (refusal: SignRefusal, requestId: string) => Error;
  onFailure?: (what: string, reason: string) => void;
}

/** The Personal risk contract as the callers see it. */
export interface SignPersonalRisk {
  state(tenant_id: string, requestId?: string): Promise<SignPersonalRiskStateV1 | null>;
  reviewStates(limit: number, requestId?: string): Promise<SignPersonalRiskReviewStatesV1>;
  clearReview(req: SignPersonalRiskActionRequestV1, requestId?: string): Promise<SignPersonalRiskStateV1>;
  restrict(req: SignPersonalRiskRestrictRequestV1, requestId?: string): Promise<SignPersonalRiskStateV1>;
  reinstate(req: SignPersonalRiskActionRequestV1, requestId?: string): Promise<SignPersonalRiskStateV1>;
  close(req: SignPersonalRiskActionRequestV1, requestId?: string): Promise<SignPersonalRiskStateV1>;
  closedTenants(tenant_ids: readonly string[], requestId?: string): Promise<string[]>;
  phoneHeld(req: SignPersonalRiskPhoneHeldRequestV1, requestId?: string): Promise<boolean>;
  seed(req: SignPersonalRiskSeedRequestV1, requestId?: string): Promise<void>;
}

type Res = { ok: boolean; status: number; json(): Promise<unknown> };

/** Every operation is one signed call to sign-service. Never retried, never cached. */
export class SignPersonalRiskHttpClient implements SignPersonalRisk {
  private readonly fetchFn: SignS2sFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: SignPersonalRiskClientOptions) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? SIGN_PERSONAL_RISK_TIMEOUT_MS;
  }

  async state(tenant_id: string, requestId = 'unknown'): Promise<SignPersonalRiskStateV1 | null> {
    const what = 'Personal risk state read';
    const req = buildSignS2sGet({ baseUrl: this.baseUrl(), path: SIGN_PERSONAL_RISK_STATE_PATH, query: { tenant_id }, caller: this.options.caller, secret: this.secret(requestId, what), nowSec: nowSec() });
    const res = await this.send(req, requestId, what);
    if (res.status === 404) return null;
    const body = await this.body(res, requestId, what);
    if (!isSignPersonalRiskStateV1(body) || body.tenant_id !== tenant_id) throw this.fail(what, 'sign_malformed', requestId);
    return body;
  }

  async reviewStates(limit: number, requestId = 'unknown'): Promise<SignPersonalRiskReviewStatesV1> {
    const what = 'Personal review states read';
    const req = buildSignS2sGet({ baseUrl: this.baseUrl(), path: SIGN_PERSONAL_RISK_REVIEW_STATES_PATH, query: { limit: String(limit) }, caller: this.options.caller, secret: this.secret(requestId, what), nowSec: nowSec() });
    const body = await this.body(await this.send(req, requestId, what), requestId, what);
    if (!isSignPersonalRiskReviewStatesV1(body)) throw this.fail(what, 'sign_malformed', requestId);
    return body;
  }

  clearReview(req: SignPersonalRiskActionRequestV1, requestId = 'unknown'): Promise<SignPersonalRiskStateV1> {
    return this.action(SIGN_PERSONAL_RISK_CLEAR_REVIEW_PATH, req, req.tenant_id, requestId);
  }

  restrict(req: SignPersonalRiskRestrictRequestV1, requestId = 'unknown'): Promise<SignPersonalRiskStateV1> {
    return this.action(SIGN_PERSONAL_RISK_RESTRICT_PATH, req, req.tenant_id, requestId);
  }

  reinstate(req: SignPersonalRiskActionRequestV1, requestId = 'unknown'): Promise<SignPersonalRiskStateV1> {
    return this.action(SIGN_PERSONAL_RISK_REINSTATE_PATH, req, req.tenant_id, requestId);
  }

  close(req: SignPersonalRiskActionRequestV1, requestId = 'unknown'): Promise<SignPersonalRiskStateV1> {
    return this.action(SIGN_PERSONAL_RISK_CLOSE_PATH, req, req.tenant_id, requestId);
  }

  async closedTenants(tenant_ids: readonly string[], requestId = 'unknown'): Promise<string[]> {
    if (tenant_ids.length === 0) return [];
    const out: string[] = [];
    for (let i = 0; i < tenant_ids.length; i += SIGN_PERSONAL_RISK_TENANT_IDS_MAX) {
      const chunk = tenant_ids.slice(i, i + SIGN_PERSONAL_RISK_TENANT_IDS_MAX);
      const body = await this.post(SIGN_PERSONAL_RISK_CLOSED_TENANTS_PATH, { tenant_ids: [...chunk] }, requestId, 'Personal closed tenants read');
      if (!isSignPersonalRiskClosedTenantsV1(body) || !body.tenant_ids.every((id) => chunk.includes(id))) throw this.fail('Personal closed tenants read', 'sign_malformed', requestId);
      out.push(...body.tenant_ids);
    }
    return out;
  }

  async phoneHeld(req: SignPersonalRiskPhoneHeldRequestV1, requestId = 'unknown'): Promise<boolean> {
    const body = await this.post(SIGN_PERSONAL_RISK_PHONE_HELD_PATH, req, requestId, 'Personal phone check');
    if (!isSignPersonalRiskPhoneHeldV1(body)) throw this.fail('Personal phone check', 'sign_malformed', requestId);
    return body.held;
  }

  async seed(req: SignPersonalRiskSeedRequestV1, requestId = 'unknown'): Promise<void> {
    const body = await this.post(SIGN_PERSONAL_RISK_SEED_PATH, req, requestId, 'Personal risk state seed');
    if (!isSignPersonalRiskSeedV1(body) || body.tenant_id !== req.tenant_id) throw this.fail('Personal risk state seed', 'sign_malformed', requestId);
  }

  // ── transport ──

  private async action(path: string, req: object, tenant_id: string, requestId: string): Promise<SignPersonalRiskStateV1> {
    const what = 'Personal risk action';
    const body = await this.post(path, req, requestId, what);
    if (!isSignPersonalRiskStateV1(body) || body.tenant_id !== tenant_id) throw this.fail(what, 'sign_malformed', requestId);
    return body;
  }

  private baseUrl(): string {
    return this.env[SIGN_SERVICE_URL_ENV] ?? DEFAULT_SIGN_SERVICE_URL;
  }

  private secret(requestId: string, what: string): string {
    const s = signS2sKey(this.options.caller, this.env);
    if (s === undefined) throw this.fail(what, 'not_configured', requestId);
    return s;
  }

  private fail(what: string, reason: string, requestId: string): Error {
    this.options.onFailure?.(what, reason);
    return this.options.unavailable?.(reason, requestId) ?? new SignServiceUnavailableError(reason, requestId);
  }

  private async post(path: string, body: object, requestId: string, what: string): Promise<unknown> {
    const req = buildSignS2sPost({ baseUrl: this.baseUrl(), path, body, caller: this.options.caller, secret: this.secret(requestId, what), nowSec: nowSec() });
    return this.body(await this.send(req, requestId, what), requestId, what);
  }

  private async send(req: SignSignedPost | SignSignedGet, requestId: string, what: string): Promise<Res> {
    try {
      return await this.fetchFn(req.url, {
        method: req.method,
        headers: req.headers,
        ...('body' in req ? { body: req.body } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw this.fail(what, e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'sign_unreachable', requestId);
    }
  }

  /** The 2xx answer, a passed-through Sign refusal (400 / 404), or fail closed. */
  private async body(res: Res, requestId: string, what: string): Promise<unknown> {
    if (res.status === 400 || res.status === 404) {
      const refusal = await refusalOf(res);
      if (refusal === null) throw this.fail(what, `status_${String(res.status)}`, requestId);
      throw this.options.refused?.(refusal, requestId) ?? Object.assign(new Error(refusal.message), { refusal });
    }
    if (!res.ok) throw this.fail(what, `status_${String(res.status)}`, requestId);
    try {
      return await res.json();
    } catch {
      throw this.fail(what, 'sign_malformed', requestId);
    }
  }
}

async function refusalOf(res: Res): Promise<SignRefusal | null> {
  try {
    const b = (await res.json()) as { error?: { code?: unknown; message?: unknown; details?: unknown } };
    const e = b?.error;
    if (e === undefined || typeof e.code !== 'string') return null;
    return {
      status: res.status,
      code: e.code,
      message: typeof e.message === 'string' ? e.message : e.code,
      details: isObj(e.details) ? e.details : {},
    };
  } catch {
    return null;
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
