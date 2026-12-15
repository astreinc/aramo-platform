import {
  AUTH_S2S_BODY_DIGEST_PARAM,
  authS2sBodyDigest,
  authS2sKey,
  signAuthServiceRequest,
  type AuthS2sCaller,
} from './auth-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / R-5 and PO ruling H1 (2026-12-15) — the
// sign-in link contracts. A user's sign-in links (ExternalIdentity, its ExternalIdentityIdp provider record,
// and PendingIdentityLink rows naming the user) are auth-service's data; org-service never reads them and
// Sign never reads them. They are reached only through these signed routes (aramo-auth-s2s-v1, the caller's
// own key, a caller list per route):
//
//   POST /internal/auth/sign-in-links/remove?body_sha256=   caller org   → AuthSignInLinksRemovedV1
//        H1 — the account-retirement step org-service orchestrates: every sign-in link of the user is
//        removed, in one transaction, and the counts come back. Idempotent: a repeat removes nothing and
//        answers zeros.
//   POST /internal/auth/sign-in-links/facts?body_sha256=    caller org   → AuthSignInLinkFactsV1
//        The account-retirement dependency check's sign-in part (M-A8 §3.2 (c)): the user's Cognito subject
//        (the retirement step needs it) and how many OTHER Aramo users share one of the user's federated
//        subjects or hold a provider-recorded link for one of the given emails.
//   GET  /internal/auth/sign-in-links/idps?user_id=          caller sign  → AuthSignInIdpsV1
//        The providers recorded on the user's links (Sign's "Signed in with …" label). Minimal: the
//        provider names only.
//   POST /internal/auth/sign-in-links/email-proof?body_sha256=   caller sign  → AuthSignInEmailProofV1
//        D-7(b) S4b part 2 — W2 rule 1: when the user's earliest federated link (recorded provider google |
//        microsoft | apple) whose email snapshot equals the given email (the account's current email, which
//        Sign reads from org-service) was made; null when none. Nothing else of the link leaves.
//   POST /internal/auth/sign-in-links/email-matches?body_sha256= caller org   → AuthSignInEmailMatchesV1
//        D-7(b) S4b part 2 (PO ruling 2026-12-15, the verified-email lookup) — which of the given users hold
//        such a federated link for the given email. org-service owns the account and Personal signup facts
//        of the lookup; this is the link part only.
//   POST /internal/auth/sign-in-links/link?body_sha256=          caller org   → AuthSignInLinkCreatedV1
//        D-7(b) S4b part 2 — the operator console's account creation links the new user's Cognito subject
//        (formerly written by @aramo/identity in the same transaction as the user). Never re-points an
//        existing (provider, subject) link: `subject_linked_to_other_user` then, nothing written.
//
// Callers fail closed: an unconfigured key, an unreachable auth-service, a non-2xx or a malformed answer
// raises the caller's `unavailable` error.

export const AUTH_SIGN_IN_LINKS_REMOVE_PATH = '/internal/auth/sign-in-links/remove';
export const AUTH_SIGN_IN_LINK_FACTS_PATH = '/internal/auth/sign-in-links/facts';
export const AUTH_SIGN_IN_IDPS_PATH = '/internal/auth/sign-in-links/idps';
export const AUTH_SIGN_IN_EMAIL_PROOF_PATH = '/internal/auth/sign-in-links/email-proof';
export const AUTH_SIGN_IN_EMAIL_MATCHES_PATH = '/internal/auth/sign-in-links/email-matches';
export const AUTH_SIGN_IN_LINK_CREATE_PATH = '/internal/auth/sign-in-links/link';

/** Who may call each /internal/auth/ route (auth-service's AuthS2sRequestGuard looks the exact path up here). */
export const AUTH_S2S_ROUTE_CALLERS: Readonly<Record<string, readonly AuthS2sCaller[]>> = {
  [AUTH_SIGN_IN_LINKS_REMOVE_PATH]: ['org'],
  [AUTH_SIGN_IN_LINK_FACTS_PATH]: ['org'],
  [AUTH_SIGN_IN_IDPS_PATH]: ['sign'],
  [AUTH_SIGN_IN_EMAIL_PROOF_PATH]: ['sign'],
  [AUTH_SIGN_IN_EMAIL_MATCHES_PATH]: ['org'],
  [AUTH_SIGN_IN_LINK_CREATE_PATH]: ['org'],
};

/** The callers a route takes (an unlisted path takes none). */
export function authS2sRouteCallers(path: string): readonly AuthS2sCaller[] {
  return Object.prototype.hasOwnProperty.call(AUTH_S2S_ROUTE_CALLERS, path) ? (AUTH_S2S_ROUTE_CALLERS[path] ?? []) : [];
}

/** The DI token org-service / sign-service bind to their AuthSignInLinks client. */
export const AUTH_SIGN_IN_LINKS = 'AUTH_SIGN_IN_LINKS';
export const AUTH_SIGN_IN_LINKS_TIMEOUT_MS = 5_000;
export const AUTH_SERVICE_URL_ENV = 'AUTH_SERVICE_URL';
export const DEFAULT_AUTH_SERVICE_URL = 'http://auth-service:3001';
/** The most emails one facts request carries (the user's email plus its link snapshots). */
export const AUTH_SIGN_IN_LINK_FACTS_EMAILS_MAX = 20;
/** The most users one email-matches request names (the verified-email lookup's accounts). */
export const AUTH_SIGN_IN_EMAIL_MATCHES_USERS_MAX = 20;

export interface AuthSignInLinksRemoveRequestV1 {
  user_id: string;
  /** The org-service request (privacy request) the removal belongs to; logged, never stored. */
  request_id: string;
}

export interface AuthSignInLinksRemovedV1 {
  user_id: string;
  external_identities: number;
  external_identity_idps: number;
  pending_links: number;
}

export interface AuthSignInLinkFactsRequestV1 {
  user_id: string;
  /** Lower-cased emails to compare with other users' provider-recorded links (the user's own email first). */
  emails: string[];
  request_id: string;
}

export interface AuthSignInLinkFactsV1 {
  user_id: string;
  /** The Cognito subject linked to the user (provider `cognito`), or null. Never evidence. */
  cognito_sub: string | null;
  /** The user's own links (any provider). */
  links: number;
  /** Other Aramo users sharing a federated subject of the user, or holding a provider-recorded link for one of the emails. */
  shared_identity_users: number;
}

export interface AuthSignInIdpsV1 {
  user_id: string;
  /** Distinct providers recorded on the user's links (legacy links have none). */
  idps: string[];
}

export interface AuthSignInEmailProofRequestV1 {
  user_id: string;
  /** The account's current email (lower-cased, trimmed by auth-service before the comparison). */
  email: string;
  request_id: string;
}

export interface AuthSignInEmailProofV1 {
  user_id: string;
  /** ISO 8601 created_at of the earliest qualifying link, or null (no proof). */
  proven_at: string | null;
}

export interface AuthSignInEmailMatchesRequestV1 {
  /** 1..AUTH_SIGN_IN_EMAIL_MATCHES_USERS_MAX distinct user ids. */
  user_ids: string[];
  email: string;
  request_id: string;
}

export interface AuthSignInEmailMatchesV1 {
  /** The subset of the requested users holding a qualifying federated link for the email (sorted). */
  user_ids: string[];
}

export interface AuthSignInLinkCreateRequestV1 {
  user_id: string;
  provider: string;
  provider_subject: string;
  email_snapshot: string | null;
  request_id: string;
}

export interface AuthSignInLinkCreatedV1 {
  user_id: string;
  /** linked = written now; already_linked = this exact link existed; subject_linked_to_other_user = refused. */
  outcome: 'linked' | 'already_linked' | 'subject_linked_to_other_user';
}

/** The port the callers bind (AUTH_SIGN_IN_LINKS). */
export interface AuthSignInLinks {
  removeForUser(req: AuthSignInLinksRemoveRequestV1): Promise<AuthSignInLinksRemovedV1>;
  facts(req: AuthSignInLinkFactsRequestV1): Promise<AuthSignInLinkFactsV1>;
  recordedIdps(q: { user_id: string }, requestId?: string): Promise<AuthSignInIdpsV1>;
  emailProof(req: AuthSignInEmailProofRequestV1): Promise<AuthSignInEmailProofV1>;
  emailMatches(req: AuthSignInEmailMatchesRequestV1): Promise<AuthSignInEmailMatchesV1>;
  createLink(req: AuthSignInLinkCreateRequestV1): Promise<AuthSignInLinkCreatedV1>;
}

// ── server-side body checks: the first bad field, or null ─────────────────────────────────────────

export const AUTH_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_ID_MAX = 128;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isRequestId = (v: unknown): boolean => isStr(v) && v.length > 0 && v.length <= REQUEST_ID_MAX;

function unknownKey(o: Obj, allowed: readonly string[]): string | null {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) return k;
  return null;
}

export function authSignInLinksRemoveRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const extra = unknownKey(v, ['user_id', 'request_id']);
  if (extra !== null) return extra;
  if (!isStr(v['user_id']) || !AUTH_UUID_RE.test(v['user_id'])) return 'user_id';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

export function authSignInLinkFactsRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const extra = unknownKey(v, ['user_id', 'emails', 'request_id']);
  if (extra !== null) return extra;
  if (!isStr(v['user_id']) || !AUTH_UUID_RE.test(v['user_id'])) return 'user_id';
  const e = v['emails'];
  if (!Array.isArray(e) || e.length > AUTH_SIGN_IN_LINK_FACTS_EMAILS_MAX || !e.every((x) => isStr(x) && x.length > 0 && x.length <= 320)) return 'emails';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

const isEmail = (v: unknown): v is string => isStr(v) && v.trim().length > 0 && v.length <= 320;

export function authSignInEmailProofRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const extra = unknownKey(v, ['user_id', 'email', 'request_id']);
  if (extra !== null) return extra;
  if (!isStr(v['user_id']) || !AUTH_UUID_RE.test(v['user_id'])) return 'user_id';
  if (!isEmail(v['email'])) return 'email';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

export function authSignInEmailMatchesRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const extra = unknownKey(v, ['user_ids', 'email', 'request_id']);
  if (extra !== null) return extra;
  const u = v['user_ids'];
  if (!Array.isArray(u) || u.length === 0 || u.length > AUTH_SIGN_IN_EMAIL_MATCHES_USERS_MAX || !u.every((x) => isStr(x) && AUTH_UUID_RE.test(x)) || new Set(u).size !== u.length) return 'user_ids';
  if (!isEmail(v['email'])) return 'email';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

export function authSignInLinkCreateRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const extra = unknownKey(v, ['user_id', 'provider', 'provider_subject', 'email_snapshot', 'request_id']);
  if (extra !== null) return extra;
  if (!isStr(v['user_id']) || !AUTH_UUID_RE.test(v['user_id'])) return 'user_id';
  if (!isStr(v['provider']) || v['provider'].length === 0 || v['provider'].length > 64) return 'provider';
  if (!isStr(v['provider_subject']) || v['provider_subject'].length === 0 || v['provider_subject'].length > 255) return 'provider_subject';
  if (v['email_snapshot'] !== null && !isEmail(v['email_snapshot'])) return 'email_snapshot';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

// ── answer shape checks ───────────────────────────────────────────────────────────────────────────

export function isAuthSignInLinksRemovedV1(v: unknown): v is AuthSignInLinksRemovedV1 {
  return isObj(v) && isStr(v['user_id']) && isCount(v['external_identities']) && isCount(v['external_identity_idps']) && isCount(v['pending_links']);
}

export function isAuthSignInLinkFactsV1(v: unknown): v is AuthSignInLinkFactsV1 {
  return (
    isObj(v) &&
    isStr(v['user_id']) &&
    (v['cognito_sub'] === null || (isStr(v['cognito_sub']) && v['cognito_sub'].length > 0)) &&
    isCount(v['links']) &&
    isCount(v['shared_identity_users'])
  );
}

export function isAuthSignInIdpsV1(v: unknown): v is AuthSignInIdpsV1 {
  return isObj(v) && isStr(v['user_id']) && Array.isArray(v['idps']) && v['idps'].every((x) => isStr(x));
}

export function isAuthSignInEmailProofV1(v: unknown): v is AuthSignInEmailProofV1 {
  return isObj(v) && isStr(v['user_id']) && (v['proven_at'] === null || (isStr(v['proven_at']) && !Number.isNaN(Date.parse(v['proven_at']))));
}

export function isAuthSignInEmailMatchesV1(v: unknown): v is AuthSignInEmailMatchesV1 {
  return isObj(v) && Array.isArray(v['user_ids']) && v['user_ids'].every((x) => isStr(x));
}

export function isAuthSignInLinkCreatedV1(v: unknown): v is AuthSignInLinkCreatedV1 {
  return isObj(v) && isStr(v['user_id']) && (v['outcome'] === 'linked' || v['outcome'] === 'already_linked' || v['outcome'] === 'subject_linked_to_other_user');
}

// ── request builders (the client and the Pact consumers use these) ────────────────────────────────

export type AuthSignedPost = { url: string; method: 'POST'; headers: Record<string, string>; body: string };
export type AuthSignedGet = { url: string; method: 'GET'; headers: Record<string, string> };

/** A signed POST, the body bound by body_sha256. `secret` = the caller's key. */
export function buildAuthS2sPost(input: { baseUrl: string; path: string; body: object; caller: AuthS2sCaller; secret: string; nowSec: number }): AuthSignedPost {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${input.path}?${AUTH_S2S_BODY_DIGEST_PARAM}=${authS2sBodyDigest(input.body)}`;
  const signed = signAuthServiceRequest({ method: 'POST', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'POST', headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(input.body) };
}

/** A signed GET (every parameter in the signed query). */
export function buildAuthS2sGet(input: { baseUrl: string; path: string; query: Record<string, string>; caller: AuthS2sCaller; secret: string; nowSec: number }): AuthSignedGet {
  const base = input.baseUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams(input.query).toString();
  const url = `${base}${input.path}${qs.length > 0 ? `?${qs}` : ''}`;
  const signed = signAuthServiceRequest({ method: 'GET', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

// ── the HTTP client ───────────────────────────────────────────────────────────────────────────────

export type AuthS2sFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The default "auth-service is not available" error (the services pass their own AramoError). */
export class AuthServiceUnavailableError extends Error {
  readonly code = 'AUTH_SERVICE_UNAVAILABLE';
  readonly statusCode = 503;
  constructor(
    readonly reason: string,
    readonly requestId: string,
  ) {
    super(`The sign-in link operation could not be completed (${reason}).`);
    this.name = 'AuthServiceUnavailableError';
  }
}

export interface AuthSignInLinksClientOptions {
  caller: AuthS2sCaller;
  fetchFn?: AuthS2sFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  unavailable?: (reason: string, requestId: string) => Error;
  onFailure?: (what: string, reason: string) => void;
}

/** The callers' AuthSignInLinks: every operation is one signed call to auth-service. Never retried, never cached. */
export class AuthSignInLinksHttpClient implements AuthSignInLinks {
  private readonly fetchFn: AuthS2sFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: AuthSignInLinksClientOptions) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? AUTH_SIGN_IN_LINKS_TIMEOUT_MS;
  }

  async removeForUser(req: AuthSignInLinksRemoveRequestV1): Promise<AuthSignInLinksRemovedV1> {
    const body = await this.post(AUTH_SIGN_IN_LINKS_REMOVE_PATH, req, req.request_id, 'sign-in link removal');
    if (!isAuthSignInLinksRemovedV1(body) || body.user_id !== req.user_id) throw this.fail('sign-in link removal', 'auth_malformed', req.request_id);
    return body;
  }

  async facts(req: AuthSignInLinkFactsRequestV1): Promise<AuthSignInLinkFactsV1> {
    const body = await this.post(AUTH_SIGN_IN_LINK_FACTS_PATH, req, req.request_id, 'sign-in link facts');
    if (!isAuthSignInLinkFactsV1(body) || body.user_id !== req.user_id) throw this.fail('sign-in link facts', 'auth_malformed', req.request_id);
    return body;
  }

  async recordedIdps(q: { user_id: string }, requestId = 'unknown'): Promise<AuthSignInIdpsV1> {
    const what = 'sign-in provider read';
    const req = buildAuthS2sGet({ baseUrl: this.baseUrl(), path: AUTH_SIGN_IN_IDPS_PATH, query: { user_id: q.user_id }, caller: this.options.caller, secret: this.secret(requestId, what), nowSec: nowSec() });
    const body = await this.send(req, requestId, what);
    if (!isAuthSignInIdpsV1(body) || body.user_id !== q.user_id) throw this.fail(what, 'auth_malformed', requestId);
    return body;
  }

  async emailProof(req: AuthSignInEmailProofRequestV1): Promise<AuthSignInEmailProofV1> {
    const what = 'sign-in email proof';
    const body = await this.post(AUTH_SIGN_IN_EMAIL_PROOF_PATH, req, req.request_id, what);
    if (!isAuthSignInEmailProofV1(body) || body.user_id !== req.user_id) throw this.fail(what, 'auth_malformed', req.request_id);
    return body;
  }

  async emailMatches(req: AuthSignInEmailMatchesRequestV1): Promise<AuthSignInEmailMatchesV1> {
    const what = 'sign-in email matches';
    const body = await this.post(AUTH_SIGN_IN_EMAIL_MATCHES_PATH, req, req.request_id, what);
    // Only users that were asked about may come back.
    if (!isAuthSignInEmailMatchesV1(body) || !body.user_ids.every((u) => req.user_ids.includes(u))) throw this.fail(what, 'auth_malformed', req.request_id);
    return body;
  }

  async createLink(req: AuthSignInLinkCreateRequestV1): Promise<AuthSignInLinkCreatedV1> {
    const what = 'sign-in link creation';
    const body = await this.post(AUTH_SIGN_IN_LINK_CREATE_PATH, req, req.request_id, what);
    if (!isAuthSignInLinkCreatedV1(body) || body.user_id !== req.user_id) throw this.fail(what, 'auth_malformed', req.request_id);
    return body;
  }

  // ── transport ──

  private baseUrl(): string {
    return this.env[AUTH_SERVICE_URL_ENV] ?? DEFAULT_AUTH_SERVICE_URL;
  }

  private secret(requestId: string, what: string): string {
    const s = authS2sKey(this.options.caller, this.env);
    if (s === undefined) throw this.fail(what, 'not_configured', requestId);
    return s;
  }

  private fail(what: string, reason: string, requestId: string): Error {
    this.options.onFailure?.(what, reason);
    return this.options.unavailable?.(reason, requestId) ?? new AuthServiceUnavailableError(reason, requestId);
  }

  private post(path: string, body: object, requestId: string, what: string): Promise<unknown> {
    const req = buildAuthS2sPost({ baseUrl: this.baseUrl(), path, body, caller: this.options.caller, secret: this.secret(requestId, what), nowSec: nowSec() });
    return this.send(req, requestId, what);
  }

  private async send(req: AuthSignedPost | AuthSignedGet, requestId: string, what: string): Promise<unknown> {
    let res: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      res = await this.fetchFn(req.url, {
        method: req.method,
        headers: req.headers,
        ...('body' in req ? { body: req.body } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw this.fail(what, e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'auth_unreachable', requestId);
    }
    if (!res.ok) throw this.fail(what, `status_${String(res.status)}`, requestId);
    try {
      return await res.json();
    } catch {
      throw this.fail(what, 'auth_malformed', requestId);
    }
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
