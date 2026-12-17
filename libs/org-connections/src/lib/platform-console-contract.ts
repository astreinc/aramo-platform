import { buildOrgDirectoryGet, ORG_UUID_RE, type OrgSignedGet } from './identity-directory-contract.js';
import {
  buildOrgCommandRequest,
  type OrgCommandFetch,
  type OrgCommandRefusal,
  OrgCommandRefusedError,
  orgCommandPersonRefusal,
  OrgCommandUnavailableError,
  type OrgCommandSignedPost,
} from './identity-commands-contract.js';
import { isOrgDomainClaimOperatorViewV1, type OrgDomainClaimOperatorViewV1 } from './platform-commands-contract.js';
import { orgS2sKey } from './org-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-4 + D-7 (a) — the operator console's reads
// (and the one Personal pilot command) of organization data. platform-admin (the operator console), the CCP commercial
// console in libs/subscription and the console's provisioning / invite pre-checks read the identity schema through
// THESE routes, never in-process (R-7: identity reachable only by org-service). Private network only (nginx exposes
// no /internal/), signed aramo-org-s2s-v2 with platform-admin's own key (ORG_S2S_KEY_PLATFORM), caller `platform`
// ONLY (ORG_S2S_ROUTE_CALLERS); every POST body is bound by the signed body_sha256 and shape-checked (exact keys).
//
// The operator console is cross-tenant by purpose (an operator reads ANY tenant): these routes are NOT keyed by a
// tenant the caller serves. Typed divergence PU-DV-1: a separate, narrowly scoped platform-only family instead of
// widening the R-3 tenant-keyed reads; users/by-email (DV-4, caller sign only, { user_id, is_active }) is NOT
// widened — the provisioning pre-check answers no account data about an email, only the console's own refusal.
//
//   GET  /internal/org/platform/me?tenant_id=&user_id=              → OrgPlatformMeV1               (404 → null)
//   GET  /internal/org/platform/tenants?status=&q=                  → OrgPlatformTenantListV1
//   GET  /internal/org/platform/dashboard                           → OrgPlatformDashboardV1
//   GET  /internal/org/platform/tenants/detail?tenant_id=           → OrgPlatformTenantDetailV1     (404 → null)
//   GET  /internal/org/platform/tenants/audit?tenant_id=            → OrgPlatformTenantAuditV1      (404 → null)
//   GET  /internal/org/platform/tenants/domain?tenant_id=           → OrgDomainClaimOperatorViewV1  (404 → null)
//   GET  /internal/org/platform/tenants/owner-invite?tenant_id=     → OrgPlatformOwnerInviteV1      (404 → null)
//   POST /internal/org/platform/tenants/batch?body_sha256=          → OrgPlatformTenantsBatchV1     ({ tenant_ids ≤ 200 })
//   POST /internal/org/platform/users/batch?body_sha256=            → OrgPlatformUsersBatchV1       ({ user_ids ≤ 200 })
//   POST /internal/org/platform/operators?body_sha256=              → OrgPlatformOperatorsV1        ({ tenant_id, user_ids|null })
//   POST /internal/org/platform/provision-precheck?body_sha256=     → OrgPlatformProvisionPrecheckV1 (refusals re-raised)
//   POST /internal/org/platform/invite-precheck?body_sha256=        → OrgPlatformInvitePrecheckV1   (refusals re-raised)
//   POST /internal/org/platform/personal/review-evidence?body_sha256= → OrgPlatformPersonalReviewEvidenceV1 ({ tenant_ids ≤ 200 })
//   POST /internal/org/platform/personal/invites/issue?body_sha256= → OrgPlatformPersonalInviteV1   (R-4 command; refusals re-raised)
//
// Callers FAIL CLOSED: an unconfigured key, an unreachable org-service, a non-2xx other than a read's 404 or a refusal
// the operator must see, or a malformed answer raises the caller's `unavailable` error (503 ORG_SERVICE_UNAVAILABLE).

export const ORG_PLATFORM_ME_PATH = '/internal/org/platform/me';
export const ORG_PLATFORM_TENANTS_PATH = '/internal/org/platform/tenants';
export const ORG_PLATFORM_DASHBOARD_PATH = '/internal/org/platform/dashboard';
export const ORG_PLATFORM_TENANT_DETAIL_PATH = '/internal/org/platform/tenants/detail';
export const ORG_PLATFORM_TENANT_AUDIT_PATH = '/internal/org/platform/tenants/audit';
export const ORG_PLATFORM_TENANT_DOMAIN_PATH = '/internal/org/platform/tenants/domain';
export const ORG_PLATFORM_TENANT_OWNER_INVITE_PATH = '/internal/org/platform/tenants/owner-invite';
export const ORG_PLATFORM_TENANTS_BATCH_PATH = '/internal/org/platform/tenants/batch';
export const ORG_PLATFORM_USERS_BATCH_PATH = '/internal/org/platform/users/batch';
export const ORG_PLATFORM_OPERATORS_PATH = '/internal/org/platform/operators';
export const ORG_PLATFORM_PROVISION_PRECHECK_PATH = '/internal/org/platform/provision-precheck';
export const ORG_PLATFORM_INVITE_PRECHECK_PATH = '/internal/org/platform/invite-precheck';
export const ORG_PLATFORM_PERSONAL_REVIEW_EVIDENCE_PATH = '/internal/org/platform/personal/review-evidence';
export const ORG_PLATFORM_PERSONAL_INVITE_ISSUE_PATH = '/internal/org/platform/personal/invites/issue';

/** Every route of this family (each takes caller `platform` only). */
export const ORG_PLATFORM_CONSOLE_PATHS = [
  ORG_PLATFORM_ME_PATH,
  ORG_PLATFORM_TENANTS_PATH,
  ORG_PLATFORM_DASHBOARD_PATH,
  ORG_PLATFORM_TENANT_DETAIL_PATH,
  ORG_PLATFORM_TENANT_AUDIT_PATH,
  ORG_PLATFORM_TENANT_DOMAIN_PATH,
  ORG_PLATFORM_TENANT_OWNER_INVITE_PATH,
  ORG_PLATFORM_TENANTS_BATCH_PATH,
  ORG_PLATFORM_USERS_BATCH_PATH,
  ORG_PLATFORM_OPERATORS_PATH,
  ORG_PLATFORM_PROVISION_PRECHECK_PATH,
  ORG_PLATFORM_INVITE_PRECHECK_PATH,
  ORG_PLATFORM_PERSONAL_REVIEW_EVIDENCE_PATH,
  ORG_PLATFORM_PERSONAL_INVITE_ISSUE_PATH,
] as const;

/** The most ids one batch read takes (the client splits a longer list). */
export const ORG_PLATFORM_BATCH_MAX = 200;
/** The DI token platform-admin binds to its OrgPlatformConsole (the HTTP client; a spec's in-process binding). */
export const ORG_PLATFORM_CONSOLE = 'ORG_PLATFORM_CONSOLE';
export const ORG_PLATFORM_CONSOLE_TIMEOUT_MS = 5_000;

// ── the V1 shapes ─────────────────────────────────────────────────────────────────────────────────

/** The signed-in operator's own identity (GET /platform/me): the membership's user, tenant and active role keys. */
export interface OrgPlatformMeV1 {
  user_id: string;
  tenant_id: string;
  email: string;
  display_name: string | null;
  tenant_name: string;
  tenant_display_name: string | null;
  /** The keys of the membership's active roles (as stored; the console de-duplicates and sorts). */
  role_keys: string[];
}

/** One row of the operator's estate list (the identity PlatformTenantListRow, unchanged). */
export interface OrgPlatformTenantListRowV1 {
  id: string;
  name: string;
  kind: string;
  slug: string | null;
  status: string;
  status_reason_code: string | null;
  status_changed_at: string;
  is_active: boolean;
  created_at: string;
  activated_at: string | null;
  suspended_at: string | null;
}
export interface OrgPlatformTenantListV1 {
  tenants: OrgPlatformTenantListRowV1[];
}

/** The operator dashboard summary (the identity PlatformDashboardData, unchanged). */
export interface OrgPlatformDashboardV1 {
  status_counts: Array<{ status: string; count: number }>;
  onboarding: Array<{ tenant_id: string; name: string; created_at: string; invited: boolean }>;
  recent_activity: Array<{ event_type: string; tenant_id: string | null; tenant_name: string | null; actor_type: string; reason_code: string | null; created_at: string }>;
}

/** The tenant detail (the identity TenantDto) plus its subdomain slug. */
export interface OrgPlatformTenantDetailV1 {
  tenant: {
    id: string;
    name: string;
    is_active: boolean;
    created_at: string;
    updated_at: string;
    identity_provider: string | null;
    status: string;
    kind: string;
    slug: string | null;
  };
}

/** The tenant's lifecycle audit timeline (tenant.* events, newest first). */
export interface OrgPlatformTenantAuditV1 {
  tenant_id: string;
  events: Array<{ event_type: string; created_at: string; actor_type: string; actor_id: string | null; event_payload: Record<string, unknown> }>;
}

/** The owner-invite re-send context: the tenant's status, its owner and whether an owner invite was ever sent. */
export interface OrgPlatformOwnerInviteV1 {
  tenant_id: string;
  status: string;
  owner: { user_id: string; email: string } | null;
  owner_invite_sent: boolean;
}

export interface OrgPlatformTenantFactsV1 {
  tenant_id: string;
  name: string;
  display_name: string | null;
  slug: string | null;
  kind: string;
  status: string;
}
/** The tenants among the ids asked for (an unknown id is omitted). */
export interface OrgPlatformTenantsBatchV1 {
  tenants: OrgPlatformTenantFactsV1[];
}

export interface OrgPlatformUserFactsV1 {
  user_id: string;
  email: string;
  display_name: string | null;
}
/** The users among the ids asked for, in any tenant (an unknown id is omitted). */
export interface OrgPlatformUsersBatchV1 {
  users: OrgPlatformUserFactsV1[];
}

/**
 * The live operator roster of a tenant (the platform tenant): each user holding an ACTIVE, tenant-wide membership
 * with an active role while the user is active — the rows the platform token's server-side resolution reads —
 * with the role keys and the scope keys of those roles (every scope; the CCP keeps the `platform:` ones).
 */
export interface OrgPlatformOperatorsV1 {
  tenant_id: string;
  operators: Array<{ user_id: string; role_keys: string[]; scope_keys: string[] }>;
}

/**
 * The provisioning pre-check, run BEFORE the console's Cognito side effect (a refused provisioning must not email a
 * temporary password). org-service runs the console's former in-process sequence unchanged and answers the FIRST
 * refusal as the same error (re-raised to the operator): name taken (409 TENANT_ALREADY_EXISTS), the owner's domain
 * (BUSINESS only, the P1 gate), the slug's format and availability (SUBDOMAIN-1), the owner email already registered
 * (409 EMAIL_UNAVAILABLE, details {} — never which account), another organization's domain (BUSINESS only,
 * 409 TENANT_DOMAIN_UNAVAILABLE). No refusal ⇒ { passed: true }. Nothing is written.
 */
export interface OrgPlatformProvisionPrecheckV1 {
  passed: true;
}

/** The invite pre-check: who holds the email relative to the target tenant (refusals come back as errors). */
export interface OrgPlatformInvitePrecheckV1 {
  tenant_id: string;
  ownership: 'unregistered' | 'same_tenant' | 'other_tenant';
  /** Set for same_tenant (the member's user and membership); null otherwise. */
  user_id: string | null;
  membership_id: string | null;
  /** same_tenant only: whether the membership already holds exactly the requested role set. */
  same_role_set: boolean | null;
}

/** A Personal signup's evidence for the operator review queue (the risk states themselves are Sign's). */
export interface OrgPlatformPersonalReviewEvidenceItemV1 {
  tenant_id: string;
  tenant_name: string | null;
  tenant_status: string | null;
  owner_email: string | null;
  geo: { country: string | null; looked_up_at: string; db_version: string | null } | null;
  risk_points: number | null;
  decision: string | null;
  signals: Array<{ key: string; points: number; detail?: string }>;
}
export interface OrgPlatformPersonalReviewEvidenceV1 {
  items: OrgPlatformPersonalReviewEvidenceItemV1[];
}

export interface OrgPlatformPersonalInviteIssueRequestV1 {
  /** The normalized personal email the code is bound to. */
  email: string;
  issued_by: string;
  request_id: string;
}
/** The pilot invite: the code is answered ONCE (only its hash is stored). */
export interface OrgPlatformPersonalInviteV1 {
  code: string;
  email: string;
  expires_at: string;
}

// ── the port platform-admin binds (ORG_PLATFORM_CONSOLE) ────────────────────────────────────────────

export interface OrgPlatformConsole {
  me(q: { tenant_id: string; user_id: string }, requestId?: string): Promise<OrgPlatformMeV1 | null>;
  tenants(q: { status?: string; q?: string }, requestId?: string): Promise<OrgPlatformTenantListV1>;
  dashboard(requestId?: string): Promise<OrgPlatformDashboardV1>;
  tenantDetail(q: { tenant_id: string }, requestId?: string): Promise<OrgPlatformTenantDetailV1 | null>;
  tenantAudit(q: { tenant_id: string }, requestId?: string): Promise<OrgPlatformTenantAuditV1 | null>;
  tenantDomain(q: { tenant_id: string }, requestId?: string): Promise<OrgDomainClaimOperatorViewV1 | null>;
  ownerInvite(q: { tenant_id: string }, requestId?: string): Promise<OrgPlatformOwnerInviteV1 | null>;
  /** Any number of ids (the HTTP client sends batches of ≤ ORG_PLATFORM_BATCH_MAX). */
  tenantsByIds(ids: readonly string[], requestId?: string): Promise<OrgPlatformTenantFactsV1[]>;
  usersByIds(ids: readonly string[], requestId?: string): Promise<OrgPlatformUserFactsV1[]>;
  operators(q: { tenant_id: string; user_ids: readonly string[] | null }, requestId?: string): Promise<OrgPlatformOperatorsV1>;
  provisionPrecheck(req: OrgPlatformProvisionPrecheckRequestV1): Promise<OrgPlatformProvisionPrecheckV1>;
  invitePrecheck(req: OrgPlatformInvitePrecheckRequestV1): Promise<OrgPlatformInvitePrecheckV1>;
  personalReviewEvidence(tenant_ids: readonly string[], requestId?: string): Promise<OrgPlatformPersonalReviewEvidenceItemV1[]>;
  issuePersonalInvite(req: OrgPlatformPersonalInviteIssueRequestV1): Promise<OrgPlatformPersonalInviteV1>;
}

/** The port org-service's handler implements (the caller is `platform`, verified by the route's caller list). */
export interface OrgPlatformConsoleHandler {
  me(q: { tenant_id: string; user_id: string }): Promise<OrgPlatformMeV1 | null>;
  tenants(q: { status?: string; q?: string }): Promise<OrgPlatformTenantListV1>;
  dashboard(): Promise<OrgPlatformDashboardV1>;
  tenantDetail(q: { tenant_id: string }): Promise<OrgPlatformTenantDetailV1 | null>;
  tenantAudit(q: { tenant_id: string }): Promise<OrgPlatformTenantAuditV1 | null>;
  tenantDomain(q: { tenant_id: string }): Promise<OrgDomainClaimOperatorViewV1 | null>;
  ownerInvite(q: { tenant_id: string }): Promise<OrgPlatformOwnerInviteV1 | null>;
  tenantsBatch(req: OrgPlatformTenantsBatchRequestV1): Promise<OrgPlatformTenantsBatchV1>;
  usersBatch(req: OrgPlatformUsersBatchRequestV1): Promise<OrgPlatformUsersBatchV1>;
  operators(req: OrgPlatformOperatorsRequestV1): Promise<OrgPlatformOperatorsV1>;
  provisionPrecheck(req: OrgPlatformProvisionPrecheckRequestV1): Promise<OrgPlatformProvisionPrecheckV1>;
  invitePrecheck(req: OrgPlatformInvitePrecheckRequestV1): Promise<OrgPlatformInvitePrecheckV1>;
  personalReviewEvidence(req: OrgPlatformPersonalReviewEvidenceRequestV1): Promise<OrgPlatformPersonalReviewEvidenceV1>;
  issuePersonalInvite(req: OrgPlatformPersonalInviteIssueRequestV1): Promise<OrgPlatformPersonalInviteV1>;
}

// ── request bodies + server-side checks (exact keys; the first bad field, or null) ───────────────────

export interface OrgPlatformTenantsBatchRequestV1 {
  tenant_ids: string[];
}
export interface OrgPlatformUsersBatchRequestV1 {
  user_ids: string[];
}
export interface OrgPlatformOperatorsRequestV1 {
  tenant_id: string;
  user_ids: string[] | null;
}
export interface OrgPlatformProvisionPrecheckRequestV1 {
  name: string;
  owner_email: string;
  slug: string | null;
  /** BUSINESS | PERSONAL (validated by the console first). */
  kind: string;
  request_id: string;
}
export interface OrgPlatformInvitePrecheckRequestV1 {
  tenant_id: string;
  email: string;
  role_keys: string[];
  request_id: string;
}
export interface OrgPlatformPersonalReviewEvidenceRequestV1 {
  tenant_ids: string[];
}

type Obj = Record<string, unknown>;
type Check = (v: unknown) => boolean;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNStr = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isUuid = (v: unknown): v is string => isStr(v) && ORG_UUID_RE.test(v);
const bounded = (max: number) => (v: unknown): v is string => isStr(v) && v.length > 0 && v.length <= max;
const isEmail = (v: unknown): v is string => bounded(320)(v) && v.includes('@');
const ROLE_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const uuidBatch: Check = (v) => Array.isArray(v) && v.length > 0 && v.length <= ORG_PLATFORM_BATCH_MAX && v.every(isUuid);

function shape(v: unknown, fields: Record<string, Check>): string | null {
  if (!isObj(v)) return 'body';
  for (const k of Object.keys(v)) if (!(k in fields)) return k;
  for (const [k, check] of Object.entries(fields)) if (!check(v[k])) return k;
  return null;
}

export const orgPlatformTenantsBatchRequestProblem = (v: unknown): string | null => shape(v, { tenant_ids: uuidBatch });
export const orgPlatformUsersBatchRequestProblem = (v: unknown): string | null => shape(v, { user_ids: uuidBatch });
export const orgPlatformOperatorsRequestProblem = (v: unknown): string | null =>
  shape(v, { tenant_id: isUuid, user_ids: (x) => x === null || (Array.isArray(x) && x.length <= ORG_PLATFORM_BATCH_MAX && x.every(isUuid)) });
export const orgPlatformProvisionPrecheckRequestProblem = (v: unknown): string | null =>
  shape(v, { name: bounded(200), owner_email: isEmail, slug: (x) => x === null || (isStr(x) && x.length <= 100), kind: bounded(32), request_id: bounded(128) });
export const orgPlatformInvitePrecheckRequestProblem = (v: unknown): string | null =>
  shape(v, {
    tenant_id: isUuid,
    email: isEmail,
    role_keys: (x) => Array.isArray(x) && x.length > 0 && x.length <= 32 && x.every((k) => isStr(k) && ROLE_KEY_RE.test(k)),
    request_id: bounded(128),
  });
export const orgPlatformPersonalReviewEvidenceRequestProblem = (v: unknown): string | null => shape(v, { tenant_ids: uuidBatch });
export const orgPlatformPersonalInviteIssueRequestProblem = (v: unknown): string | null =>
  shape(v, { email: isEmail, issued_by: isUuid, request_id: bounded(128) });

/** A GET's query: the allowed keys only, each a non-empty string within bounds (the first bad key, or null). */
export function orgPlatformQueryProblem(query: Record<string, unknown>, allowed: Record<string, { required: boolean; check: Check }>): string | null {
  for (const k of Object.keys(query)) if (!(k in allowed)) return k;
  for (const [k, rule] of Object.entries(allowed)) {
    const v = query[k];
    if (v === undefined) {
      if (rule.required) return k;
      continue;
    }
    if (!rule.check(v)) return k;
  }
  return null;
}
export const ORG_PLATFORM_QUERY_UUID: Check = isUuid;
export const ORG_PLATFORM_QUERY_TEXT: Check = (v) => isStr(v) && v.length <= 200;

// ── answer shape checks (the client validates every answer) ─────────────────────────────────────────

export function isOrgPlatformMeV1(v: unknown): v is OrgPlatformMeV1 {
  return (
    isObj(v) &&
    isStr(v['user_id']) &&
    isStr(v['tenant_id']) &&
    isStr(v['email']) &&
    isNStr(v['display_name']) &&
    isStr(v['tenant_name']) &&
    isNStr(v['tenant_display_name']) &&
    isStrArr(v['role_keys'])
  );
}

function isTenantListRow(v: unknown): boolean {
  return (
    isObj(v) &&
    isStr(v['id']) &&
    isStr(v['name']) &&
    isStr(v['kind']) &&
    isNStr(v['slug']) &&
    isStr(v['status']) &&
    isNStr(v['status_reason_code']) &&
    isStr(v['status_changed_at']) &&
    isBool(v['is_active']) &&
    isStr(v['created_at']) &&
    isNStr(v['activated_at']) &&
    isNStr(v['suspended_at'])
  );
}
export const isOrgPlatformTenantListV1 = (v: unknown): v is OrgPlatformTenantListV1 => isObj(v) && Array.isArray(v['tenants']) && v['tenants'].every(isTenantListRow);

export function isOrgPlatformDashboardV1(v: unknown): v is OrgPlatformDashboardV1 {
  return (
    isObj(v) &&
    Array.isArray(v['status_counts']) &&
    v['status_counts'].every((s) => isObj(s) && isStr(s['status']) && isNum(s['count'])) &&
    Array.isArray(v['onboarding']) &&
    v['onboarding'].every((o) => isObj(o) && isStr(o['tenant_id']) && isStr(o['name']) && isStr(o['created_at']) && isBool(o['invited'])) &&
    Array.isArray(v['recent_activity']) &&
    v['recent_activity'].every(
      (a) => isObj(a) && isStr(a['event_type']) && isNStr(a['tenant_id']) && isNStr(a['tenant_name']) && isStr(a['actor_type']) && isNStr(a['reason_code']) && isStr(a['created_at']),
    )
  );
}

export function isOrgPlatformTenantDetailV1(v: unknown): v is OrgPlatformTenantDetailV1 {
  if (!isObj(v) || !isObj(v['tenant'])) return false;
  const t = v['tenant'];
  return (
    isStr(t['id']) &&
    isStr(t['name']) &&
    isBool(t['is_active']) &&
    isStr(t['created_at']) &&
    isStr(t['updated_at']) &&
    isNStr(t['identity_provider']) &&
    isStr(t['status']) &&
    isStr(t['kind']) &&
    isNStr(t['slug'])
  );
}

export function isOrgPlatformTenantAuditV1(v: unknown): v is OrgPlatformTenantAuditV1 {
  return (
    isObj(v) &&
    isStr(v['tenant_id']) &&
    Array.isArray(v['events']) &&
    v['events'].every((e) => isObj(e) && isStr(e['event_type']) && isStr(e['created_at']) && isStr(e['actor_type']) && isNStr(e['actor_id']) && isObj(e['event_payload']))
  );
}

export function isOrgPlatformOwnerInviteV1(v: unknown): v is OrgPlatformOwnerInviteV1 {
  if (!isObj(v) || !isStr(v['tenant_id']) || !isStr(v['status']) || !isBool(v['owner_invite_sent'])) return false;
  const o = v['owner'];
  return o === null || (isObj(o) && isStr(o['user_id']) && isStr(o['email']));
}

const isTenantFacts = (t: unknown): t is OrgPlatformTenantFactsV1 =>
  isObj(t) && isStr(t['tenant_id']) && isStr(t['name']) && isNStr(t['display_name']) && isNStr(t['slug']) && isStr(t['kind']) && isStr(t['status']);
export const isOrgPlatformTenantsBatchV1 = (v: unknown): v is OrgPlatformTenantsBatchV1 => isObj(v) && Array.isArray(v['tenants']) && v['tenants'].every(isTenantFacts);

const isUserFacts = (u: unknown): u is OrgPlatformUserFactsV1 => isObj(u) && isStr(u['user_id']) && isStr(u['email']) && isNStr(u['display_name']);
export const isOrgPlatformUsersBatchV1 = (v: unknown): v is OrgPlatformUsersBatchV1 => isObj(v) && Array.isArray(v['users']) && v['users'].every(isUserFacts);

export const isOrgPlatformOperatorsV1 = (v: unknown): v is OrgPlatformOperatorsV1 =>
  isObj(v) &&
  isStr(v['tenant_id']) &&
  Array.isArray(v['operators']) &&
  v['operators'].every((o) => isObj(o) && isStr(o['user_id']) && isStrArr(o['role_keys']) && isStrArr(o['scope_keys']));

export const isOrgPlatformProvisionPrecheckV1 = (v: unknown): v is OrgPlatformProvisionPrecheckV1 => isObj(v) && v['passed'] === true;

export function isOrgPlatformInvitePrecheckV1(v: unknown): v is OrgPlatformInvitePrecheckV1 {
  return (
    isObj(v) &&
    isStr(v['tenant_id']) &&
    (v['ownership'] === 'unregistered' || v['ownership'] === 'same_tenant' || v['ownership'] === 'other_tenant') &&
    isNStr(v['user_id']) &&
    isNStr(v['membership_id']) &&
    (v['same_role_set'] === null || isBool(v['same_role_set']))
  );
}

function isEvidenceItem(v: unknown): v is OrgPlatformPersonalReviewEvidenceItemV1 {
  if (!isObj(v)) return false;
  const g = v['geo'];
  const geoOk = g === null || (isObj(g) && isNStr(g['country']) && isStr(g['looked_up_at']) && isNStr(g['db_version']));
  return (
    geoOk &&
    isStr(v['tenant_id']) &&
    isNStr(v['tenant_name']) &&
    isNStr(v['tenant_status']) &&
    isNStr(v['owner_email']) &&
    (v['risk_points'] === null || isNum(v['risk_points'])) &&
    isNStr(v['decision']) &&
    Array.isArray(v['signals']) &&
    v['signals'].every((s) => isObj(s) && isStr(s['key']) && isNum(s['points']) && (s['detail'] === undefined || isStr(s['detail'])))
  );
}
export const isOrgPlatformPersonalReviewEvidenceV1 = (v: unknown): v is OrgPlatformPersonalReviewEvidenceV1 => isObj(v) && Array.isArray(v['items']) && v['items'].every(isEvidenceItem);

export const isOrgPlatformPersonalInviteV1 = (v: unknown): v is OrgPlatformPersonalInviteV1 => isObj(v) && isStr(v['code']) && isStr(v['email']) && isStr(v['expires_at']);

// ── the HTTP client ─────────────────────────────────────────────────────────────────────────────────

export interface OrgPlatformConsoleClientOptions {
  /**
   * Who signs (default `platform`). COMMERCE-OWNER-1 S4c: commerce-service signs as `commerce` for the two reads the
   * CCP console's services make there (users batch, operator roster); every other route of this family refuses it.
   */
  caller?: 'platform' | 'commerce';
  fetchFn?: OrgCommandFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** The error a failed call raises (never carries a key). Default: OrgCommandUnavailableError. */
  unavailable?: (reason: string, requestId: string) => Error;
  /** Re-raises org-service's refusal to the operator (same code, status, details). */
  refused?: (refusal: OrgCommandRefusal, requestId: string) => Error;
  onFailure?: (what: string, reason: string) => void;
}

const DEFAULT_URL = 'http://org-service:3005';

/** platform-admin's OrgPlatformConsole: every call is one signed request to org-service as `platform` (or `commerce`, see options). Never caches. */
export class OrgPlatformConsoleHttpClient implements OrgPlatformConsole {
  private readonly fetchFn: OrgCommandFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: OrgPlatformConsoleClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? ORG_PLATFORM_CONSOLE_TIMEOUT_MS;
  }

  async me(q: { tenant_id: string; user_id: string }, requestId = 'unknown'): Promise<OrgPlatformMeV1 | null> {
    const b = await this.get(ORG_PLATFORM_ME_PATH, { tenant_id: q.tenant_id, user_id: q.user_id }, requestId, 'operator identity read', true);
    if (b === null) return null;
    if (!isOrgPlatformMeV1(b) || b.user_id !== q.user_id || b.tenant_id !== q.tenant_id) throw this.fail('operator identity read', 'org_malformed', requestId);
    return b;
  }

  async tenants(q: { status?: string; q?: string }, requestId = 'unknown'): Promise<OrgPlatformTenantListV1> {
    const b = await this.get(ORG_PLATFORM_TENANTS_PATH, { status: q.status, q: q.q }, requestId, 'tenant list read', false);
    if (!isOrgPlatformTenantListV1(b)) throw this.fail('tenant list read', 'org_malformed', requestId);
    return b;
  }

  async dashboard(requestId = 'unknown'): Promise<OrgPlatformDashboardV1> {
    const b = await this.get(ORG_PLATFORM_DASHBOARD_PATH, {}, requestId, 'dashboard read', false);
    if (!isOrgPlatformDashboardV1(b)) throw this.fail('dashboard read', 'org_malformed', requestId);
    return b;
  }

  async tenantDetail(q: { tenant_id: string }, requestId = 'unknown'): Promise<OrgPlatformTenantDetailV1 | null> {
    const b = await this.get(ORG_PLATFORM_TENANT_DETAIL_PATH, { tenant_id: q.tenant_id }, requestId, 'tenant detail read', true);
    if (b === null) return null;
    if (!isOrgPlatformTenantDetailV1(b) || b.tenant.id !== q.tenant_id) throw this.fail('tenant detail read', 'org_malformed', requestId);
    return b;
  }

  async tenantAudit(q: { tenant_id: string }, requestId = 'unknown'): Promise<OrgPlatformTenantAuditV1 | null> {
    const b = await this.get(ORG_PLATFORM_TENANT_AUDIT_PATH, { tenant_id: q.tenant_id }, requestId, 'tenant audit read', true);
    if (b === null) return null;
    if (!isOrgPlatformTenantAuditV1(b) || b.tenant_id !== q.tenant_id) throw this.fail('tenant audit read', 'org_malformed', requestId);
    return b;
  }

  async tenantDomain(q: { tenant_id: string }, requestId = 'unknown'): Promise<OrgDomainClaimOperatorViewV1 | null> {
    const b = await this.get(ORG_PLATFORM_TENANT_DOMAIN_PATH, { tenant_id: q.tenant_id }, requestId, 'tenant domain read', true);
    if (b === null) return null;
    if (!isOrgDomainClaimOperatorViewV1(b) || b.tenant_id !== q.tenant_id) throw this.fail('tenant domain read', 'org_malformed', requestId);
    return b;
  }

  async ownerInvite(q: { tenant_id: string }, requestId = 'unknown'): Promise<OrgPlatformOwnerInviteV1 | null> {
    const b = await this.get(ORG_PLATFORM_TENANT_OWNER_INVITE_PATH, { tenant_id: q.tenant_id }, requestId, 'owner invite read', true);
    if (b === null) return null;
    if (!isOrgPlatformOwnerInviteV1(b) || b.tenant_id !== q.tenant_id) throw this.fail('owner invite read', 'org_malformed', requestId);
    return b;
  }

  async tenantsByIds(ids: readonly string[], requestId = 'unknown'): Promise<OrgPlatformTenantFactsV1[]> {
    const out: OrgPlatformTenantFactsV1[] = [];
    for (const chunk of chunks(ids)) {
      const b = await this.post(ORG_PLATFORM_TENANTS_BATCH_PATH, { tenant_ids: chunk } satisfies OrgPlatformTenantsBatchRequestV1, requestId, 'tenant batch read');
      const asked = new Set(chunk);
      if (!isOrgPlatformTenantsBatchV1(b) || b.tenants.some((t) => !asked.has(t.tenant_id))) throw this.fail('tenant batch read', 'org_malformed', requestId);
      out.push(...b.tenants);
    }
    return out;
  }

  async usersByIds(ids: readonly string[], requestId = 'unknown'): Promise<OrgPlatformUserFactsV1[]> {
    const out: OrgPlatformUserFactsV1[] = [];
    for (const chunk of chunks(ids)) {
      const b = await this.post(ORG_PLATFORM_USERS_BATCH_PATH, { user_ids: chunk } satisfies OrgPlatformUsersBatchRequestV1, requestId, 'user batch read');
      const asked = new Set(chunk);
      if (!isOrgPlatformUsersBatchV1(b) || b.users.some((u) => !asked.has(u.user_id))) throw this.fail('user batch read', 'org_malformed', requestId);
      out.push(...b.users);
    }
    return out;
  }

  async operators(q: { tenant_id: string; user_ids: readonly string[] | null }, requestId = 'unknown'): Promise<OrgPlatformOperatorsV1> {
    if (q.user_ids !== null && q.user_ids.length === 0) return { tenant_id: q.tenant_id, operators: [] };
    const idChunks: Array<string[] | null> = q.user_ids === null ? [null] : chunks(q.user_ids);
    const operators: OrgPlatformOperatorsV1['operators'] = [];
    for (const user_ids of idChunks) {
      const b = await this.post(ORG_PLATFORM_OPERATORS_PATH, { tenant_id: q.tenant_id, user_ids } satisfies OrgPlatformOperatorsRequestV1, requestId, 'operator roster read');
      if (!isOrgPlatformOperatorsV1(b) || b.tenant_id !== q.tenant_id) throw this.fail('operator roster read', 'org_malformed', requestId);
      if (user_ids !== null) {
        const asked = new Set(user_ids);
        if (b.operators.some((o) => !asked.has(o.user_id))) throw this.fail('operator roster read', 'org_malformed', requestId);
      }
      operators.push(...b.operators);
    }
    return { tenant_id: q.tenant_id, operators };
  }

  async provisionPrecheck(req: OrgPlatformProvisionPrecheckRequestV1): Promise<OrgPlatformProvisionPrecheckV1> {
    const b = await this.post(ORG_PLATFORM_PROVISION_PRECHECK_PATH, req, req.request_id, 'provisioning pre-check');
    if (!isOrgPlatformProvisionPrecheckV1(b)) throw this.fail('provisioning pre-check', 'org_malformed', req.request_id);
    return { passed: true };
  }

  async invitePrecheck(req: OrgPlatformInvitePrecheckRequestV1): Promise<OrgPlatformInvitePrecheckV1> {
    const b = await this.post(ORG_PLATFORM_INVITE_PRECHECK_PATH, req, req.request_id, 'invite pre-check');
    if (!isOrgPlatformInvitePrecheckV1(b) || b.tenant_id !== req.tenant_id) throw this.fail('invite pre-check', 'org_malformed', req.request_id);
    return b;
  }

  async personalReviewEvidence(tenant_ids: readonly string[], requestId = 'unknown'): Promise<OrgPlatformPersonalReviewEvidenceItemV1[]> {
    const out: OrgPlatformPersonalReviewEvidenceItemV1[] = [];
    for (const chunk of chunks(tenant_ids)) {
      const b = await this.post(ORG_PLATFORM_PERSONAL_REVIEW_EVIDENCE_PATH, { tenant_ids: chunk } satisfies OrgPlatformPersonalReviewEvidenceRequestV1, requestId, 'personal review evidence read');
      const asked = new Set(chunk);
      if (!isOrgPlatformPersonalReviewEvidenceV1(b) || b.items.some((i) => !asked.has(i.tenant_id))) throw this.fail('personal review evidence read', 'org_malformed', requestId);
      out.push(...b.items);
    }
    return out;
  }

  async issuePersonalInvite(req: OrgPlatformPersonalInviteIssueRequestV1): Promise<OrgPlatformPersonalInviteV1> {
    const b = await this.post(ORG_PLATFORM_PERSONAL_INVITE_ISSUE_PATH, req, req.request_id, 'personal invite issue');
    if (!isOrgPlatformPersonalInviteV1(b) || b.email !== req.email) throw this.fail('personal invite issue', 'org_malformed', req.request_id);
    return b;
  }

  // ── transport ──

  private baseUrl(): string {
    return this.env['ORG_SERVICE_URL'] ?? DEFAULT_URL;
  }

  private caller(): 'platform' | 'commerce' {
    return this.options.caller ?? 'platform';
  }

  private secret(what: string, requestId: string): string {
    const s = orgS2sKey(this.caller(), this.env);
    if (s === undefined) throw this.fail(what, 'not_configured', requestId);
    return s;
  }

  private fail(what: string, reason: string, requestId: string): Error {
    this.options.onFailure?.(what, reason);
    return this.options.unavailable?.(reason, requestId) ?? new OrgCommandUnavailableError(reason, requestId);
  }

  private get(path: string, query: Record<string, string | undefined>, requestId: string, what: string, notFoundIsNull: boolean): Promise<unknown | null> {
    const req = buildOrgDirectoryGet({ baseUrl: this.baseUrl(), path, query, caller: this.caller(), secret: this.secret(what, requestId), nowSec: nowSec() });
    return this.send(req, requestId, what, notFoundIsNull);
  }

  private post(path: string, body: object, requestId: string, what: string): Promise<unknown> {
    const req = buildOrgCommandRequest({ baseUrl: this.baseUrl(), path, body, caller: this.caller(), secret: this.secret(what, requestId), nowSec: nowSec() });
    return this.send(req, requestId, what, false);
  }

  private async send(req: OrgSignedGet | OrgCommandSignedPost, requestId: string, what: string, notFoundIsNull: boolean): Promise<unknown | null> {
    let res: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      res = await this.fetchFn(req.url, { method: req.method, headers: req.headers, ...('body' in req ? { body: req.body } : {}), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      throw this.fail(what, e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'org_unreachable', requestId);
    }
    if (res.status === 404 && notFoundIsNull) return null;
    let answer: unknown;
    try {
      answer = await res.json();
    } catch {
      throw this.fail(what, res.ok ? 'org_malformed' : `status_${String(res.status)}`, requestId);
    }
    if (res.ok) return answer;
    const refusal = orgCommandPersonRefusal(res.status, answer);
    if (refusal === null) throw this.fail(what, `status_${String(res.status)}`, requestId);
    this.options.onFailure?.(what, `refused_${refusal.code}`);
    throw this.options.refused?.(refusal, requestId) ?? new OrgCommandRefusedError(refusal, requestId);
  }
}

function chunks(ids: readonly string[]): string[][] {
  const unique = [...new Set(ids)];
  const out: string[][] = [];
  for (let i = 0; i < unique.length; i += ORG_PLATFORM_BATCH_MAX) out.push(unique.slice(i, i + ORG_PLATFORM_BATCH_MAX));
  return out;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
