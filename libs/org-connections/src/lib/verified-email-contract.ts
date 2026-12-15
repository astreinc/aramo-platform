import { ORG_S2S_BODY_DIGEST_PARAM, orgS2sBodyDigest } from './microsoft-token-request.js';
import { orgS2sKey, signOrgServiceRequest } from './org-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 / R-6, S4b part 2 — PO ruling 2026-12-15
// (the verified-email lookup). Aramo Sign's guest saved marks and signer reuse values (M-A15 §3.2) ask: "which
// ONE active Aramo account owns this email and has proven it?" Before the ruling sign-service answered with one
// SQL statement joining identity."User", the sign-in link tables and identity."PersonalSignupRequest"; now the
// owners answer it:
//
//   POST /internal/org/users/verified-by-email?body_sha256=   caller sign only   → OrgVerifiedByEmailV1
//
// org-service owns the account (User) and the Personal signup evidence; the federated-link evidence is
// auth-service's, which org-service asks (POST /internal/auth/sign-in-links/email-matches, caller org). The
// semantics are exactly the former statement's:
//   - the email is compared normalized (lower(btrim)) with lower(btrim(User.email));
//   - the user is active and not deactivated;
//   - verified = (a) a federated link (recorded provider google | microsoft | apple) whose email snapshot
//     equals the user's email, OR (b) a PersonalSignupRequest owned by the user with email_verified_at set
//     and the same email;
//   - exactly ONE such user, else no match; a user without an owning tenant is no match.
// The answer is `{ match: { user_id, tenant_id } | null }` and NOTHING else (no email, name or flag). It is a
// separate route from users/by-email (which stays narrowed to { user_id, is_active }, DV-4). Signed
// aramo-org-s2s-v2 with sign-service's own key (ORG_S2S_KEY_SIGN), the body bound by body_sha256, exact keys.
//
// The client fails closed: an unconfigured key, an unreachable org-service (or auth-service behind it), a
// non-2xx or a malformed answer raises; sign-service's binding turns that into "no match" (no offer).

export const ORG_USERS_VERIFIED_BY_EMAIL_PATH = '/internal/org/users/verified-by-email';
/** The DI token sign-service binds to its OrgVerifiedEmailDirectory. */
export const ORG_VERIFIED_EMAIL_DIRECTORY = 'ORG_VERIFIED_EMAIL_DIRECTORY';
const TIMEOUT_MS = 5_000;
const EMAIL_MAX = 320;
const REQUEST_ID_MAX = 128;
const DEFAULT_URL = 'http://org-service:3005';
const URL_ENV = 'ORG_SERVICE_URL';

export interface OrgVerifiedByEmailRequestV1 {
  email: string;
  request_id: string;
}

export interface OrgVerifiedByEmailV1 {
  match: { user_id: string; tenant_id: string } | null;
}

export interface OrgVerifiedEmailDirectory {
  verifiedUserByEmail(req: OrgVerifiedByEmailRequestV1): Promise<OrgVerifiedByEmailV1>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

/** The first bad field of a request body, or null. */
export function orgVerifiedByEmailRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  for (const k of Object.keys(v)) if (k !== 'email' && k !== 'request_id') return k;
  const e = v['email'];
  if (!isStr(e) || e.trim().length === 0 || e.length > EMAIL_MAX) return 'email';
  const r = v['request_id'];
  if (!isStr(r) || r.length === 0 || r.length > REQUEST_ID_MAX) return 'request_id';
  return null;
}

export function isOrgVerifiedByEmailV1(v: unknown): v is OrgVerifiedByEmailV1 {
  if (!isObj(v) || Object.keys(v).some((k) => k !== 'match')) return false;
  const m = v['match'];
  if (m === null) return true;
  return isObj(m) && Object.keys(m).every((k) => k === 'user_id' || k === 'tenant_id') && isStr(m['user_id']) && isStr(m['tenant_id']);
}

export type OrgVerifiedEmailSignedPost = { url: string; method: 'POST'; headers: Record<string, string>; body: string };

/** The signed request (caller sign; `secret` = ORG_S2S_KEY_SIGN). */
export function buildOrgVerifiedByEmailRequest(input: { baseUrl: string; body: OrgVerifiedByEmailRequestV1; secret: string; nowSec: number }): OrgVerifiedEmailSignedPost {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${ORG_USERS_VERIFIED_BY_EMAIL_PATH}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(input.body)}`;
  const signed = signOrgServiceRequest({ method: 'POST', url, caller: 'sign', secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'POST', headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(input.body) };
}

export type OrgVerifiedEmailFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface OrgVerifiedEmailClientOptions {
  fetchFn?: OrgVerifiedEmailFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onFailure?: (reason: string) => void;
}

/** The org-service could not answer (fail closed). */
export class OrgVerifiedEmailUnavailableError extends Error {
  readonly code = 'ORG_SERVICE_UNAVAILABLE';
  readonly statusCode = 503;
  constructor(readonly reason: string) {
    super(`The verified-email lookup could not be completed (${reason}).`);
    this.name = 'OrgVerifiedEmailUnavailableError';
  }
}

/** sign-service's client: one signed call per lookup. Never retried, never cached. */
export class OrgVerifiedEmailHttpClient implements OrgVerifiedEmailDirectory {
  private readonly fetchFn: OrgVerifiedEmailFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: OrgVerifiedEmailClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  }

  async verifiedUserByEmail(req: OrgVerifiedByEmailRequestV1): Promise<OrgVerifiedByEmailV1> {
    const secret = orgS2sKey('sign', this.env);
    if (secret === undefined) throw this.fail('not_configured');
    const signed = buildOrgVerifiedByEmailRequest({ baseUrl: this.env[URL_ENV] ?? DEFAULT_URL, body: req, secret, nowSec: Math.floor(Date.now() / 1000) });
    let res: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      res = await this.fetchFn(signed.url, { method: 'POST', headers: signed.headers, body: signed.body, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      throw this.fail(e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'org_unreachable');
    }
    if (!res.ok) throw this.fail(`status_${String(res.status)}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw this.fail('org_malformed');
    }
    if (!isOrgVerifiedByEmailV1(body)) throw this.fail('org_malformed');
    return body;
  }

  private fail(reason: string): Error {
    this.options.onFailure?.(reason);
    return new OrgVerifiedEmailUnavailableError(reason);
  }
}
