import { ORG_S2S_BODY_DIGEST_PARAM, orgS2sBodyDigest } from './microsoft-token-request.js';
import { orgS2sKey, signOrgServiceRequest, type OrgS2sProductCaller } from './org-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 — the organization command
// contracts. Services other than org-service change organization data (roles, Sign custom roles) by
// asking org-service, which owns the identity schema, instead of writing the identity tables
// themselves. Private network only (nginx exposes no /internal/), signed aramo-org-s2s-v2 with the
// caller's own key; each route lists its callers (ORG_S2S_ROUTE_CALLERS). Every command body is bound
// by the signed body_sha256 (the audit-event / authorization precedent) and carries the tenant the
// caller is serving; org-service acts on rows of THAT tenant only.
//
// Each command validates, writes, bumps the principal's AuthorizationVersion where authorization changes
// (HF-AUTH-1: an issued compact token is stale on its next request), writes its IdentityAuditEvent, and
// answers a versioned result:
//
//   POST /internal/org/roles/replace?body_sha256=                 → OrgRolesReplaceResultV1
//        callers sign (the subscribing-owner activation) and platform (the operator invite's same-tenant
//        role reconcile, D-7(b) S3b). A caller may only make the role changes its policy allows
//        (ORG_ROLES_REPLACE_CALLER_POLICY_V1): `sign` may ADD tenant_owner, with the 'system' owner
//        authority, to an active member who already holds tenant_owner or tenant_admin — nothing else.
//        Audit identity.tenant_user.role_assigned / role_removed (one per non-empty delta).
//        COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + ruling RQ-1 (S4d) — the GOVERNED PLATFORM MODE: a body with
//        `change_request_id` is the identity side of a governed CCP ROLE_GRANT / ROLE_REVOKE that commerce-service
//        has approved (and, unless `dry_run`, already committed). Caller commerce only
//        (ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1), the platform sentinel tenant only. Only the DIFFERENCE
//        between `expected_role_keys` and `role_keys` is applied, against the member's LIVE platform roles, in ONE
//        identity transaction (the UserTenantMembershipRole insert / delete, the AuthorizationVersion bump, the
//        last-effective-platform_owner trigger as the DB authority). Idempotent on change_request_id: a replay of
//        an applied change finds nothing to do and answers `changed: false`. `dry_run: true` is the read-only
//        precheck: the same rules and the same trigger, then the transaction is rolled back. Refusals: 404
//        membership_not_found (no active platform membership), 400 role_not_in_catalog, 409 TENANT_LAST_OWNER
//        reason platform_last_owner, 403 role_change_not_allowed.
//   GET  /internal/org/sign-custom-roles?tenant_id=               → OrgSignCustomRolesV1
//   GET  /internal/org/sign-custom-roles/members?tenant_id=       → OrgSignCustomRoleMembersV1
//   POST /internal/org/sign-custom-roles/create?body_sha256=      → OrgSignCustomRoleResultV1
//   POST /internal/org/sign-custom-roles/update?body_sha256=      → OrgSignCustomRoleResultV1
//   POST /internal/org/sign-custom-roles/delete?body_sha256=      → OrgSignCustomRoleDeletedV1
//   POST /internal/org/sign-custom-roles/assign?body_sha256=      → OrgSignCustomRoleAssignedV1
//   POST /internal/org/sign-custom-roles/unassign?body_sha256=    → OrgSignCustomRoleUnassignedV1
//        caller sign (the Sign workspace's custom-role screens: the routes stay in sign-service, the
//        data and its writes are org-service's). The actor's Sign scopes are NOT taken from the body:
//        org-service resolves the actor's effective `sign` scopes itself (R-1 resolver, current
//        version), so a caller can never claim authority the actor does not hold. Audit
//        identity.sign_custom_role.* and the holders' AuthorizationVersion bump, in the write's own
//        transaction (unchanged SignCustomRoleService).
//
//   POST /internal/org/tenants/billing-region/lock?body_sha256=   → OrgBillingRegionLockResultV1
//        caller sign (the Sign checkout's organization billing profile, Sign Signup A1 §2.5 / India Billing
//        §4.9): hold the tenant's organization profile to a billing region. Idempotent — an existing hold
//        is kept, never moved (ruling Q10); `changed` is true only when this call created the hold. A caller
//        may only lock to the regions its policy lists (ORG_BILLING_REGION_LOCK_CALLER_POLICY_V1). Audit
//        identity.tenant.billing_region_locked when the hold is created (no authorization change, no
//        AuthorizationVersion bump).
//
// The two custom-role READS join the family (typed divergence D7B-S3A-DV-2): the screens read the
// roles and the members alongside the writes, and neither read is in the R-3 table.
//
// Outcomes the caller must show to the person (a validation refusal, 403 scope_exceeds_actor, 404,
// 409) come back as the org-service error envelope and the client re-raises them with the same code,
// status and details (the `refused` option). Anything else — an unconfigured key, an unreachable
// org-service, a 5xx, a refused signature (401 / 403 caller_not_allowed), a malformed answer — fails
// closed with the caller's `unavailable` error (503 ORG_SERVICE_UNAVAILABLE in the services).

export const ORG_ROLES_REPLACE_PATH = '/internal/org/roles/replace';
export const ORG_SIGN_CUSTOM_ROLES_PATH = '/internal/org/sign-custom-roles';
export const ORG_SIGN_CUSTOM_ROLE_MEMBERS_PATH = '/internal/org/sign-custom-roles/members';
export const ORG_SIGN_CUSTOM_ROLE_CREATE_PATH = '/internal/org/sign-custom-roles/create';
export const ORG_SIGN_CUSTOM_ROLE_UPDATE_PATH = '/internal/org/sign-custom-roles/update';
export const ORG_SIGN_CUSTOM_ROLE_DELETE_PATH = '/internal/org/sign-custom-roles/delete';
export const ORG_SIGN_CUSTOM_ROLE_ASSIGN_PATH = '/internal/org/sign-custom-roles/assign';
export const ORG_SIGN_CUSTOM_ROLE_UNASSIGN_PATH = '/internal/org/sign-custom-roles/unassign';
export const ORG_TENANT_BILLING_REGION_LOCK_PATH = '/internal/org/tenants/billing-region/lock';

/** The DI token every service binds to its OrgIdentityCommands (the HTTP client; a spec's in-process binding). */
export const ORG_IDENTITY_COMMANDS = 'ORG_IDENTITY_COMMANDS';
export const ORG_COMMANDS_TIMEOUT_MS = 5_000;
const REQUEST_ID_MAX = 128;

// ── roles/replace ─────────────────────────────────────────────────────────────────────────────────

export type OrgOwnerRoleAuthority = 'system' | 'platform';

/** In a policy's may_add / may_remove: any role key (the in-service assignability gate still applies). */
export const ORG_ROLES_REPLACE_ANY_KEY = '*';

export interface OrgRolesReplaceCallerPolicyV1 {
  /** Role keys the caller may add (anything else added is refused). */
  may_add: readonly string[];
  /** Role keys the caller may remove (anything else removed is refused). */
  may_remove: readonly string[];
  /** The member must already hold one of these (empty = no precondition). */
  requires_any_held: readonly string[];
  /** The owner authority the change runs with (ROLES-1 §4.2). */
  owner_role_authority: OrgOwnerRoleAuthority;
  /** Sign per-seat pricing: a change that newly gives Sign send access takes a free seat (absent = no seat check). */
  seat_guard?: true;
  /** The membership / user may be inactive (absent = an active membership of an active user is required). */
  allows_inactive_member?: true;
}

/**
 * Who may change which roles through roles/replace (version 1). A caller with no entry is refused.
 * D-7(b) S3a: Sign's subscribing-owner activation (commerce-service since COMMERCE-OWNER-1 S4a). D-7(b) S3b: platform-admin's same-tenant operator invite
 * (tenant pool only — a platform-pool member is refused before; platform-tier keys stay refused by the
 * in-service assignability gate): any tenant role, the platform owner authority, the seat check, the
 * membership as on record (the operator console reconciled inactive members too). The governed CCP platform role
 * change is NOT under this policy: it is the governed platform mode (ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1,
 * COMMERCE-OWNER-1 S4d — the retired commercial/role-change/apply command of PO ruling H2 before it).
 */
export const ORG_ROLES_REPLACE_CALLER_POLICY_V1: Readonly<Partial<Record<OrgS2sProductCaller, OrgRolesReplaceCallerPolicyV1>>> = {
  // COMMERCE-OWNER-1 S4a — the subscribing-owner activation moved with the Sign billing flows (R-6): same policy.
  commerce: { may_add: ['tenant_owner'], may_remove: [], requires_any_held: ['tenant_owner', 'tenant_admin'], owner_role_authority: 'system' },
  platform: { may_add: [ORG_ROLES_REPLACE_ANY_KEY], may_remove: [ORG_ROLES_REPLACE_ANY_KEY], requires_any_held: [], owner_role_authority: 'platform', seat_guard: true, allows_inactive_member: true },
};

/**
 * COMMERCE-OWNER-1 S4d (D-3, RQ-1) — the governed platform mode of roles/replace (a body with change_request_id): the
 * platform role keys a caller may add / remove. commerce: the CCP-governed operator roles (equal to libs/subscription
 * COMMERCIAL_ROLE_CHANGE_ROLE_KEYS — pinned by commerce-service's spec). A caller with no entry is refused.
 */
export const ORG_ROLES_REPLACE_PLATFORM_ROLE_POLICY_V1: Readonly<Partial<Record<OrgS2sProductCaller, { may_add: readonly string[]; may_remove: readonly string[] }>>> = {
  commerce: {
    may_add: ['platform_owner', 'finance_admin', 'commercial_ops', 'catalog_manager', 'support_admin', 'read_only_auditor'],
    may_remove: ['platform_owner', 'finance_admin', 'commercial_ops', 'catalog_manager', 'support_admin', 'read_only_auditor'],
  },
};

export interface OrgCommandActorV1 {
  actor_type: 'user' | 'system';
  actor_id: string | null;
}

export interface OrgRolesReplaceRequestV1 {
  tenant_id: string;
  user_id: string;
  /** The complete role set the membership must hold afterwards (governed platform mode: the set the change aims at). */
  role_keys: string[];
  actor: OrgCommandActorV1;
  request_id: string;
  /**
   * COMMERCE-OWNER-1 S4d — the governed platform mode (absent = the tenant mode above, unchanged): the CCP change
   * request this role change applies; the idempotency key.
   */
  change_request_id?: string;
  /** Governed platform mode (required there): the set the caller computed `role_keys` from; only the difference is applied. */
  expected_role_keys?: string[];
  /** Governed platform mode: the read-only precheck (the same rules and trigger, then rolled back). */
  dry_run?: boolean;
}

export interface OrgRolesReplaceResultV1 {
  tenant_id: string;
  user_id: string;
  membership_id: string;
  before_role_keys: string[];
  role_keys: string[];
  /** False when the membership already held exactly this set (nothing written, nothing bumped). */
  changed: boolean;
  /** Governed platform mode: true when this was the precheck (nothing was kept). */
  dry_run?: boolean;
}

// ── Sign custom roles ─────────────────────────────────────────────────────────────────────────────

export interface OrgSignCustomRoleV1 {
  id: string;
  name: string;
  description: string | null;
  scope_keys: string[];
  member_count: number;
  created_at: string;
  updated_at: string;
}

export interface OrgSignCustomRolesV1 {
  tenant_id: string;
  roles: OrgSignCustomRoleV1[];
}

export interface OrgSignCustomRoleMemberV1 {
  user_id: string;
  email: string | null;
  display_name: string | null;
  role_keys: string[];
  custom_role_ids: string[];
}

export interface OrgSignCustomRoleMembersV1 {
  tenant_id: string;
  members: OrgSignCustomRoleMemberV1[];
}

interface CustomRoleCommandBase {
  tenant_id: string;
  /** The person acting (their Sign scopes are resolved by org-service, never sent). */
  actor_user_id: string;
  request_id: string;
}

export interface OrgSignCustomRoleCreateRequestV1 extends CustomRoleCommandBase {
  name: unknown;
  description?: unknown;
  scope_keys: unknown;
}

export interface OrgSignCustomRoleUpdateRequestV1 extends CustomRoleCommandBase {
  custom_role_id: string;
  name?: unknown;
  description?: unknown;
  scope_keys?: unknown;
}

export interface OrgSignCustomRoleDeleteRequestV1 extends CustomRoleCommandBase {
  custom_role_id: string;
}

export interface OrgSignCustomRoleMemberRequestV1 extends CustomRoleCommandBase {
  custom_role_id: string;
  user_id: string;
}

export interface OrgSignCustomRoleResultV1 {
  tenant_id: string;
  role: OrgSignCustomRoleV1;
}
export interface OrgSignCustomRoleDeletedV1 {
  tenant_id: string;
  deleted: true;
}
export interface OrgSignCustomRoleAssignedV1 {
  tenant_id: string;
  assigned: boolean;
}
export interface OrgSignCustomRoleUnassignedV1 {
  tenant_id: string;
  unassigned: boolean;
}

// ── tenants/billing-region/lock ───────────────────────────────────────────────────────────────────

export interface OrgBillingRegionLockCallerPolicyV1 {
  /** The billing regions (ISO alpha-2, upper case) the caller may hold a tenant to. */
  regions: readonly string[];
}

/** Who may hold a tenant to which billing region (version 1). A caller with no entry is refused. */
export const ORG_BILLING_REGION_LOCK_CALLER_POLICY_V1: Readonly<Partial<Record<OrgS2sProductCaller, OrgBillingRegionLockCallerPolicyV1>>> = {
  // COMMERCE-OWNER-1 S4a — the Sign checkout's organization billing profile moved to commerce-service (R-6).
  commerce: { regions: ['US', 'IN'] },
};

export interface OrgBillingRegionLockRequestV1 {
  tenant_id: string;
  /** ISO alpha-2, upper case. */
  region: string;
  request_id: string;
}

export interface OrgBillingRegionLockResultV1 {
  tenant_id: string;
  /** The region the tenant is held to afterwards (an earlier hold is kept). */
  region: string;
  /** True only when this call created the hold. */
  changed: boolean;
}

// ── the port every caller binds (ORG_IDENTITY_COMMANDS) ───────────────────────────────────────────

export interface OrgIdentityCommands {
  replaceRoles(req: OrgRolesReplaceRequestV1): Promise<OrgRolesReplaceResultV1>;
  signCustomRoles(q: { tenant_id: string }, requestId?: string): Promise<OrgSignCustomRolesV1>;
  signCustomRoleMembers(q: { tenant_id: string }, requestId?: string): Promise<OrgSignCustomRoleMembersV1>;
  createSignCustomRole(req: OrgSignCustomRoleCreateRequestV1): Promise<OrgSignCustomRoleResultV1>;
  updateSignCustomRole(req: OrgSignCustomRoleUpdateRequestV1): Promise<OrgSignCustomRoleResultV1>;
  deleteSignCustomRole(req: OrgSignCustomRoleDeleteRequestV1): Promise<OrgSignCustomRoleDeletedV1>;
  assignSignCustomRole(req: OrgSignCustomRoleMemberRequestV1): Promise<OrgSignCustomRoleAssignedV1>;
  unassignSignCustomRole(req: OrgSignCustomRoleMemberRequestV1): Promise<OrgSignCustomRoleUnassignedV1>;
  lockBillingRegion(req: OrgBillingRegionLockRequestV1): Promise<OrgBillingRegionLockResultV1>;
}

/** The port an org-service command handler implements: the verified caller is part of every call. */
export interface OrgIdentityCommandHandler {
  replaceRoles(caller: OrgS2sProductCaller, req: OrgRolesReplaceRequestV1): Promise<OrgRolesReplaceResultV1>;
  signCustomRoles(q: { tenant_id: string }): Promise<OrgSignCustomRolesV1>;
  signCustomRoleMembers(q: { tenant_id: string }): Promise<OrgSignCustomRoleMembersV1>;
  createSignCustomRole(req: OrgSignCustomRoleCreateRequestV1): Promise<OrgSignCustomRoleResultV1>;
  updateSignCustomRole(req: OrgSignCustomRoleUpdateRequestV1): Promise<OrgSignCustomRoleResultV1>;
  deleteSignCustomRole(req: OrgSignCustomRoleDeleteRequestV1): Promise<OrgSignCustomRoleDeletedV1>;
  assignSignCustomRole(req: OrgSignCustomRoleMemberRequestV1): Promise<OrgSignCustomRoleAssignedV1>;
  unassignSignCustomRole(req: OrgSignCustomRoleMemberRequestV1): Promise<OrgSignCustomRoleUnassignedV1>;
  lockBillingRegion(caller: OrgS2sProductCaller, req: OrgBillingRegionLockRequestV1): Promise<OrgBillingRegionLockResultV1>;
}

// ── server-side body checks: the first bad field, or null ─────────────────────────────────────────

export const ORG_COMMAND_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLE_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNStr = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isUuid = (v: unknown): v is string => isStr(v) && ORG_COMMAND_UUID_RE.test(v);
const isRequestId = (v: unknown): v is string => isStr(v) && v.length > 0 && v.length <= REQUEST_ID_MAX;

function unknownKey(o: Obj, allowed: readonly string[]): string | null {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) return k;
  return null;
}

export function orgRolesReplaceRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const extra = unknownKey(v, ['tenant_id', 'user_id', 'role_keys', 'actor', 'request_id', 'change_request_id', 'expected_role_keys', 'dry_run']);
  if (extra !== null) return extra;
  // COMMERCE-OWNER-1 S4d — the governed platform mode travels as a whole: change_request_id + expected_role_keys
  // (+ an optional dry_run); neither of the two is accepted without the other.
  const governed = v['change_request_id'] !== undefined;
  if (governed && !isUuid(v['change_request_id'])) return 'change_request_id';
  if (governed !== (v['expected_role_keys'] !== undefined)) return governed ? 'expected_role_keys' : 'change_request_id';
  if (!governed && v['dry_run'] !== undefined) return 'dry_run';
  if (v['dry_run'] !== undefined && typeof v['dry_run'] !== 'boolean') return 'dry_run';
  const expected = v['expected_role_keys'];
  if (governed && (!Array.isArray(expected) || expected.length > 32 || !expected.every((k) => isStr(k) && ROLE_KEY_RE.test(k)) || new Set(expected).size !== expected.length)) return 'expected_role_keys';
  if (!isUuid(v['tenant_id'])) return 'tenant_id';
  if (!isUuid(v['user_id'])) return 'user_id';
  const keys = v['role_keys'];
  if (!Array.isArray(keys) || keys.length > 32 || !keys.every((k) => isStr(k) && ROLE_KEY_RE.test(k)) || new Set(keys).size !== keys.length) return 'role_keys';
  const a = v['actor'];
  if (!isObj(a) || unknownKey(a, ['actor_type', 'actor_id']) !== null) return 'actor';
  if (a['actor_type'] !== 'user' && a['actor_type'] !== 'system') return 'actor';
  if (a['actor_type'] === 'user' ? !isUuid(a['actor_id']) : a['actor_id'] !== null) return 'actor';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

function customRoleBaseProblem(v: Obj, allowed: readonly string[]): string | null {
  const extra = unknownKey(v, ['tenant_id', 'actor_user_id', 'request_id', ...allowed]);
  if (extra !== null) return extra;
  if (!isUuid(v['tenant_id'])) return 'tenant_id';
  if (!isUuid(v['actor_user_id'])) return 'actor_user_id';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

/**
 * The custom-role command bodies. name / description / scope_keys are validated by the unchanged
 * SignCustomRoleService rules behind the route (their refusals keep their reasons); here only their
 * transport bounds are checked.
 */
export function orgSignCustomRoleRequestProblem(op: 'create' | 'update' | 'delete' | 'assign' | 'unassign', v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const fields: Record<typeof op, readonly string[]> = {
    create: ['name', 'description', 'scope_keys'],
    update: ['custom_role_id', 'name', 'description', 'scope_keys'],
    delete: ['custom_role_id'],
    assign: ['custom_role_id', 'user_id'],
    unassign: ['custom_role_id', 'user_id'],
  };
  const base = customRoleBaseProblem(v, fields[op]);
  if (base !== null) return base;
  if (op !== 'create' && !isStr(v['custom_role_id'])) return 'custom_role_id';
  if ((op === 'assign' || op === 'unassign') && !isStr(v['user_id'])) return 'user_id';
  for (const k of ['name', 'description']) {
    const x = v[k];
    if (x !== undefined && x !== null && (!isStr(x) || x.length > 2000)) return k;
  }
  const s = v['scope_keys'];
  if (s !== undefined && (!Array.isArray(s) || s.length > 200)) return 'scope_keys';
  return null;
}

/** Exactly { tenant_id, region, request_id } (the region an ISO alpha-2 code, upper case). */
export function orgBillingRegionLockRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  const extra = unknownKey(v, ['tenant_id', 'region', 'request_id']);
  if (extra !== null) return extra;
  if (!isUuid(v['tenant_id'])) return 'tenant_id';
  if (!isStr(v['region']) || !/^[A-Z]{2}$/.test(v['region'])) return 'region';
  if (!isRequestId(v['request_id'])) return 'request_id';
  return null;
}

// ── answer shape checks (the client validates every answer) ───────────────────────────────────────

export function isOrgRolesReplaceResultV1(v: unknown): v is OrgRolesReplaceResultV1 {
  return (
    isObj(v) &&
    isStr(v['tenant_id']) &&
    isStr(v['user_id']) &&
    isStr(v['membership_id']) &&
    isStrArr(v['before_role_keys']) &&
    isStrArr(v['role_keys']) &&
    isBool(v['changed']) &&
    (v['dry_run'] === undefined || isBool(v['dry_run']))
  );
}

export function isOrgSignCustomRoleV1(v: unknown): v is OrgSignCustomRoleV1 {
  return (
    isObj(v) &&
    isStr(v['id']) &&
    isStr(v['name']) &&
    isNStr(v['description']) &&
    isStrArr(v['scope_keys']) &&
    typeof v['member_count'] === 'number' &&
    Number.isSafeInteger(v['member_count']) &&
    isStr(v['created_at']) &&
    isStr(v['updated_at'])
  );
}

export function isOrgSignCustomRolesV1(v: unknown): v is OrgSignCustomRolesV1 {
  return isObj(v) && isStr(v['tenant_id']) && Array.isArray(v['roles']) && v['roles'].every(isOrgSignCustomRoleV1);
}

export function isOrgSignCustomRoleMembersV1(v: unknown): v is OrgSignCustomRoleMembersV1 {
  return (
    isObj(v) &&
    isStr(v['tenant_id']) &&
    Array.isArray(v['members']) &&
    v['members'].every(
      (m) => isObj(m) && isStr(m['user_id']) && isNStr(m['email']) && isNStr(m['display_name']) && isStrArr(m['role_keys']) && isStrArr(m['custom_role_ids']),
    )
  );
}

export function isOrgSignCustomRoleResultV1(v: unknown): v is OrgSignCustomRoleResultV1 {
  return isObj(v) && isStr(v['tenant_id']) && isOrgSignCustomRoleV1(v['role']);
}

const isFlagResult = (key: string) => (v: unknown) => isObj(v) && isStr(v['tenant_id']) && isBool(v[key]);
export const isOrgSignCustomRoleDeletedV1 = (v: unknown): v is OrgSignCustomRoleDeletedV1 => isFlagResult('deleted')(v) && (v as Obj)['deleted'] === true;
export const isOrgSignCustomRoleAssignedV1 = (v: unknown): v is OrgSignCustomRoleAssignedV1 => isFlagResult('assigned')(v);
export const isOrgSignCustomRoleUnassignedV1 = (v: unknown): v is OrgSignCustomRoleUnassignedV1 => isFlagResult('unassigned')(v);

export function isOrgBillingRegionLockResultV1(v: unknown): v is OrgBillingRegionLockResultV1 {
  return isObj(v) && isStr(v['tenant_id']) && isStr(v['region']) && isBool(v['changed']);
}

// ── request builders (the client and the Pact consumers use these) ────────────────────────────────

export type OrgCommandSignedPost = { url: string; method: 'POST'; headers: Record<string, string>; body: string };
export type OrgCommandSignedGet = { url: string; method: 'GET'; headers: Record<string, string> };

/** A signed command POST, the body bound by body_sha256. `secret` = the caller's key. */
export function buildOrgCommandRequest(input: { baseUrl: string; path: string; body: object; caller: OrgS2sProductCaller; secret: string; nowSec: number }): OrgCommandSignedPost {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${input.path}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(input.body)}`;
  const signed = signOrgServiceRequest({ method: 'POST', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'POST', headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(input.body) };
}

/** A signed read of the command family (tenant in the signed query). */
export function buildOrgCommandGet(input: { baseUrl: string; path: string; tenant_id: string; caller: OrgS2sProductCaller; secret: string; nowSec: number }): OrgCommandSignedGet {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${input.path}?tenant_id=${encodeURIComponent(input.tenant_id)}`;
  const signed = signOrgServiceRequest({ method: 'GET', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

// ── the HTTP client ───────────────────────────────────────────────────────────────────────────────

export type OrgCommandFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The org-service error envelope a refused command answers with. */
export interface OrgCommandRefusal {
  status: number;
  code: string;
  message: string;
  details: Record<string, unknown>;
}

/** The default "org-service is not available" error (the services pass their own 503). */
export class OrgCommandUnavailableError extends Error {
  readonly code = 'ORG_SERVICE_UNAVAILABLE';
  readonly statusCode = 503;
  constructor(
    readonly reason: string,
    readonly requestId: string,
  ) {
    super(`The organization change could not be made (${reason}).`);
    this.name = 'OrgCommandUnavailableError';
  }
}

/** The default re-raised refusal (the services pass their own AramoError). */
export class OrgCommandRefusedError extends Error {
  constructor(
    readonly refusal: OrgCommandRefusal,
    readonly requestId: string,
  ) {
    super(refusal.message);
    this.name = 'OrgCommandRefusedError';
  }
}

export interface OrgIdentityCommandsClientOptions {
  caller: OrgS2sProductCaller;
  fetchFn?: OrgCommandFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  unavailable?: (reason: string, requestId: string) => Error;
  /** Re-raises org-service's refusal to the person (same code, status, details). */
  refused?: (refusal: OrgCommandRefusal, requestId: string) => Error;
  onFailure?: (what: string, reason: string) => void;
}

/** A refusal the person must see; a transport-level refusal (signature, caller list) is not one. */
export function orgCommandPersonRefusal(status: number, body: unknown): OrgCommandRefusal | null {
  if (status < 400 || status >= 500 || status === 401) return null;
  if (!isObj(body) || !isObj(body['error'])) return null;
  const e = body['error'];
  if (!isStr(e['code']) || !isStr(e['message'])) return null;
  const details = isObj(e['details']) ? e['details'] : {};
  if (status === 403 && details['reason'] === 'caller_not_allowed') return null;
  return { status, code: e['code'], message: e['message'], details };
}

const DEFAULT_URL = 'http://org-service:3005';
const URL_ENV = 'ORG_SERVICE_URL';

/** The callers' OrgIdentityCommands: every command is one signed call to org-service. Never retried. */
export class OrgIdentityCommandsHttpClient implements OrgIdentityCommands {
  private readonly fetchFn: OrgCommandFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: OrgIdentityCommandsClientOptions) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? ORG_COMMANDS_TIMEOUT_MS;
  }

  async replaceRoles(req: OrgRolesReplaceRequestV1): Promise<OrgRolesReplaceResultV1> {
    const body = await this.post(ORG_ROLES_REPLACE_PATH, req, req.request_id, 'role replace');
    if (!isOrgRolesReplaceResultV1(body) || body.tenant_id !== req.tenant_id || body.user_id !== req.user_id) throw this.fail('role replace', 'org_malformed', req.request_id);
    return body;
  }

  async signCustomRoles(q: { tenant_id: string }, requestId = 'unknown'): Promise<OrgSignCustomRolesV1> {
    const body = await this.get(ORG_SIGN_CUSTOM_ROLES_PATH, q.tenant_id, requestId, 'custom role read');
    if (!isOrgSignCustomRolesV1(body) || body.tenant_id !== q.tenant_id) throw this.fail('custom role read', 'org_malformed', requestId);
    return body;
  }

  async signCustomRoleMembers(q: { tenant_id: string }, requestId = 'unknown'): Promise<OrgSignCustomRoleMembersV1> {
    const body = await this.get(ORG_SIGN_CUSTOM_ROLE_MEMBERS_PATH, q.tenant_id, requestId, 'custom role member read');
    if (!isOrgSignCustomRoleMembersV1(body) || body.tenant_id !== q.tenant_id) throw this.fail('custom role member read', 'org_malformed', requestId);
    return body;
  }

  async createSignCustomRole(req: OrgSignCustomRoleCreateRequestV1): Promise<OrgSignCustomRoleResultV1> {
    return this.customRole(ORG_SIGN_CUSTOM_ROLE_CREATE_PATH, req, isOrgSignCustomRoleResultV1);
  }

  async updateSignCustomRole(req: OrgSignCustomRoleUpdateRequestV1): Promise<OrgSignCustomRoleResultV1> {
    return this.customRole(ORG_SIGN_CUSTOM_ROLE_UPDATE_PATH, req, isOrgSignCustomRoleResultV1);
  }

  async deleteSignCustomRole(req: OrgSignCustomRoleDeleteRequestV1): Promise<OrgSignCustomRoleDeletedV1> {
    return this.customRole(ORG_SIGN_CUSTOM_ROLE_DELETE_PATH, req, isOrgSignCustomRoleDeletedV1);
  }

  async assignSignCustomRole(req: OrgSignCustomRoleMemberRequestV1): Promise<OrgSignCustomRoleAssignedV1> {
    return this.customRole(ORG_SIGN_CUSTOM_ROLE_ASSIGN_PATH, req, isOrgSignCustomRoleAssignedV1);
  }

  async unassignSignCustomRole(req: OrgSignCustomRoleMemberRequestV1): Promise<OrgSignCustomRoleUnassignedV1> {
    return this.customRole(ORG_SIGN_CUSTOM_ROLE_UNASSIGN_PATH, req, isOrgSignCustomRoleUnassignedV1);
  }

  async lockBillingRegion(req: OrgBillingRegionLockRequestV1): Promise<OrgBillingRegionLockResultV1> {
    const body = await this.post(ORG_TENANT_BILLING_REGION_LOCK_PATH, req, req.request_id, 'billing region lock');
    if (!isOrgBillingRegionLockResultV1(body) || body.tenant_id !== req.tenant_id) throw this.fail('billing region lock', 'org_malformed', req.request_id);
    return body;
  }

  private async customRole<T extends { tenant_id: string }>(path: string, req: CustomRoleCommandBase, check: (v: unknown) => v is T): Promise<T> {
    const body = await this.post(path, req, req.request_id, 'custom role command');
    if (!check(body) || body.tenant_id !== req.tenant_id) throw this.fail('custom role command', 'org_malformed', req.request_id);
    return body;
  }

  // ── transport ──

  private baseUrl(): string {
    return this.env[URL_ENV] ?? DEFAULT_URL;
  }

  private secret(requestId: string, what: string): string {
    const s = orgS2sKey(this.options.caller, this.env);
    if (s === undefined) throw this.fail(what, 'not_configured', requestId);
    return s;
  }

  private fail(what: string, reason: string, requestId: string): Error {
    this.options.onFailure?.(what, reason);
    return this.options.unavailable?.(reason, requestId) ?? new OrgCommandUnavailableError(reason, requestId);
  }

  private post(path: string, body: object, requestId: string, what: string): Promise<unknown> {
    const req = buildOrgCommandRequest({ baseUrl: this.baseUrl(), path, body, caller: this.options.caller, secret: this.secret(requestId, what), nowSec: nowSec() });
    return this.send(req, requestId, what);
  }

  private get(path: string, tenant_id: string, requestId: string, what: string): Promise<unknown> {
    const req = buildOrgCommandGet({ baseUrl: this.baseUrl(), path, tenant_id, caller: this.options.caller, secret: this.secret(requestId, what), nowSec: nowSec() });
    return this.send(req, requestId, what);
  }

  private async send(req: OrgCommandSignedPost | OrgCommandSignedGet, requestId: string, what: string): Promise<unknown> {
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
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw this.fail(what, res.ok ? 'org_malformed' : `status_${String(res.status)}`, requestId);
    }
    if (res.ok) return body;
    const refusal = orgCommandPersonRefusal(res.status, body);
    if (refusal === null) throw this.fail(what, `status_${String(res.status)}`, requestId);
    this.options.onFailure?.(what, `refused_${refusal.code}`);
    throw this.options.refused?.(refusal, requestId) ?? new OrgCommandRefusedError(refusal, requestId);
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}
