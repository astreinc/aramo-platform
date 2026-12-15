import { ORG_S2S_BODY_DIGEST_PARAM, orgS2sBodyDigest } from './microsoft-token-request.js';
import { orgS2sKey, signOrgServiceRequest, type OrgS2sProductCaller } from './org-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — the read contracts. The
// services other than org-service read users, tenants, memberships, tenant rosters, Sign seats,
// ATS visibility, teams and the /v1/me payload from org-service, which owns the identity schema,
// instead of reading the identity tables themselves. Private network only (nginx exposes no
// /internal/), signed aramo-org-s2s-v2 with the caller's own key; each route lists its callers
// (ORG_S2S_ROUTE_CALLERS). The tenant the caller is serving is part of the SIGNED query (or of the
// POST body bound by the signed body_sha256), and org-service answers only rows of that tenant.
//
//   GET  /internal/org/users/by-id?tenant_id=&user_id=        → OrgUserV1            (404 user_not_found)
//   POST /internal/org/users/batch?body_sha256=               → OrgUsersBatchV1      ({ tenant_id, user_ids ≤ 200 })
//   GET  /internal/org/users/by-email?tenant_id=&email=       → OrgUserByEmailV1     (404 user_not_found)
//   GET  /internal/org/tenants/by-id?tenant_id=               → OrgTenantV1          (404 tenant_not_found)
//   GET  /internal/org/tenants/by-slug?slug=                  → OrgTenantV1          (active tenants only; 404)
//   GET  /internal/org/memberships?tenant_id=&user_id=        → OrgMembershipV1      (404 membership_not_found)
//   GET  /internal/org/tenants/users?tenant_id=&cursor=&limit= → OrgTenantUsersPageV1 (paged roster)
//   GET  /internal/org/tenants/seats?tenant_id=&product=sign  → OrgTenantSeatsV1
//   GET  /internal/org/tenants/idp-policy?tenant_id=          → OrgTenantIdpPolicyV1 (D-7(b) S3b: Sign's "Signed in with …")
//   GET  /internal/org/visibility?tenant_id=&principal_id=&max_depth= → OrgVisibilityV1
//   GET  /internal/org/teams?tenant_id=                       → OrgTeamsV1
//   GET  /internal/org/me?tenant_id=&principal_id=            → OrgMeV1
//   GET  /internal/org/account-holders?audience=&after_user_id=&limit= → OrgAccountHoldersPageV1
//
// The tenant check (R-3): a user is answered only when the tenant that OWNS it (IC-1: one user, one
// tenant) is the requested tenant; a membership, roster, seat count, visibility, team list or /me
// only for the requested tenant. Two reads are not tenant-keyed, by purpose (typed divergences
// D7B-S2-DV-4 / DV-5): users/by-email answers the Aramo account holding an email in ANY tenant (Sign's
// R-5 signer SMS consent looks up a signer who may belong to another organization; the requested
// tenant is still signed and must exist), and tenants/by-slug resolves a host's slug (the caller does
// not know the tenant yet). DV-4 narrowed per PO ruling 2026-12-15: the PO accepted the cross-tenant
// by-email read ON CONDITION it is caller `sign` only AND answers only what the Sign SMS consent rule
// uses — its own V1 shape OrgUserByEmailV1 { user_id, is_active } (no email, name, tenant or dates),
// superseding R-3's "same shape" for this one route. account-holders is the platform operator's cross-tenant notice list
// (caller platform only).
//
// Callers FAIL CLOSED: an unconfigured key, an unreachable org-service, a non-2xx other than a read's
// 404, or a malformed answer raises (the caller's `unavailable` error — 503 ORG_SERVICE_UNAVAILABLE in
// the services). A read's 404 is null (nothing on record — what the identity read returned before).

export const ORG_USER_BY_ID_PATH = '/internal/org/users/by-id';
export const ORG_USERS_BATCH_PATH = '/internal/org/users/batch';
export const ORG_USER_BY_EMAIL_PATH = '/internal/org/users/by-email';
export const ORG_TENANT_BY_ID_PATH = '/internal/org/tenants/by-id';
export const ORG_TENANT_BY_SLUG_PATH = '/internal/org/tenants/by-slug';
export const ORG_MEMBERSHIP_PATH = '/internal/org/memberships';
export const ORG_TENANT_USERS_PATH = '/internal/org/tenants/users';
export const ORG_TENANT_SEATS_PATH = '/internal/org/tenants/seats';
export const ORG_TENANT_IDP_POLICY_PATH = '/internal/org/tenants/idp-policy';
export const ORG_VISIBILITY_PATH = '/internal/org/visibility';
export const ORG_TEAMS_PATH = '/internal/org/teams';
export const ORG_ME_PATH = '/internal/org/me';
export const ORG_ACCOUNT_HOLDERS_PATH = '/internal/org/account-holders';

/** The most user ids one batch read takes (the client splits a longer list). */
export const ORG_USERS_BATCH_MAX = 200;
/** The largest page of a tenant roster (and the default). */
export const ORG_TENANT_USERS_PAGE_MAX = 500;
/** The largest page of the account-holder list. */
export const ORG_ACCOUNT_HOLDERS_PAGE_MAX = 1000;
/** The deepest management chain the visibility read walks. */
export const ORG_VISIBILITY_MAX_DEPTH = 10;
/** The DI token every service binds to its OrgIdentityDirectory (the HTTP client; a spec's in-process binding). */
export const ORG_IDENTITY_DIRECTORY = 'ORG_IDENTITY_DIRECTORY';

// ── the V1 shapes ─────────────────────────────────────────────────────────────────────────────────

export interface OrgUserV1 {
  user_id: string;
  /** The tenant that owns the user (IC-1). */
  tenant_id: string;
  email: string;
  display_name: string | null;
  is_active: boolean;
  deactivated_at: string | null;
}

/**
 * DV-4 narrowed per PO ruling 2026-12-15 — the cross-tenant by-email answer carries only what the Sign
 * SMS consent rule (sign-service sms-consent-rules.ts) uses: which account, and whether it is active.
 */
export interface OrgUserByEmailV1 {
  user_id: string;
  is_active: boolean;
}

export interface OrgUsersBatchRequestV1 {
  tenant_id: string;
  user_ids: string[];
}

/** The users of the requested tenant among the ids asked for (an unknown or foreign id is omitted). */
export interface OrgUsersBatchV1 {
  tenant_id: string;
  users: OrgUserV1[];
}

/** The registered organization address and billing contact (the Sign billing profile reads it). */
export interface OrgTenantProfileV1 {
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state_province: string | null;
  postal_code: string | null;
  country_code: string | null;
  primary_contact_email: string | null;
}

export interface OrgTenantV1 {
  tenant_id: string;
  /** 'BUSINESS' | 'PERSONAL' as stored. */
  kind: string;
  /** PROVISIONED / ACTIVE / SUSPENDED / OFFBOARDING / CLOSED as stored. */
  status: string;
  is_active: boolean;
  /** The workspace name (the internal handle). */
  name: string;
  display_name: string | null;
  legal_name: string | null;
  /** The organization's name as people see it: display name, else legal name, else name. */
  organization_name: string;
  slug: string | null;
  legal_hold: boolean;
  /** The earliest active tenant_owner membership's user, or null. */
  owner_user_id: string | null;
  profile: OrgTenantProfileV1;
  /** When the tenant was created (ISO 8601; Sign's young-account rule reads the account age). */
  created_at: string;
  /**
   * R-3 `billing_country?` — the account's billing routing country (India Billing Regions directive v1.0
   * §4.4, ruling Q6), trimmed and upper-cased as stored: PERSONAL — the declared residence of the tenant's
   * latest PROVISIONED Personal signup; BUSINESS — the registered country (profile.country_code). Null when
   * none is on record. Absent from an older answer = null (the caller fails closed).
   */
  billing_country?: string | null;
  /**
   * Whether the tenant's email-domain claim is AUTHORITATIVE (Domain-Enforcement P3 §4: the sending gate of a
   * new self-service subscription; typed divergence SU-DV-2 — not in the R-3 table). Absent = false.
   */
  domain_authoritative?: boolean;
}

export interface OrgMembershipV1 {
  membership_id: string;
  user_id: string;
  tenant_id: string;
  is_active: boolean;
  /** INVITED | ACCEPTED | ACTIVE as stored. */
  invite_status: string;
  deactivated_at: string | null;
  /** The keys of the membership's active roles, sorted. */
  role_keys: string[];
  /** The scope union of those roles while the membership is active (the person's live role grants). */
  scopes: string[];
}

export interface OrgTenantUserV1 {
  membership_id: string;
  user_id: string;
  tenant_id: string;
  is_active: boolean;
  invite_status: string;
  deactivated_at: string | null;
  role_keys: string[];
  email: string;
  display_name: string | null;
}

/** One page of a tenant's roster: every membership (active and not), by display name then user id. */
export interface OrgTenantUsersPageV1 {
  tenant_id: string;
  items: OrgTenantUserV1[];
  next_cursor: string | null;
}

export interface OrgTenantSeatsV1 {
  tenant_id: string;
  product: 'sign';
  /** Seats in use: active, accepted members holding a Sign-seat role. */
  used: number;
}

/**
 * D-7(b) S3b — a tenant's sign-in provider pin (AUTH-SIGNIN-1 R1): whether the tenant ENFORCES a pin and the
 * pinned provider. Minimal: what Sign's "Signed in with …" label uses (sender-context identityProviderOf).
 */
export interface OrgTenantIdpPolicyV1 {
  tenant_id: string;
  enforced: boolean;
  pin: string | null;
}

export interface OrgVisibilityV1 {
  tenant_id: string;
  principal_id: string;
  /** The principal's transitive reports (management edges, depth ≤ max_depth). */
  report_user_ids: string[];
  /** The ACTIVE teams the principal belongs to. */
  team_ids: string[];
}

export interface OrgTeamV1 {
  team_id: string;
  name: string;
  is_active: boolean;
  member_user_ids: string[];
}

export interface OrgTeamsV1 {
  tenant_id: string;
  teams: OrgTeamV1[];
}

export interface OrgMeViewV1 {
  user: { display_name: string | null; email: string };
  roles: string[];
  tenant: { display_name: string; status: string };
}

export interface OrgProductAvailabilityV1 {
  key: string;
  subscribed: boolean;
  authorized: boolean;
  available: boolean;
  entry_path: string | null;
  reason: string | null;
  org_access?: string;
}

export interface OrgMeV1 {
  tenant_id: string;
  principal_id: string;
  /** The /v1/me payload, or null when the principal has no membership in the tenant. */
  me: OrgMeViewV1 | null;
  /** The /v1/me/products payload. */
  products: { tenant_id: string; products: OrgProductAvailabilityV1[] };
}

export type OrgAccountHolderAudience = 'ALL' | 'PERSONAL';

export interface OrgAccountHolderV1 {
  user_id: string;
  tenant_id: string;
  email: string;
  tenant_kind: string;
}

export interface OrgAccountHoldersPageV1 {
  items: OrgAccountHolderV1[];
  /** Pass as after_user_id for the next page; null = last page. */
  next_after_user_id: string | null;
}

// ── the reader every service binds (ORG_IDENTITY_DIRECTORY) ───────────────────────────────────────

export interface OrgIdentityDirectory {
  user(q: { tenant_id: string; user_id: string }, requestId?: string): Promise<OrgUserV1 | null>;
  /** Any number of ids (the HTTP client sends batches of ≤ ORG_USERS_BATCH_MAX). */
  users(q: { tenant_id: string; user_ids: readonly string[] }, requestId?: string): Promise<OrgUserV1[]>;
  /** DV-4 (narrowed): caller `sign` only; the account's id and active flag, never its other fields. */
  userByEmail(q: { tenant_id: string; email: string }, requestId?: string): Promise<OrgUserByEmailV1 | null>;
  tenant(q: { tenant_id: string }, requestId?: string): Promise<OrgTenantV1 | null>;
  tenantBySlug(q: { slug: string }, requestId?: string): Promise<OrgTenantV1 | null>;
  membership(q: { tenant_id: string; user_id: string }, requestId?: string): Promise<OrgMembershipV1 | null>;
  tenantUsers(q: { tenant_id: string; cursor?: string | null; limit?: number }, requestId?: string): Promise<OrgTenantUsersPageV1>;
  seats(q: { tenant_id: string; product: 'sign' }, requestId?: string): Promise<OrgTenantSeatsV1>;
  /** D-7(b) S3b — caller `sign` only: the tenant's provider pin (enforced + pin). */
  idpPolicy(q: { tenant_id: string }, requestId?: string): Promise<OrgTenantIdpPolicyV1>;
  visibility(q: { tenant_id: string; principal_id: string; max_depth: number }, requestId?: string): Promise<OrgVisibilityV1>;
  teams(q: { tenant_id: string }, requestId?: string): Promise<OrgTeamsV1>;
  me(q: { tenant_id: string; principal_id: string }, requestId?: string): Promise<OrgMeV1>;
  accountHolders(q: { audience: OrgAccountHolderAudience; after_user_id: string | null; limit: number }, requestId?: string): Promise<OrgAccountHoldersPageV1>;
}

/** Every member of a tenant's roster (all pages; a runaway cursor stops at 100 pages). */
export async function listAllOrgTenantUsers(dir: Pick<OrgIdentityDirectory, 'tenantUsers'>, tenant_id: string, requestId?: string): Promise<OrgTenantUserV1[]> {
  const out: OrgTenantUserV1[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 100; page++) {
    const r: OrgTenantUsersPageV1 = await dir.tenantUsers({ tenant_id, cursor, limit: ORG_TENANT_USERS_PAGE_MAX }, requestId);
    out.push(...r.items);
    if (r.next_cursor === null) return out;
    cursor = r.next_cursor;
  }
  return out;
}

// ── request builders (the client and the Pact consumers use these) ────────────────────────────────

export type OrgSignedGet = { url: string; method: 'GET'; headers: Record<string, string> };
export type OrgSignedPost = { url: string; method: 'POST'; headers: Record<string, string>; body: string };

function queryOf(params: Record<string, string | number | null | undefined>): string {
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return pairs.join('&');
}

/** A signed GET of one of the directory reads. `secret` = the caller's key. */
export function buildOrgDirectoryGet(input: {
  baseUrl: string;
  path: string;
  query: Record<string, string | number | null | undefined>;
  caller: OrgS2sProductCaller;
  secret: string;
  nowSec: number;
}): OrgSignedGet {
  const base = input.baseUrl.replace(/\/+$/, '');
  const q = queryOf(input.query);
  const url = `${base}${input.path}${q.length > 0 ? `?${q}` : ''}`;
  const signed = signOrgServiceRequest({ method: 'GET', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

/** The signed batch user read, the body bound by body_sha256. */
export function buildOrgUsersBatchRequest(input: {
  baseUrl: string;
  request: OrgUsersBatchRequestV1;
  caller: OrgS2sProductCaller;
  secret: string;
  nowSec: number;
}): OrgSignedPost {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${ORG_USERS_BATCH_PATH}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(input.request)}`;
  const signed = signOrgServiceRequest({ method: 'POST', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'POST', headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(input.request) };
}

// ── shape checks (the client validates every answer; the server validates the batch body) ────────

export const ORG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNStr = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

export function isOrgUserV1(v: unknown): v is OrgUserV1 {
  return (
    isObj(v) &&
    isStr(v['user_id']) &&
    isStr(v['tenant_id']) &&
    isStr(v['email']) &&
    isNStr(v['display_name']) &&
    isBool(v['is_active']) &&
    isNStr(v['deactivated_at'])
  );
}

/** Exactly the two keys of OrgUserByEmailV1 (anything more is malformed: the narrowing is the contract). */
export function isOrgUserByEmailV1(v: unknown): v is OrgUserByEmailV1 {
  if (!isObj(v)) return false;
  const keys = Object.keys(v).sort();
  return keys.length === 2 && keys[0] === 'is_active' && keys[1] === 'user_id' && isStr(v['user_id']) && isBool(v['is_active']);
}

export function isOrgUsersBatchV1(v: unknown): v is OrgUsersBatchV1 {
  return isObj(v) && isStr(v['tenant_id']) && Array.isArray(v['users']) && v['users'].every(isOrgUserV1);
}

function isOrgTenantProfileV1(v: unknown): v is OrgTenantProfileV1 {
  return (
    isObj(v) &&
    ['address_line1', 'address_line2', 'city', 'state_province', 'postal_code', 'country_code', 'primary_contact_email'].every((k) => isNStr(v[k]))
  );
}

export function isOrgTenantV1(v: unknown): v is OrgTenantV1 {
  return (
    isObj(v) &&
    isStr(v['tenant_id']) &&
    isStr(v['kind']) &&
    isStr(v['status']) &&
    isBool(v['is_active']) &&
    isStr(v['name']) &&
    isNStr(v['display_name']) &&
    isNStr(v['legal_name']) &&
    isStr(v['organization_name']) &&
    isNStr(v['slug']) &&
    isBool(v['legal_hold']) &&
    isNStr(v['owner_user_id']) &&
    isOrgTenantProfileV1(v['profile']) &&
    isStr(v['created_at']) &&
    (v['billing_country'] === undefined || isNStr(v['billing_country'])) &&
    (v['domain_authoritative'] === undefined || isBool(v['domain_authoritative']))
  );
}

function isMembershipCore(v: Obj): boolean {
  return (
    isStr(v['membership_id']) &&
    isStr(v['user_id']) &&
    isStr(v['tenant_id']) &&
    isBool(v['is_active']) &&
    isStr(v['invite_status']) &&
    isNStr(v['deactivated_at']) &&
    isStrArr(v['role_keys'])
  );
}

export function isOrgMembershipV1(v: unknown): v is OrgMembershipV1 {
  return isObj(v) && isMembershipCore(v) && isStrArr(v['scopes']);
}

export function isOrgTenantUserV1(v: unknown): v is OrgTenantUserV1 {
  return isObj(v) && isMembershipCore(v) && isStr(v['email']) && isNStr(v['display_name']);
}

export function isOrgTenantUsersPageV1(v: unknown): v is OrgTenantUsersPageV1 {
  return isObj(v) && isStr(v['tenant_id']) && Array.isArray(v['items']) && v['items'].every(isOrgTenantUserV1) && isNStr(v['next_cursor']);
}

export function isOrgTenantSeatsV1(v: unknown): v is OrgTenantSeatsV1 {
  return isObj(v) && isStr(v['tenant_id']) && v['product'] === 'sign' && typeof v['used'] === 'number' && Number.isSafeInteger(v['used']) && v['used'] >= 0;
}

export function isOrgTenantIdpPolicyV1(v: unknown): v is OrgTenantIdpPolicyV1 {
  return isObj(v) && isStr(v['tenant_id']) && typeof v['enforced'] === 'boolean' && isNStr(v['pin']);
}

export function isOrgVisibilityV1(v: unknown): v is OrgVisibilityV1 {
  return isObj(v) && isStr(v['tenant_id']) && isStr(v['principal_id']) && isStrArr(v['report_user_ids']) && isStrArr(v['team_ids']);
}

export function isOrgTeamsV1(v: unknown): v is OrgTeamsV1 {
  return (
    isObj(v) &&
    isStr(v['tenant_id']) &&
    Array.isArray(v['teams']) &&
    v['teams'].every((t) => isObj(t) && isStr(t['team_id']) && isStr(t['name']) && isBool(t['is_active']) && isStrArr(t['member_user_ids']))
  );
}

function isMeView(v: unknown): v is OrgMeViewV1 {
  if (!isObj(v) || !isStrArr(v['roles'])) return false;
  const u = v['user'];
  const t = v['tenant'];
  return isObj(u) && isNStr(u['display_name']) && isStr(u['email']) && isObj(t) && isStr(t['display_name']) && isStr(t['status']);
}

function isProduct(v: unknown): v is OrgProductAvailabilityV1 {
  return (
    isObj(v) &&
    isStr(v['key']) &&
    isBool(v['subscribed']) &&
    isBool(v['authorized']) &&
    isBool(v['available']) &&
    isNStr(v['entry_path']) &&
    isNStr(v['reason']) &&
    (v['org_access'] === undefined || isStr(v['org_access']))
  );
}

export function isOrgMeV1(v: unknown): v is OrgMeV1 {
  if (!isObj(v) || !isStr(v['tenant_id']) || !isStr(v['principal_id'])) return false;
  if (v['me'] !== null && !isMeView(v['me'])) return false;
  const p = v['products'];
  return isObj(p) && isStr(p['tenant_id']) && Array.isArray(p['products']) && p['products'].every(isProduct);
}

export function isOrgAccountHoldersPageV1(v: unknown): v is OrgAccountHoldersPageV1 {
  return (
    isObj(v) &&
    Array.isArray(v['items']) &&
    v['items'].every((i) => isObj(i) && isStr(i['user_id']) && isStr(i['tenant_id']) && isStr(i['email']) && isStr(i['tenant_kind'])) &&
    isNStr(v['next_after_user_id'])
  );
}

/** Server-side check of a batch read body: the first bad field, or null. */
export function orgUsersBatchRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  for (const k of Object.keys(v)) if (k !== 'tenant_id' && k !== 'user_ids') return k;
  if (!isStr(v['tenant_id']) || !ORG_UUID_RE.test(v['tenant_id'])) return 'tenant_id';
  const ids = v['user_ids'];
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > ORG_USERS_BATCH_MAX) return 'user_ids';
  if (!ids.every((id) => isStr(id) && ORG_UUID_RE.test(id))) return 'user_ids';
  return null;
}

// ── the HTTP client ───────────────────────────────────────────────────────────────────────────────

export type OrgDirectoryFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The default refusal: the services pass their own (503 ORG_SERVICE_UNAVAILABLE). */
export class OrgDirectoryUnavailableError extends Error {
  readonly code = 'ORG_SERVICE_UNAVAILABLE';
  readonly statusCode = 503;
  constructor(
    readonly reason: string,
    readonly requestId: string,
  ) {
    super(`The organization details could not be read (${reason}).`);
    this.name = 'OrgDirectoryUnavailableError';
  }
}

export interface OrgIdentityDirectoryClientOptions {
  /** The calling service's org S2S identity (its key signs every request). */
  caller: OrgS2sProductCaller;
  fetchFn?: OrgDirectoryFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** The error a failed read raises (never carries a key). Default: OrgDirectoryUnavailableError. */
  unavailable?: (reason: string, requestId: string) => Error;
  /** Told why a read failed (never a key). */
  onFailure?: (what: string, reason: string) => void;
}

export const ORG_DIRECTORY_TIMEOUT_MS = 5_000;
const DEFAULT_URL = 'http://org-service:3005';
const URL_ENV = 'ORG_SERVICE_URL';

/** The services' OrgIdentityDirectory: every read is one signed call to org-service. Never caches. */
export class OrgIdentityDirectoryHttpClient implements OrgIdentityDirectory {
  private readonly fetchFn: OrgDirectoryFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: OrgIdentityDirectoryClientOptions) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? ORG_DIRECTORY_TIMEOUT_MS;
  }

  async user(q: { tenant_id: string; user_id: string }, requestId = 'unknown'): Promise<OrgUserV1 | null> {
    const body = await this.get(ORG_USER_BY_ID_PATH, { tenant_id: q.tenant_id, user_id: q.user_id }, requestId, true);
    if (body === null) return null;
    if (!isOrgUserV1(body) || body.user_id !== q.user_id || body.tenant_id !== q.tenant_id) throw this.fail('user read', 'org_malformed', requestId);
    return body;
  }

  async users(q: { tenant_id: string; user_ids: readonly string[] }, requestId = 'unknown'): Promise<OrgUserV1[]> {
    const ids = [...new Set(q.user_ids)];
    const out: OrgUserV1[] = [];
    for (let i = 0; i < ids.length; i += ORG_USERS_BATCH_MAX) {
      const request: OrgUsersBatchRequestV1 = { tenant_id: q.tenant_id, user_ids: ids.slice(i, i + ORG_USERS_BATCH_MAX) };
      const req = buildOrgUsersBatchRequest({ baseUrl: this.baseUrl(), request, caller: this.options.caller, secret: this.secret(requestId), nowSec: nowSec() });
      const body = await this.send(req, requestId, 'user batch read', false);
      if (!isOrgUsersBatchV1(body) || body.tenant_id !== q.tenant_id) throw this.fail('user batch read', 'org_malformed', requestId);
      const asked = new Set(request.user_ids);
      for (const u of body.users) {
        if (!asked.has(u.user_id) || u.tenant_id !== q.tenant_id) throw this.fail('user batch read', 'org_malformed', requestId);
        out.push(u);
      }
    }
    return out;
  }

  async userByEmail(q: { tenant_id: string; email: string }, requestId = 'unknown'): Promise<OrgUserByEmailV1 | null> {
    const body = await this.get(ORG_USER_BY_EMAIL_PATH, { tenant_id: q.tenant_id, email: q.email }, requestId, true);
    if (body === null) return null;
    if (!isOrgUserByEmailV1(body)) throw this.fail('user read by email', 'org_malformed', requestId);
    return { user_id: body.user_id, is_active: body.is_active };
  }

  async tenant(q: { tenant_id: string }, requestId = 'unknown'): Promise<OrgTenantV1 | null> {
    const body = await this.get(ORG_TENANT_BY_ID_PATH, { tenant_id: q.tenant_id }, requestId, true);
    if (body === null) return null;
    if (!isOrgTenantV1(body) || body.tenant_id !== q.tenant_id) throw this.fail('tenant read', 'org_malformed', requestId);
    return body;
  }

  async tenantBySlug(q: { slug: string }, requestId = 'unknown'): Promise<OrgTenantV1 | null> {
    const body = await this.get(ORG_TENANT_BY_SLUG_PATH, { slug: q.slug }, requestId, true);
    if (body === null) return null;
    if (!isOrgTenantV1(body) || body.slug !== q.slug) throw this.fail('tenant read by slug', 'org_malformed', requestId);
    return body;
  }

  async membership(q: { tenant_id: string; user_id: string }, requestId = 'unknown'): Promise<OrgMembershipV1 | null> {
    const body = await this.get(ORG_MEMBERSHIP_PATH, { tenant_id: q.tenant_id, user_id: q.user_id }, requestId, true);
    if (body === null) return null;
    if (!isOrgMembershipV1(body) || body.tenant_id !== q.tenant_id || body.user_id !== q.user_id) throw this.fail('membership read', 'org_malformed', requestId);
    return body;
  }

  async tenantUsers(q: { tenant_id: string; cursor?: string | null; limit?: number }, requestId = 'unknown'): Promise<OrgTenantUsersPageV1> {
    const body = await this.get(ORG_TENANT_USERS_PATH, { tenant_id: q.tenant_id, cursor: q.cursor ?? null, limit: q.limit }, requestId, false);
    if (!isOrgTenantUsersPageV1(body) || body.tenant_id !== q.tenant_id || body.items.some((i) => i.tenant_id !== q.tenant_id)) {
      throw this.fail('tenant roster read', 'org_malformed', requestId);
    }
    return body;
  }

  async seats(q: { tenant_id: string; product: 'sign' }, requestId = 'unknown'): Promise<OrgTenantSeatsV1> {
    const body = await this.get(ORG_TENANT_SEATS_PATH, { tenant_id: q.tenant_id, product: q.product }, requestId, false);
    if (!isOrgTenantSeatsV1(body) || body.tenant_id !== q.tenant_id) throw this.fail('seat read', 'org_malformed', requestId);
    return body;
  }

  async idpPolicy(q: { tenant_id: string }, requestId = 'unknown'): Promise<OrgTenantIdpPolicyV1> {
    const body = await this.get(ORG_TENANT_IDP_POLICY_PATH, { tenant_id: q.tenant_id }, requestId, false);
    if (!isOrgTenantIdpPolicyV1(body) || body.tenant_id !== q.tenant_id) throw this.fail('provider pin read', 'org_malformed', requestId);
    return { tenant_id: body.tenant_id, enforced: body.enforced, pin: body.pin };
  }

  async visibility(q: { tenant_id: string; principal_id: string; max_depth: number }, requestId = 'unknown'): Promise<OrgVisibilityV1> {
    const body = await this.get(ORG_VISIBILITY_PATH, { tenant_id: q.tenant_id, principal_id: q.principal_id, max_depth: q.max_depth }, requestId, false);
    if (!isOrgVisibilityV1(body) || body.tenant_id !== q.tenant_id || body.principal_id !== q.principal_id) throw this.fail('visibility read', 'org_malformed', requestId);
    return body;
  }

  async teams(q: { tenant_id: string }, requestId = 'unknown'): Promise<OrgTeamsV1> {
    const body = await this.get(ORG_TEAMS_PATH, { tenant_id: q.tenant_id }, requestId, false);
    if (!isOrgTeamsV1(body) || body.tenant_id !== q.tenant_id) throw this.fail('teams read', 'org_malformed', requestId);
    return body;
  }

  async me(q: { tenant_id: string; principal_id: string }, requestId = 'unknown'): Promise<OrgMeV1> {
    const body = await this.get(ORG_ME_PATH, { tenant_id: q.tenant_id, principal_id: q.principal_id }, requestId, false);
    if (!isOrgMeV1(body) || body.tenant_id !== q.tenant_id || body.principal_id !== q.principal_id) throw this.fail('me read', 'org_malformed', requestId);
    return body;
  }

  async accountHolders(q: { audience: OrgAccountHolderAudience; after_user_id: string | null; limit: number }, requestId = 'unknown'): Promise<OrgAccountHoldersPageV1> {
    const body = await this.get(ORG_ACCOUNT_HOLDERS_PATH, { audience: q.audience, after_user_id: q.after_user_id, limit: q.limit }, requestId, false);
    if (!isOrgAccountHoldersPageV1(body)) throw this.fail('account holder read', 'org_malformed', requestId);
    return body;
  }

  // ── transport ──

  private baseUrl(): string {
    return this.env[URL_ENV] ?? DEFAULT_URL;
  }

  private secret(requestId: string): string {
    const s = orgS2sKey(this.options.caller, this.env);
    if (s === undefined) throw this.fail('read', 'not_configured', requestId);
    return s;
  }

  private fail(what: string, reason: string, requestId: string): Error {
    this.options.onFailure?.(what, reason);
    return this.options.unavailable?.(reason, requestId) ?? new OrgDirectoryUnavailableError(reason, requestId);
  }

  private async get(path: string, query: Record<string, string | number | null | undefined>, requestId: string, notFoundIsNull: boolean): Promise<unknown | null> {
    const req = buildOrgDirectoryGet({ baseUrl: this.baseUrl(), path, query, caller: this.options.caller, secret: this.secret(requestId), nowSec: nowSec() });
    return this.send(req, requestId, path, notFoundIsNull);
  }

  private async send(req: OrgSignedGet | OrgSignedPost, requestId: string, what: string, notFoundIsNull: boolean): Promise<unknown | null> {
    let res: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      res = await this.fetchFn(req.url, {
        method: req.method,
        headers: req.headers,
        ...('body' in req ? { body: req.body } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw this.fail(what, e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'org_unreachable', requestId);
    }
    if (res.status === 404 && notFoundIsNull) return null;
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
