import { ORG_S2S_BODY_DIGEST_PARAM, orgS2sBodyDigest } from './microsoft-token-request.js';
import { buildOrgAuditEventRequest, isOrgAuditEventResponseV1, type OrgAuditEventRequestV1 } from './org-directory-contract.js';
import { orgS2sKey, signOrgServiceRequest } from './org-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 — the sign-in contracts. auth-service
// (the compact-token minter) resolves a sign-in against org-service, which owns the identity schema,
// instead of reading and writing the identity tables itself. Its sign-in link data (ExternalIdentity,
// ExternalIdentityIdp, PendingIdentityLink) is auth-service's own (R-2 / R-5); org-service never reads it
// and keys everything here by the Aramo user_id. Private network only (nginx exposes no /internal/),
// signed aramo-org-s2s-v2 with auth-service's own key (ORG_S2S_KEY_AUTH); every route takes caller `auth`
// only (ORG_S2S_ROUTE_CALLERS).
//
// Reads (GET; the query is signed):
//   /internal/org/sign-in/users/by-id?user_id=                  → OrgSignInUserV1     (404 user_not_found)
//   /internal/org/sign-in/users/by-email?email=                 → OrgSignInUserV1     (404 user_not_found)
//   /internal/org/sign-in/tenants?user_id=                      → OrgSignInTenantsV1  (active memberships of active tenants)
//   /internal/org/sign-in/mint?tenant_id=&user_id=&consumer=    → OrgSignInMintV1     (404 membership_not_found)
//   /internal/org/sign-in/host?slug=                            → OrgSignInHostV1     (active tenants; 404 tenant_not_found)
// Commands (POST; the body is bound by the signed body_sha256):
//   /internal/org/sign-in/idp-policy                            → OrgSignInIdpDecisionV1
//   /internal/org/sign-in/link-attach-policy                    → OrgSignInLinkAttachPolicyV1 (D-7(b) S4b part 2)
//   /internal/org/invitations/activate-accepted                 → OrgActivateAcceptedResultV1
//   /internal/org/tenants/status/transition                     → OrgTenantStatusTransitionResultV1
// Audit: the existing POST /internal/org/audit-events, with auth-service's session and link event types on
// its allowlist (ORG_AUDIT_EVENT_TYPES_BY_CALLER_V1, version 2), tenant-scoped or global.
//
// Not tenant-keyed, by purpose (typed divergence D7B-S4-DV-1): a sign-in does not know its tenant until
// org-service names it. The user reads answer the account holding a user id or an email in any tenant,
// and only what the sign-in uses ({ user_id, email, is_active }); caller `auth` only. Tenant isolation
// is enforced where a tenant is named: mint answers only for a (user, tenant) membership on record, the
// identity-provider decision only for a tenant the user is an active member of, and the status
// transition only for a tenant whose owner membership org-service finds itself.
//
// The mint read (D7B-S4-DV-2) answers what the token minter stamps, in the order the minter used:
//   1. the consumer's product capability against the tenant's LIVE entitlements (the D-4 precedent:
//      the entitlement read happens inside org-service); an unreadable entitlement store is
//      `not_entitled` (fail closed), a consumer with no product capability `not_supported`;
//   2. only when entitled: the membership's site and the role-scope union (site rule unchanged; a `sign`
//      consumer adds its custom Sign role scopes), and the CURRENT AuthorizationVersion (HF-AUTH-1).
//
// The identity-provider decision (AUTH-SIGNIN-1 R1/R2, Apple Go-Live A1 L-6) stays ONE rule in org-service.
// auth-service sends the facts it owns about the user's sign-in links (recorded providers; whether a
// legacy link without a recorded provider exists); org-service owns the tenant's policy and pin, and
// writes the pin (compare-and-set) when the tenant's owner first federates.
//
// The link-attach facts (Apple Go-Live A1 L-5, D-7(b) S4b part 2): proven account linking writes auth-service's
// link tables, and the organization facts its attach policy reads come from here — whether the user is
// active (is_active and not deactivated), the account email (auth-service's security email and the code
// target), and whether the tenant permits the provider (PERSONAL: google | apple only; an enforced BUSINESS
// tenant with a pin: only the pinned provider). Read-only: it never pins a provider (idp-policy does that on
// the owner's first federation, not on a proven link).
//
// The status transition takes a per-caller policy (ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1): `auth`
// may only take a PROVISIONED tenant ACTIVE on the owner's first session (source owner_first_session),
// with the system actor, when org-service finds the user holds the activating owner role there.
//
// Callers FAIL CLOSED: an unconfigured key, an unreachable org-service, a non-2xx other than a read's 404,
// or a malformed answer raises (OrgSignInUnavailableError). A read's 404 is null.

export const ORG_SIGN_IN_USER_BY_ID_PATH = '/internal/org/sign-in/users/by-id';
export const ORG_SIGN_IN_USER_BY_EMAIL_PATH = '/internal/org/sign-in/users/by-email';
export const ORG_SIGN_IN_TENANTS_PATH = '/internal/org/sign-in/tenants';
export const ORG_SIGN_IN_MINT_PATH = '/internal/org/sign-in/mint';
export const ORG_SIGN_IN_HOST_PATH = '/internal/org/sign-in/host';
export const ORG_SIGN_IN_IDP_POLICY_PATH = '/internal/org/sign-in/idp-policy';
export const ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH = '/internal/org/sign-in/link-attach-policy';
export const ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH = '/internal/org/invitations/activate-accepted';
export const ORG_TENANT_STATUS_TRANSITION_PATH = '/internal/org/tenants/status/transition';

/** The DI token auth-service binds to its OrgSignInDirectory (the HTTP client; a spec's in-process binding). */
export const ORG_SIGN_IN_DIRECTORY = 'ORG_SIGN_IN_DIRECTORY';
export const ORG_SIGN_IN_TIMEOUT_MS = 5_000;
const EMAIL_MAX = 320;
const REQUEST_ID_MAX = 128;

// ── the V1 shapes ─────────────────────────────────────────────────────────────────────────────────

export interface OrgSignInUserV1 {
  user_id: string;
  email: string;
  is_active: boolean;
}

export interface OrgSignInTenantV1 {
  tenant_id: string;
  /** 'BUSINESS' | 'PERSONAL' as stored. */
  kind: string;
  /** PROVISIONED / ACTIVE / SUSPENDED / OFFBOARDING / CLOSED as stored. */
  status: string;
}

export interface OrgSignInTenantsV1 {
  user_id: string;
  tenants: OrgSignInTenantV1[];
}

export type OrgSignInMintV1 =
  | { status: 'ok'; tenant_id: string; user_id: string; site_id: string | null; scopes: string[]; authz_version: number }
  | { status: 'not_entitled' | 'not_supported'; tenant_id: string; user_id: string };

export interface OrgSignInHostV1 {
  tenant_id: string;
  /** The tenant's pinned Hosted-UI provider (Home Realm Discovery), or null. */
  identity_provider: string | null;
}

export interface OrgSignInIdpPolicyRequestV1 {
  user_id: string;
  /** The tenant the sign-in selected, or null (org-service reads the user's single membership tenant). */
  tenant_id: string | null;
  /** The provider the identity token names, as received (normalized by org-service). */
  idp: string | null;
  /** This sign-in is about to create the user's first link (reconcile by verified email). */
  linking: boolean;
  /** auth-service's facts: the providers recorded on the user's links. */
  recorded_idps: string[];
  /** auth-service's facts: the user holds a link with no recorded provider (pre-R2 legacy). */
  has_unrecorded_link: boolean;
  request_id: string;
}

export type OrgSignInIdpDecisionV1 =
  | { ok: true; pinned_now: boolean }
  | { ok: false; reason: 'idp_not_permitted_for_tenant' | 'idp_identity_conflict' };

export interface OrgSignInLinkAttachPolicyRequestV1 {
  user_id: string;
  /** The provider to attach, as auth-service normalized it ('google' | 'microsoft' | 'apple'). */
  idp: string;
  request_id: string;
}

export interface OrgSignInLinkAttachPolicyV1 {
  user_id: string;
  /** The user exists, is active and is not deactivated. */
  active: boolean;
  /** The account email (null when no user is on record). */
  account_email: string | null;
  /** The user's tenant permits this provider (false when no user is on record). */
  idp_permitted: boolean;
}

export interface OrgActivateAcceptedRequestV1 {
  user_id: string;
  request_id: string;
}

export interface OrgActivateAcceptedResultV1 {
  user_id: string;
  activated: number;
}

export interface OrgTenantStatusTransitionRequestV1 {
  tenant_id: string;
  /** The member whose session triggers the change (the owner on its first session). */
  user_id: string;
  to: string;
  source: string;
  request_id: string;
}

export interface OrgTenantStatusTransitionResultV1 {
  tenant_id: string;
  status: string;
  /** False when the tenant was not in a state the caller's policy may change (nothing written). */
  changed: boolean;
}

export interface OrgTenantStatusTransitionCallerPolicyV1 {
  from: readonly string[];
  to: readonly string[];
  sources: readonly string[];
  /** The member must hold one of these role keys in the tenant (org-service checks; never the caller). */
  requires_any_held: readonly string[];
  actor_type: 'system';
}

/**
 * Who may change a tenant's status through tenants/status/transition (version 1). A caller with no entry
 * is refused. D-7(b) S4: auth-service's owner first-session activation only (requires_any_held equals
 * @aramo/identity-contracts TENANT_ACTIVATING_OWNER_ROLE_KEYS; org-service asserts the two agree). The
 * platform operator's lifecycle actions join in S3b with their own entry.
 */
export const ORG_TENANT_STATUS_TRANSITION_CALLER_POLICY_V1: Readonly<Partial<Record<'auth' | 'platform', OrgTenantStatusTransitionCallerPolicyV1>>> = {
  auth: { from: ['PROVISIONED'], to: ['ACTIVE'], sources: ['owner_first_session'], requires_any_held: ['tenant_owner'], actor_type: 'system' },
};

// ── the port auth-service binds (ORG_SIGN_IN_DIRECTORY) ───────────────────────────────────────────

export interface OrgSignInDirectory {
  userById(user_id: string, requestId?: string): Promise<OrgSignInUserV1 | null>;
  userByEmail(email: string, requestId?: string): Promise<OrgSignInUserV1 | null>;
  tenantsOfUser(user_id: string, requestId?: string): Promise<OrgSignInTenantsV1>;
  mint(q: { tenant_id: string; user_id: string; consumer: string }, requestId?: string): Promise<OrgSignInMintV1 | null>;
  hostBySlug(slug: string, requestId?: string): Promise<OrgSignInHostV1 | null>;
  idpPolicy(req: OrgSignInIdpPolicyRequestV1): Promise<OrgSignInIdpDecisionV1>;
  linkAttachPolicy(req: OrgSignInLinkAttachPolicyRequestV1): Promise<OrgSignInLinkAttachPolicyV1>;
  activateAccepted(req: OrgActivateAcceptedRequestV1): Promise<OrgActivateAcceptedResultV1>;
  transitionTenantStatus(req: OrgTenantStatusTransitionRequestV1): Promise<OrgTenantStatusTransitionResultV1>;
  recordAudit(event: OrgAuditEventRequestV1): Promise<{ id: string }>;
}

// ── server-side checks: the first bad field, or null ──────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The consumers a compact token is minted for (libs/auth-core ConsumerType + the native `sign`). */
export const ORG_SIGN_IN_CONSUMER_RE = /^[a-z][a-z_]{0,31}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNStr = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isUuid = (v: unknown): v is string => isStr(v) && UUID_RE.test(v);
const isRequestId = (v: unknown): v is string => isStr(v) && v.length > 0 && v.length <= REQUEST_ID_MAX;
const isShortStr = (max: number) => (v: unknown): v is string => isStr(v) && v.length > 0 && v.length <= max;

function unknownKey(o: Obj, allowed: readonly string[]): string | null {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) return k;
  return null;
}

export function orgSignInEmailProblem(v: unknown): boolean {
  return !isStr(v) || v.length === 0 || v.length > EMAIL_MAX || !v.includes('@');
}

export function orgSignInIdpPolicyRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const extra = unknownKey(v, ['user_id', 'tenant_id', 'idp', 'linking', 'recorded_idps', 'has_unrecorded_link', 'request_id']);
  if (extra !== null) return extra;
  if (!isUuid(v['user_id'])) return 'user_id';
  if (v['tenant_id'] !== null && !isUuid(v['tenant_id'])) return 'tenant_id';
  if (v['idp'] !== null && !isShortStr(64)(v['idp'])) return 'idp';
  if (!isBool(v['linking'])) return 'linking';
  const r = v['recorded_idps'];
  if (!isStrArr(r) || r.length > 16 || !r.every(isShortStr(64))) return 'recorded_idps';
  if (!isBool(v['has_unrecorded_link'])) return 'has_unrecorded_link';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

export function orgSignInLinkAttachPolicyRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const extra = unknownKey(v, ['user_id', 'idp', 'request_id']);
  if (extra !== null) return extra;
  if (!isUuid(v['user_id'])) return 'user_id';
  if (!isShortStr(64)(v['idp'])) return 'idp';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

export function orgActivateAcceptedRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const extra = unknownKey(v, ['user_id', 'request_id']);
  if (extra !== null) return extra;
  if (!isUuid(v['user_id'])) return 'user_id';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

export function orgTenantStatusTransitionRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const extra = unknownKey(v, ['tenant_id', 'user_id', 'to', 'source', 'request_id']);
  if (extra !== null) return extra;
  if (!isUuid(v['tenant_id'])) return 'tenant_id';
  if (!isUuid(v['user_id'])) return 'user_id';
  if (!isShortStr(32)(v['to'])) return 'to';
  if (!isShortStr(64)(v['source'])) return 'source';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

// ── answer shape checks (the client validates every answer) ───────────────────────────────────────

export function isOrgSignInUserV1(v: unknown): v is OrgSignInUserV1 {
  return isObj(v) && isStr(v['user_id']) && isStr(v['email']) && isBool(v['is_active']);
}

export function isOrgSignInTenantsV1(v: unknown): v is OrgSignInTenantsV1 {
  return (
    isObj(v) &&
    isStr(v['user_id']) &&
    Array.isArray(v['tenants']) &&
    v['tenants'].every((t) => isObj(t) && isStr(t['tenant_id']) && isStr(t['kind']) && isStr(t['status']))
  );
}

export function isOrgSignInMintV1(v: unknown): v is OrgSignInMintV1 {
  if (!isObj(v) || !isStr(v['tenant_id']) || !isStr(v['user_id'])) return false;
  if (v['status'] === 'not_entitled' || v['status'] === 'not_supported') return true;
  return (
    v['status'] === 'ok' &&
    isNStr(v['site_id']) &&
    isStrArr(v['scopes']) &&
    typeof v['authz_version'] === 'number' &&
    Number.isSafeInteger(v['authz_version'])
  );
}

export function isOrgSignInHostV1(v: unknown): v is OrgSignInHostV1 {
  return isObj(v) && isStr(v['tenant_id']) && isNStr(v['identity_provider']);
}

export function isOrgSignInIdpDecisionV1(v: unknown): v is OrgSignInIdpDecisionV1 {
  if (!isObj(v)) return false;
  if (v['ok'] === true) return isBool(v['pinned_now']);
  return v['ok'] === false && (v['reason'] === 'idp_not_permitted_for_tenant' || v['reason'] === 'idp_identity_conflict');
}

export function isOrgSignInLinkAttachPolicyV1(v: unknown): v is OrgSignInLinkAttachPolicyV1 {
  return isObj(v) && isStr(v['user_id']) && isBool(v['active']) && isNStr(v['account_email']) && isBool(v['idp_permitted']);
}

export function isOrgActivateAcceptedResultV1(v: unknown): v is OrgActivateAcceptedResultV1 {
  return isObj(v) && isStr(v['user_id']) && typeof v['activated'] === 'number' && Number.isSafeInteger(v['activated']);
}

export function isOrgTenantStatusTransitionResultV1(v: unknown): v is OrgTenantStatusTransitionResultV1 {
  return isObj(v) && isStr(v['tenant_id']) && isStr(v['status']) && isBool(v['changed']);
}

// ── request builders (the client and the Pact consumer use these) ─────────────────────────────────

export type OrgSignInSignedGet = { url: string; method: 'GET'; headers: Record<string, string> };
export type OrgSignInSignedPost = { url: string; method: 'POST'; headers: Record<string, string>; body: string };

/** A signed sign-in read; `query` pairs in any order (the signature normalizes them). `secret` = ORG_S2S_KEY_AUTH. */
export function buildOrgSignInGet(input: { baseUrl: string; path: string; query: Record<string, string>; secret: string; nowSec: number }): OrgSignInSignedGet {
  const base = input.baseUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams(input.query).toString();
  const url = `${base}${input.path}?${qs}`;
  const signed = signOrgServiceRequest({ method: 'GET', url, caller: 'auth', secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

/** A signed sign-in command, the body bound by body_sha256. */
export function buildOrgSignInPost(input: { baseUrl: string; path: string; body: object; secret: string; nowSec: number }): OrgSignInSignedPost {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${input.path}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(input.body)}`;
  const signed = signOrgServiceRequest({ method: 'POST', url, caller: 'auth', secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'POST', headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(input.body) };
}

// ── the HTTP client ───────────────────────────────────────────────────────────────────────────────

export type OrgSignInFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** org-service could not answer (or answered something the contract does not allow): fail closed. */
export class OrgSignInUnavailableError extends Error {
  readonly code = 'ORG_SERVICE_UNAVAILABLE';
  readonly statusCode = 503;
  constructor(
    readonly what: string,
    readonly reason: string,
    readonly requestId: string,
  ) {
    super(`The organization sign-in ${what} could not be completed (${reason}).`);
    this.name = 'OrgSignInUnavailableError';
  }
}

export interface OrgSignInDirectoryClientOptions {
  fetchFn?: OrgSignInFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onFailure?: (what: string, reason: string) => void;
}

const DEFAULT_URL = 'http://org-service:3005';
const URL_ENV = 'ORG_SERVICE_URL';

/** auth-service's OrgSignInDirectory: every call is one signed request to org-service as `auth`. Never retried. */
export class OrgSignInDirectoryHttpClient implements OrgSignInDirectory {
  private readonly fetchFn: OrgSignInFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: OrgSignInDirectoryClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? ORG_SIGN_IN_TIMEOUT_MS;
  }

  async userById(user_id: string, requestId = 'unknown'): Promise<OrgSignInUserV1 | null> {
    const body = await this.read(ORG_SIGN_IN_USER_BY_ID_PATH, { user_id }, requestId, 'user read');
    if (body === null) return null;
    if (!isOrgSignInUserV1(body) || body.user_id !== user_id) throw this.fail('user read', 'org_malformed', requestId);
    return body;
  }

  async userByEmail(email: string, requestId = 'unknown'): Promise<OrgSignInUserV1 | null> {
    const body = await this.read(ORG_SIGN_IN_USER_BY_EMAIL_PATH, { email }, requestId, 'user read');
    if (body === null) return null;
    if (!isOrgSignInUserV1(body)) throw this.fail('user read', 'org_malformed', requestId);
    return body;
  }

  async tenantsOfUser(user_id: string, requestId = 'unknown'): Promise<OrgSignInTenantsV1> {
    const body = await this.read(ORG_SIGN_IN_TENANTS_PATH, { user_id }, requestId, 'tenant read');
    if (body === null || !isOrgSignInTenantsV1(body) || body.user_id !== user_id) throw this.fail('tenant read', 'org_malformed', requestId);
    return body;
  }

  async mint(q: { tenant_id: string; user_id: string; consumer: string }, requestId = 'unknown'): Promise<OrgSignInMintV1 | null> {
    const body = await this.read(ORG_SIGN_IN_MINT_PATH, { tenant_id: q.tenant_id, user_id: q.user_id, consumer: q.consumer }, requestId, 'mint read');
    if (body === null) return null;
    if (!isOrgSignInMintV1(body) || body.tenant_id !== q.tenant_id || body.user_id !== q.user_id) throw this.fail('mint read', 'org_malformed', requestId);
    return body;
  }

  async hostBySlug(slug: string, requestId = 'unknown'): Promise<OrgSignInHostV1 | null> {
    const body = await this.read(ORG_SIGN_IN_HOST_PATH, { slug }, requestId, 'host read');
    if (body === null) return null;
    if (!isOrgSignInHostV1(body)) throw this.fail('host read', 'org_malformed', requestId);
    return body;
  }

  async idpPolicy(req: OrgSignInIdpPolicyRequestV1): Promise<OrgSignInIdpDecisionV1> {
    const body = await this.command(ORG_SIGN_IN_IDP_POLICY_PATH, req, req.request_id, 'provider decision');
    if (!isOrgSignInIdpDecisionV1(body)) throw this.fail('provider decision', 'org_malformed', req.request_id);
    return body;
  }

  async linkAttachPolicy(req: OrgSignInLinkAttachPolicyRequestV1): Promise<OrgSignInLinkAttachPolicyV1> {
    const body = await this.command(ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH, req, req.request_id, 'link attach policy');
    if (!isOrgSignInLinkAttachPolicyV1(body) || body.user_id !== req.user_id) throw this.fail('link attach policy', 'org_malformed', req.request_id);
    return body;
  }

  async activateAccepted(req: OrgActivateAcceptedRequestV1): Promise<OrgActivateAcceptedResultV1> {
    const body = await this.command(ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH, req, req.request_id, 'membership activation');
    if (!isOrgActivateAcceptedResultV1(body) || body.user_id !== req.user_id) throw this.fail('membership activation', 'org_malformed', req.request_id);
    return body;
  }

  async transitionTenantStatus(req: OrgTenantStatusTransitionRequestV1): Promise<OrgTenantStatusTransitionResultV1> {
    const body = await this.command(ORG_TENANT_STATUS_TRANSITION_PATH, req, req.request_id, 'tenant status change');
    if (!isOrgTenantStatusTransitionResultV1(body) || body.tenant_id !== req.tenant_id) throw this.fail('tenant status change', 'org_malformed', req.request_id);
    return body;
  }

  async recordAudit(event: OrgAuditEventRequestV1): Promise<{ id: string }> {
    const req = buildOrgAuditEventRequest({ baseUrl: this.baseUrl(), event, caller: 'auth', secret: this.secret('unknown', 'audit'), nowSec: nowSec() });
    const body = await this.send(req, 'unknown', 'audit', false);
    if (!isOrgAuditEventResponseV1(body)) throw this.fail('audit', 'org_malformed', 'unknown');
    return body;
  }

  // ── transport ──

  private baseUrl(): string {
    return this.env[URL_ENV] ?? DEFAULT_URL;
  }

  private secret(requestId: string, what: string): string {
    const s = orgS2sKey('auth', this.env);
    if (s === undefined) throw this.fail(what, 'not_configured', requestId);
    return s;
  }

  private fail(what: string, reason: string, requestId: string): Error {
    this.options.onFailure?.(what, reason);
    return new OrgSignInUnavailableError(what, reason, requestId);
  }

  private read(path: string, query: Record<string, string>, requestId: string, what: string): Promise<unknown> {
    const req = buildOrgSignInGet({ baseUrl: this.baseUrl(), path, query, secret: this.secret(requestId, what), nowSec: nowSec() });
    return this.send(req, requestId, what, true);
  }

  private command(path: string, body: object, requestId: string, what: string): Promise<unknown> {
    const req = buildOrgSignInPost({ baseUrl: this.baseUrl(), path, body, secret: this.secret(requestId, what), nowSec: nowSec() });
    return this.send(req, requestId, what, false);
  }

  /** The answer body; null for a read's 404 (nothing on record). */
  private async send(req: OrgSignInSignedGet | OrgSignInSignedPost, requestId: string, what: string, notFoundIsNull: boolean): Promise<unknown> {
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
    if (notFoundIsNull && res.status === 404) return null;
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
