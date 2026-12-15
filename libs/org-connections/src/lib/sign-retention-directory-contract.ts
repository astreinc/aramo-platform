import { ORG_S2S_BODY_DIGEST_PARAM, orgS2sBodyDigest } from './microsoft-token-request.js';
import { buildOrgDirectoryGet, ORG_UUID_RE, OrgDirectoryUnavailableError, type OrgDirectoryFetch, type OrgSignedPost } from './identity-directory-contract.js';
import { orgS2sKey, signOrgServiceRequest } from './org-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — the two set-based reads Sign's
// batch jobs (retention purge, convenience-data retention, privacy holds) need from org-service in place of
// the raw identity SQL libs/sign ran inside its sweeps. Caller `sign` ONLY. Private network only (nginx
// exposes no /internal/), signed aramo-org-s2s-v2 with Sign's own key.
//
//   GET  /internal/org/tenants/legal-holds              → OrgTenantLegalHoldsV1  (every tenant under Aramo legal hold)
//   POST /internal/org/users/lifecycle?body_sha256=     → OrgUsersLifecycleV1    ({ as_of, pairs ≤ 200 })
//
// Minimal fields by design: the hold list is tenant ids only; the lifecycle answer is three booleans per
// (tenant, user) pair, evaluated by org-service AT the caller's `as_of` instant, so no timestamp, name, email
// or status of an organization or a person leaves org-service.
//
//   tenant_closed        the tenant's status is CLOSED and COALESCE(closed_at, status_changed_at) <= as_of
//   membership_inactive  the user's membership in that tenant is inactive and COALESCE(deactivated_at, updated_at) <= as_of
//   user_inactive        the user (owned by that tenant, IC-1) is inactive and COALESCE(deactivated_at, updated_at) <= as_of
//
// Not tenant-keyed, by purpose (typed divergence D7B-S5-DV-1, the account-holders precedent): a retention
// sweep serves every Sign tenant at once. Each lifecycle pair is answered for its own tenant only (a user is
// matched only inside the tenant named in the pair), and an unknown pair answers three `false`s — exactly
// what the joins it replaces returned for a missing row.
//
// Callers FAIL CLOSED: an unconfigured key, an unreachable org-service, any non-2xx or a malformed answer
// raises (503 ORG_SERVICE_UNAVAILABLE in sign-service); a sweep that cannot read the holds deletes nothing.

export const ORG_TENANT_LEGAL_HOLDS_PATH = '/internal/org/tenants/legal-holds';
export const ORG_USERS_LIFECYCLE_PATH = '/internal/org/users/lifecycle';

/** The most (tenant, user) pairs one lifecycle read takes (the client splits a longer list). */
export const ORG_USERS_LIFECYCLE_MAX = 200;
/** The DI token sign-service binds to its OrgSignRetentionDirectory (the HTTP client; a spec's in-process binding). */
export const ORG_SIGN_RETENTION_DIRECTORY = 'ORG_SIGN_RETENTION_DIRECTORY';

// ── the V1 shapes ─────────────────────────────────────────────────────────────────────────────────

export interface OrgTenantLegalHoldsV1 {
  /** Every tenant whose legal_hold is set (TM-L12), ascending. */
  tenant_ids: string[];
}

export interface OrgTenantUserPairV1 {
  tenant_id: string;
  user_id: string;
}

export interface OrgUsersLifecycleRequestV1 {
  /** ISO 8601 instant the three conditions are evaluated at. */
  as_of: string;
  pairs: OrgTenantUserPairV1[];
}

export interface OrgUserLifecycleV1 {
  tenant_id: string;
  user_id: string;
  tenant_closed: boolean;
  membership_inactive: boolean;
  user_inactive: boolean;
}

/** One answer per DISTINCT requested pair, in request order. */
export interface OrgUsersLifecycleV1 {
  as_of: string;
  items: OrgUserLifecycleV1[];
}

// ── the reader sign-service binds (ORG_SIGN_RETENTION_DIRECTORY) ─────────────────────────────────────

export interface OrgSignRetentionDirectory {
  tenantsUnderLegalHold(requestId?: string): Promise<string[]>;
  /** Any number of pairs (the HTTP client sends batches of ≤ ORG_USERS_LIFECYCLE_MAX). */
  usersLifecycle(q: { as_of: Date; pairs: readonly OrgTenantUserPairV1[] }, requestId?: string): Promise<OrgUserLifecycleV1[]>;
}

// ── request builders (the client and the Pact consumer use these) ─────────────────────────────────

/** The signed lifecycle read, the body bound by body_sha256. `secret` = Sign's key. */
export function buildOrgUsersLifecycleRequest(input: { baseUrl: string; request: OrgUsersLifecycleRequestV1; secret: string; nowSec: number }): OrgSignedPost {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${ORG_USERS_LIFECYCLE_PATH}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(input.request)}`;
  const signed = signOrgServiceRequest({ method: 'POST', url, caller: 'sign', secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'POST', headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(input.request) };
}

// ── shape checks ──────────────────────────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isUuid = (v: unknown): v is string => typeof v === 'string' && ORG_UUID_RE.test(v);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export function isOrgTenantLegalHoldsV1(v: unknown): v is OrgTenantLegalHoldsV1 {
  return isObj(v) && Array.isArray(v['tenant_ids']) && v['tenant_ids'].every(isUuid);
}

export function isOrgUserLifecycleV1(v: unknown): v is OrgUserLifecycleV1 {
  return (
    isObj(v) &&
    isUuid(v['tenant_id']) &&
    isUuid(v['user_id']) &&
    isBool(v['tenant_closed']) &&
    isBool(v['membership_inactive']) &&
    isBool(v['user_inactive'])
  );
}

export function isOrgUsersLifecycleV1(v: unknown): v is OrgUsersLifecycleV1 {
  return isObj(v) && typeof v['as_of'] === 'string' && Array.isArray(v['items']) && v['items'].every(isOrgUserLifecycleV1);
}

/** Server-side check of a lifecycle read body: the first bad field, or null. */
export function orgUsersLifecycleRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  for (const k of Object.keys(v)) if (k !== 'as_of' && k !== 'pairs') return k;
  const asOf = v['as_of'];
  if (typeof asOf !== 'string' || !ISO_RE.test(asOf) || Number.isNaN(Date.parse(asOf))) return 'as_of';
  const pairs = v['pairs'];
  if (!Array.isArray(pairs) || pairs.length === 0 || pairs.length > ORG_USERS_LIFECYCLE_MAX) return 'pairs';
  for (const p of pairs) {
    if (!isObj(p) || Object.keys(p).length !== 2 || !isUuid(p['tenant_id']) || !isUuid(p['user_id'])) return 'pairs';
  }
  return null;
}

// ── the HTTP client ───────────────────────────────────────────────────────────────────────────────

export interface OrgSignRetentionDirectoryClientOptions {
  /**
   * Who signs the legal-hold read: `sign` (default; Sign's retention and purge sweeps) or `ats` (the ATS
   * talent-erasure hold check — PO ruling 2026-12-15). The user-lifecycle read is Sign's only and always
   * signs as `sign`.
   */
  caller?: 'sign' | 'ats';
  fetchFn?: OrgDirectoryFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** The error a failed read raises (never carries a key). Default: OrgDirectoryUnavailableError. */
  unavailable?: (reason: string, requestId: string) => Error;
  /** Told why a read failed (never a key). */
  onFailure?: (what: string, reason: string) => void;
}

export const ORG_SIGN_RETENTION_TIMEOUT_MS = 5_000;
const DEFAULT_URL = 'http://org-service:3005';
const URL_ENV = 'ORG_SERVICE_URL';
const pairKey = (p: OrgTenantUserPairV1): string => `${p.tenant_id}:${p.user_id}`;

/** Sign's OrgSignRetentionDirectory: every read is one signed call to org-service as `sign`. Never caches. */
export class OrgSignRetentionDirectoryHttpClient implements OrgSignRetentionDirectory {
  private readonly fetchFn: OrgDirectoryFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: OrgSignRetentionDirectoryClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? ORG_SIGN_RETENTION_TIMEOUT_MS;
  }

  async tenantsUnderLegalHold(requestId = 'unknown'): Promise<string[]> {
    const req = buildOrgDirectoryGet({ baseUrl: this.baseUrl(), path: ORG_TENANT_LEGAL_HOLDS_PATH, query: {}, caller: this.options.caller ?? 'sign', secret: this.secret(requestId, this.options.caller ?? 'sign'), nowSec: nowSec() });
    const body = await this.send(req, requestId, 'legal hold read');
    if (!isOrgTenantLegalHoldsV1(body)) throw this.fail('legal hold read', 'org_malformed', requestId);
    return body.tenant_ids;
  }

  async usersLifecycle(q: { as_of: Date; pairs: readonly OrgTenantUserPairV1[] }, requestId = 'unknown'): Promise<OrgUserLifecycleV1[]> {
    const seen = new Set<string>();
    const pairs: OrgTenantUserPairV1[] = [];
    for (const p of q.pairs) {
      const k = pairKey(p);
      if (seen.has(k)) continue;
      seen.add(k);
      pairs.push({ tenant_id: p.tenant_id, user_id: p.user_id });
    }
    const as_of = q.as_of.toISOString();
    const out: OrgUserLifecycleV1[] = [];
    for (let i = 0; i < pairs.length; i += ORG_USERS_LIFECYCLE_MAX) {
      const request: OrgUsersLifecycleRequestV1 = { as_of, pairs: pairs.slice(i, i + ORG_USERS_LIFECYCLE_MAX) };
      const req = buildOrgUsersLifecycleRequest({ baseUrl: this.baseUrl(), request, secret: this.secret(requestId), nowSec: nowSec() });
      const body = await this.send(req, requestId, 'user lifecycle read');
      if (!isOrgUsersLifecycleV1(body) || body.as_of !== as_of) throw this.fail('user lifecycle read', 'org_malformed', requestId);
      const asked = new Set(request.pairs.map(pairKey));
      const answered = new Set(body.items.map(pairKey));
      // Every pair asked is answered exactly once, and nothing else: a short or foreign answer is malformed.
      if (body.items.length !== asked.size || answered.size !== asked.size || [...answered].some((k) => !asked.has(k))) {
        throw this.fail('user lifecycle read', 'org_malformed', requestId);
      }
      out.push(...body.items);
    }
    return out;
  }

  // ── transport ──

  private baseUrl(): string {
    return this.env[URL_ENV] ?? DEFAULT_URL;
  }

  private secret(requestId: string, caller: 'sign' | 'ats' = 'sign'): string {
    const s = orgS2sKey(caller, this.env);
    if (s === undefined) throw this.fail('read', 'not_configured', requestId);
    return s;
  }

  private fail(what: string, reason: string, requestId: string): Error {
    this.options.onFailure?.(what, reason);
    return this.options.unavailable?.(reason, requestId) ?? new OrgDirectoryUnavailableError(reason, requestId);
  }

  private async send(req: { url: string; method: string; headers: Record<string, string>; body?: string }, requestId: string, what: string): Promise<unknown> {
    let res: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      res = await this.fetchFn(req.url, {
        method: req.method,
        headers: req.headers,
        ...(req.body !== undefined ? { body: req.body } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw this.fail(what, e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'org_unreachable', requestId);
    }
    if (!res.ok) throw this.fail(what, `status_${String(res.status)}`, requestId);
    try {
      return await res.json();
    } catch {
      throw this.fail(what, 'org_malformed', requestId);
    }
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
