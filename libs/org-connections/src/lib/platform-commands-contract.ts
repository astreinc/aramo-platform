import { buildOrgCommandRequest, ORG_COMMAND_UUID_RE, type OrgCommandFetch, type OrgCommandRefusal, OrgCommandRefusedError, OrgCommandUnavailableError } from './identity-commands-contract.js';
import { orgS2sKey } from './org-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) — the organization commands
// platform-admin (the operator console) and the CCP bootstrap command change organization data through. No
// operator exception: every identity write platform-admin made in-process is one of these org-service commands.
// Private network only (nginx exposes no /internal/), signed aramo-org-s2s-v2 with platform-admin's own key
// (ORG_S2S_KEY_PLATFORM), caller `platform` only (ORG_S2S_ROUTE_CALLERS), every body bound by the signed
// body_sha256. Each command validates, writes (with its IdentityAuditEvent, and the AuthorizationVersion bump
// where authorization changes) and answers a versioned result:
//
//   POST /internal/org/commercial/role-change/apply      → OrgCommercialRoleChangeApplyResultV1
//        PO ruling H2 (2026-12-15): the governed CCP ROLE_GRANT / ROLE_REVOKE apply is ONE org-service command
//        that performs the whole change in ONE transaction inside org-service (request lock + integrity, the
//        NC-5 apply-time re-check, APPROVED → APPLYING → APPLIED, the UserTenantMembershipRole insert / delete,
//        the AuthorizationVersion bump, the D9 attestation of a not-yet-attested grant subject, the
//        last-effective-platform_owner trigger as the DB authority, the audit event). A refusal rolls it all
//        back and is answered as `applied: false` with the typed reason (never an HTTP error).
//   POST /internal/org/commercial/platform-owner-bootstrap → OrgPlatformOwnerBootstrapResultV1
//        The one-time D7 platform-owner bootstrap (T2-F1-H3 A1-2), same single transaction, run by the CLI
//        (libs/subscription/scripts/ccp-bootstrap-platform-owner.ts) through this command. Refusals are
//        answered as outcome REFUSED with the typed refusal.
//   POST /internal/org/tenants/provision                  → OrgTenantProvisionResultV1
//        The operator's "provision tenant + owner": the tenant (+ its domain claim) and the owner User /
//        membership / tenant_owner + tenant_admin with the platform owner authority, the Cognito sub linked.
//        A failure after the tenant row exists lapses its domain claim before the refusal is answered.
//   POST /internal/org/tenants/deactivate                 → OrgTenantDeactivatedV1   (provisioning compensation only)
//   POST /internal/org/tenants/lifecycle                  → OrgTenantLifecycleResultV1 (suspend / reactivate / offboard / close)
//   POST /internal/org/tenants/subdomain                  → OrgTenantSubdomainV1      (set once, source platform)
//   POST /internal/org/tenants/owner-invite-recorded      → OrgOwnerInviteRecordedV1  (tenant.owner_invite.sent)
//   POST /internal/org/users/create                       → OrgUserCreatedV1          (invite into a tenant / the platform)
//   POST /internal/org/invitations/reject-cross-tenant    → always 409 EMAIL_UNAVAILABLE (the audited refusal)
//   POST /internal/org/domain-claims/release              → OrgDomainClaimOperatorViewV1
//   POST /internal/org/domain-claims/promote              → OrgDomainClaimOperatorViewV1
//   POST /internal/org/domain-claims/exception/grant      → OrgDomainClaimOperatorViewV1
//   POST /internal/org/domain-claims/exception/revoke     → OrgDomainClaimOperatorViewV1
// Same-tenant role replacement on an operator invite is the existing POST /internal/org/roles/replace with the
// `platform` entry of ORG_ROLES_REPLACE_CALLER_POLICY_V1.
//
// Outcomes the operator must see (validation, 403, 404, 409, 422) come back as the org-service error envelope
// and the client re-raises them with the same code, status and details (`refused`). Anything else fails closed
// with the caller's `unavailable` error (503 ORG_SERVICE_UNAVAILABLE in platform-admin).

export const ORG_COMMERCIAL_ROLE_CHANGE_APPLY_PATH = '/internal/org/commercial/role-change/apply';
export const ORG_COMMERCIAL_PLATFORM_OWNER_BOOTSTRAP_PATH = '/internal/org/commercial/platform-owner-bootstrap';
export const ORG_TENANT_PROVISION_PATH = '/internal/org/tenants/provision';
export const ORG_TENANT_DEACTIVATE_PATH = '/internal/org/tenants/deactivate';
export const ORG_TENANT_LIFECYCLE_PATH = '/internal/org/tenants/lifecycle';
export const ORG_TENANT_SUBDOMAIN_PATH = '/internal/org/tenants/subdomain';
export const ORG_TENANT_OWNER_INVITE_RECORDED_PATH = '/internal/org/tenants/owner-invite-recorded';
export const ORG_USER_CREATE_PATH = '/internal/org/users/create';
export const ORG_INVITATION_REJECT_CROSS_TENANT_PATH = '/internal/org/invitations/reject-cross-tenant';
export const ORG_DOMAIN_CLAIM_RELEASE_PATH = '/internal/org/domain-claims/release';
export const ORG_DOMAIN_CLAIM_PROMOTE_PATH = '/internal/org/domain-claims/promote';
export const ORG_DOMAIN_EXCEPTION_GRANT_PATH = '/internal/org/domain-claims/exception/grant';
export const ORG_DOMAIN_EXCEPTION_REVOKE_PATH = '/internal/org/domain-claims/exception/revoke';

/** The DI token platform-admin (and the CCP bootstrap CLI) bind to their OrgPlatformCommands (the HTTP client). */
export const ORG_PLATFORM_COMMANDS = 'ORG_PLATFORM_COMMANDS';
/** The commercial apply holds row locks for up to its 15 s transaction budget; the client waits a little longer. */
export const ORG_PLATFORM_COMMANDS_TIMEOUT_MS = 20_000;

/** The reasons platform-admin may deactivate a tenant for (the provisioning saga's compensation, nothing else). */
export const ORG_TENANT_DEACTIVATE_REASONS_V1 = ['entitlement_grant_failed', 'policy_package_publish_failed'] as const;
/** The statuses an operator moves a tenant to (the console's suspend / reactivate / start-offboarding / close). */
export const ORG_TENANT_LIFECYCLE_TARGETS_V1 = ['SUSPENDED', 'ACTIVE', 'OFFBOARDING', 'CLOSED'] as const;

// ── shapes (V1) ─────────────────────────────────────────────────────────────────────────────────────

export interface OrgCommercialRoleChangeApplyRequestV1 {
  change_request_id: string;
  /** The operator whose approval completed the chain (recorded on the audit events). */
  actor: { user_id: string; actor_kind: string };
  correlation_id: string;
  request_id: string;
}

export interface OrgCommercialRoleChangeApplyResultV1 {
  change_request_id: string;
  applied: boolean;
  /** The request's state after the command (APPLIED, or unchanged / APPLY_EXPIRED on a refusal). */
  state: string;
  /** null when applied; else the typed refusal reason (the request stays as it was). */
  reason: string | null;
  detail: Record<string, unknown>;
}

export interface OrgPlatformOwnerBootstrapRequestV1 {
  po_authorization_ref: string;
  human_ref_hash: string;
  executed_by: string;
  correlation_id: string;
  request_id: string;
}

export type OrgPlatformOwnerBootstrapResultV1 =
  | { outcome: 'GRANTED'; user_id: string; membership_role_id: string; attestation_id: string; audit_event_id: string }
  | { outcome: 'NOOP_ALREADY_GRANTED'; user_id: string }
  | { outcome: 'REFUSED'; refusal: string; detail: Record<string, unknown> };

export interface OrgTenantProvisionRequestV1 {
  name: string;
  owner_email: string;
  owner_display_name: string | null;
  /** The owner's Cognito user (tenant pool) the operator console created first. */
  provider_subject: string;
  kind: string;
  slug: string | null;
  invitation_sent: boolean;
  /** The capabilities the saga is about to grant (the D-ORG product gate of the owner roles). */
  capabilities: string[];
  actor_user_id: string;
  request_id: string;
}

export interface OrgTenantProvisionResultV1 {
  tenant_id: string;
  kind: string;
  owner_user_id: string;
  membership_id: string;
}

export interface OrgTenantDeactivateRequestV1 {
  tenant_id: string;
  reason: (typeof ORG_TENANT_DEACTIVATE_REASONS_V1)[number];
  actor_user_id: string;
  request_id: string;
}
export interface OrgTenantDeactivatedV1 {
  tenant_id: string;
  deactivated: true;
}

export interface OrgTenantLifecycleRequestV1 {
  tenant_id: string;
  to: (typeof ORG_TENANT_LIFECYCLE_TARGETS_V1)[number];
  actor_user_id: string;
  reason_code: string | null;
  reason_text: string | null;
  retention_policy_code: string | null;
  close_at: string | null;
  request_id: string;
}
export interface OrgTenantLifecycleResultV1 {
  tenant_id: string;
  from: string;
  to: string;
  changed: boolean;
}

export interface OrgTenantSubdomainRequestV1 {
  tenant_id: string;
  subdomain: string;
  actor_user_id: string;
  request_id: string;
}
export interface OrgTenantSubdomainV1 {
  subdomain: string | null;
  host: string | null;
  suggestion: string | null;
  can_set: boolean;
}

export interface OrgOwnerInviteRecordedRequestV1 {
  tenant_id: string;
  owner_user_id: string;
  actor_user_id: string;
  reason: 'first_send' | 'resend';
  request_id: string;
}
export interface OrgOwnerInviteRecordedV1 {
  tenant_id: string;
  recorded: true;
}

export interface OrgUserCreateRequestV1 {
  tenant_id: string;
  email: string;
  display_name: string | null;
  /** The invitee's Cognito user (tenant or platform pool). */
  provider_subject: string;
  role_keys: string[];
  pool: 'tenant' | 'platform';
  actor_user_id: string;
  request_id: string;
}
export interface OrgUserCreatedV1 {
  tenant_id: string;
  user_id: string;
  membership_id: string;
}

export interface OrgInvitationRejectCrossTenantRequestV1 {
  tenant_id: string;
  email: string;
  actor_user_id: string;
  request_id: string;
}

interface DomainCommandBase {
  tenant_id: string;
  actor_user_id: string;
  request_id: string;
}
export interface OrgDomainClaimReleaseRequestV1 extends DomainCommandBase {
  reason: string;
}
export interface OrgDomainClaimPromoteRequestV1 extends DomainCommandBase {
  evidence_ref: string;
}
export interface OrgDomainExceptionGrantRequestV1 extends DomainCommandBase {
  justification: string;
  evidence_ref: string;
}
export type OrgDomainExceptionRevokeRequestV1 = DomainCommandBase;

/** The domain-claim states (Domain-Enforcement P3). */
export const ORG_DOMAIN_CLAIM_STATES_V1 = ['PROVISIONAL', 'AUTHORITATIVE', 'LAPSED', 'RELEASED'] as const;

export interface OrgDomainClaimOperatorViewV1 {
  tenant_id: string;
  domain_claim: { domain: string; claim: (typeof ORG_DOMAIN_CLAIM_STATES_V1)[number]; expires_at: string | null; reason: string | null; exception: boolean } | null;
  exceptions: Array<{
    id: string;
    domain: string;
    justification: string;
    evidence_ref: string;
    granted_by_user_id: string;
    granted_at: string;
    revoked_by_user_id: string | null;
    revoked_at: string | null;
  }>;
}

// ── the port platform-admin binds (ORG_PLATFORM_COMMANDS) ────────────────────────────────────────────

export interface OrgPlatformCommands {
  applyCommercialRoleChange(req: OrgCommercialRoleChangeApplyRequestV1): Promise<OrgCommercialRoleChangeApplyResultV1>;
  bootstrapPlatformOwner(req: OrgPlatformOwnerBootstrapRequestV1): Promise<OrgPlatformOwnerBootstrapResultV1>;
  provisionTenant(req: OrgTenantProvisionRequestV1): Promise<OrgTenantProvisionResultV1>;
  deactivateTenant(req: OrgTenantDeactivateRequestV1): Promise<OrgTenantDeactivatedV1>;
  transitionTenantLifecycle(req: OrgTenantLifecycleRequestV1): Promise<OrgTenantLifecycleResultV1>;
  setTenantSubdomain(req: OrgTenantSubdomainRequestV1): Promise<OrgTenantSubdomainV1>;
  recordOwnerInviteSent(req: OrgOwnerInviteRecordedRequestV1): Promise<OrgOwnerInviteRecordedV1>;
  createUser(req: OrgUserCreateRequestV1): Promise<OrgUserCreatedV1>;
  rejectCrossTenantInvitation(req: OrgInvitationRejectCrossTenantRequestV1): Promise<never>;
  releaseDomainClaim(req: OrgDomainClaimReleaseRequestV1): Promise<OrgDomainClaimOperatorViewV1>;
  promoteDomainClaim(req: OrgDomainClaimPromoteRequestV1): Promise<OrgDomainClaimOperatorViewV1>;
  grantDomainException(req: OrgDomainExceptionGrantRequestV1): Promise<OrgDomainClaimOperatorViewV1>;
  revokeDomainException(req: OrgDomainExceptionRevokeRequestV1): Promise<OrgDomainClaimOperatorViewV1>;
}

/** The port org-service's handler implements (the caller is `platform`, verified by the route's caller list). */
export type OrgPlatformCommandHandler = OrgPlatformCommands;

// ── server-side body checks: the first bad field, or null ───────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNStr = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isUuid = (v: unknown): v is string => isStr(v) && ORG_COMMAND_UUID_RE.test(v);
const bounded = (max: number) => (v: unknown): v is string => isStr(v) && v.length > 0 && v.length <= max;
const nBounded = (max: number) => (v: unknown): v is string | null => v === null || bounded(max)(v);
const isRequestId = bounded(128);
const isEmail = (v: unknown): v is string => bounded(320)(v) && v.includes('@');
const ROLE_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

type Check = (v: unknown) => boolean;

/** Exact keys (all required), each checked; the first unknown or bad key is the problem. */
function shape(v: unknown, fields: Record<string, Check>): string | null {
  if (!isObj(v)) return 'body';
  for (const k of Object.keys(v)) if (!(k in fields)) return k;
  for (const [k, check] of Object.entries(fields)) if (!check(v[k])) return k;
  return null;
}

const roleKeys: Check = (v) => Array.isArray(v) && v.length > 0 && v.length <= 32 && v.every((k) => isStr(k) && ROLE_KEY_RE.test(k)) && new Set(v).size === v.length;
const base = { actor_user_id: isUuid, request_id: isRequestId };

export const orgCommercialRoleChangeApplyRequestProblem = (v: unknown): string | null =>
  shape(v, {
    change_request_id: isUuid,
    actor: (a) => shape(a, { user_id: isUuid, actor_kind: bounded(32) }) === null,
    correlation_id: bounded(200),
    request_id: isRequestId,
  });

export const orgPlatformOwnerBootstrapRequestProblem = (v: unknown): string | null =>
  shape(v, {
    po_authorization_ref: bounded(500),
    human_ref_hash: (x) => isStr(x) && HEX64.test(x),
    executed_by: bounded(300),
    correlation_id: bounded(200),
    request_id: isRequestId,
  });

export const orgTenantProvisionRequestProblem = (v: unknown): string | null =>
  shape(v, {
    name: bounded(200),
    owner_email: isEmail,
    owner_display_name: nBounded(200),
    provider_subject: bounded(200),
    kind: bounded(32),
    slug: nBounded(100),
    invitation_sent: isBool,
    capabilities: (x) => isStrArr(x) && x.length <= 16,
    ...base,
  });

export const orgTenantDeactivateRequestProblem = (v: unknown): string | null =>
  shape(v, { tenant_id: isUuid, reason: (x) => (ORG_TENANT_DEACTIVATE_REASONS_V1 as readonly unknown[]).includes(x), ...base });

export const orgTenantLifecycleRequestProblem = (v: unknown): string | null =>
  shape(v, {
    tenant_id: isUuid,
    to: (x) => (ORG_TENANT_LIFECYCLE_TARGETS_V1 as readonly unknown[]).includes(x),
    reason_code: nBounded(100),
    reason_text: nBounded(2000),
    retention_policy_code: nBounded(100),
    close_at: (x) => x === null || (isStr(x) && ISO_RE.test(x)),
    ...base,
  });

export const orgTenantSubdomainRequestProblem = (v: unknown): string | null => shape(v, { tenant_id: isUuid, subdomain: (x) => isStr(x) && x.length <= 100, ...base });

export const orgOwnerInviteRecordedRequestProblem = (v: unknown): string | null =>
  shape(v, { tenant_id: isUuid, owner_user_id: isUuid, reason: (x) => x === 'first_send' || x === 'resend', ...base });

export const orgUserCreateRequestProblem = (v: unknown): string | null =>
  shape(v, {
    tenant_id: isUuid,
    email: isEmail,
    display_name: nBounded(200),
    provider_subject: bounded(200),
    role_keys: roleKeys,
    pool: (x) => x === 'tenant' || x === 'platform',
    ...base,
  });

export const orgInvitationRejectCrossTenantRequestProblem = (v: unknown): string | null => shape(v, { tenant_id: isUuid, email: isEmail, ...base });

export function orgDomainCommandRequestProblem(op: 'release' | 'promote' | 'grant' | 'revoke', v: unknown): string | null {
  const extra: Record<typeof op, Record<string, Check>> = {
    release: { reason: bounded(2000) },
    promote: { evidence_ref: bounded(2000) },
    grant: { justification: bounded(2000), evidence_ref: bounded(2000) },
    revoke: {},
  };
  return shape(v, { tenant_id: isUuid, ...base, ...extra[op] });
}

// ── answer shape checks (the client validates every answer) ─────────────────────────────────────────

export function isOrgCommercialRoleChangeApplyResultV1(v: unknown): v is OrgCommercialRoleChangeApplyResultV1 {
  return isObj(v) && isStr(v['change_request_id']) && isBool(v['applied']) && isStr(v['state']) && isNStr(v['reason']) && isObj(v['detail']);
}

export function isOrgPlatformOwnerBootstrapResultV1(v: unknown): v is OrgPlatformOwnerBootstrapResultV1 {
  if (!isObj(v)) return false;
  if (v['outcome'] === 'GRANTED') return isStr(v['user_id']) && isStr(v['membership_role_id']) && isStr(v['attestation_id']) && isStr(v['audit_event_id']);
  if (v['outcome'] === 'NOOP_ALREADY_GRANTED') return isStr(v['user_id']);
  if (v['outcome'] === 'REFUSED') return isStr(v['refusal']) && isObj(v['detail']);
  return false;
}

export const isOrgTenantProvisionResultV1 = (v: unknown): v is OrgTenantProvisionResultV1 =>
  isObj(v) && isStr(v['tenant_id']) && isStr(v['kind']) && isStr(v['owner_user_id']) && isStr(v['membership_id']);
export const isOrgTenantDeactivatedV1 = (v: unknown): v is OrgTenantDeactivatedV1 => isObj(v) && isStr(v['tenant_id']) && v['deactivated'] === true;
export const isOrgTenantLifecycleResultV1 = (v: unknown): v is OrgTenantLifecycleResultV1 =>
  isObj(v) && isStr(v['tenant_id']) && isStr(v['from']) && isStr(v['to']) && isBool(v['changed']);
export const isOrgTenantSubdomainV1 = (v: unknown): v is OrgTenantSubdomainV1 =>
  isObj(v) && isNStr(v['subdomain']) && isNStr(v['host']) && isNStr(v['suggestion']) && isBool(v['can_set']);
export const isOrgOwnerInviteRecordedV1 = (v: unknown): v is OrgOwnerInviteRecordedV1 => isObj(v) && isStr(v['tenant_id']) && v['recorded'] === true;
export const isOrgUserCreatedV1 = (v: unknown): v is OrgUserCreatedV1 => isObj(v) && isStr(v['tenant_id']) && isStr(v['user_id']) && isStr(v['membership_id']);

export function isOrgDomainClaimOperatorViewV1(v: unknown): v is OrgDomainClaimOperatorViewV1 {
  if (!isObj(v) || !isStr(v['tenant_id']) || !Array.isArray(v['exceptions'])) return false;
  const c = v['domain_claim'];
  const claimOk = c === null || (isObj(c) && isStr(c['domain']) && (ORG_DOMAIN_CLAIM_STATES_V1 as readonly unknown[]).includes(c['claim']) && isNStr(c['expires_at']) && isNStr(c['reason']) && isBool(c['exception']));
  return (
    claimOk &&
    v['exceptions'].every(
      (e) =>
        isObj(e) &&
        isStr(e['id']) &&
        isStr(e['domain']) &&
        isStr(e['justification']) &&
        isStr(e['evidence_ref']) &&
        isStr(e['granted_by_user_id']) &&
        isStr(e['granted_at']) &&
        isNStr(e['revoked_by_user_id']) &&
        isNStr(e['revoked_at']),
    )
  );
}

// ── the HTTP client ─────────────────────────────────────────────────────────────────────────────────

export interface OrgPlatformCommandsClientOptions {
  fetchFn?: OrgCommandFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  unavailable?: (reason: string, requestId: string) => Error;
  /** Re-raises org-service's refusal to the operator (same code, status, details). */
  refused?: (refusal: OrgCommandRefusal, requestId: string) => Error;
  onFailure?: (what: string, reason: string) => void;
}

/** A refusal the operator must see; a transport-level refusal (signature, caller list) is not one. */
function operatorRefusal(status: number, body: unknown): OrgCommandRefusal | null {
  if (status < 400 || status >= 500 || status === 401) return null;
  if (!isObj(body) || !isObj(body['error'])) return null;
  const e = body['error'];
  if (!isStr(e['code']) || !isStr(e['message'])) return null;
  const details = isObj(e['details']) ? e['details'] : {};
  if (status === 403 && details['reason'] === 'caller_not_allowed') return null;
  return { status, code: e['code'], message: e['message'], details };
}

const DEFAULT_URL = 'http://org-service:3005';

/** platform-admin's OrgPlatformCommands: each command is one signed call to org-service as `platform`. Never retried. */
export class OrgPlatformCommandsHttpClient implements OrgPlatformCommands {
  private readonly fetchFn: OrgCommandFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: OrgPlatformCommandsClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? ORG_PLATFORM_COMMANDS_TIMEOUT_MS;
  }

  async applyCommercialRoleChange(req: OrgCommercialRoleChangeApplyRequestV1): Promise<OrgCommercialRoleChangeApplyResultV1> {
    const b = await this.command(ORG_COMMERCIAL_ROLE_CHANGE_APPLY_PATH, req, 'commercial role change', isOrgCommercialRoleChangeApplyResultV1);
    if (b.change_request_id !== req.change_request_id) throw this.fail('commercial role change', 'org_malformed', req.request_id);
    return b;
  }

  bootstrapPlatformOwner(req: OrgPlatformOwnerBootstrapRequestV1): Promise<OrgPlatformOwnerBootstrapResultV1> {
    return this.command(ORG_COMMERCIAL_PLATFORM_OWNER_BOOTSTRAP_PATH, req, 'platform-owner bootstrap', isOrgPlatformOwnerBootstrapResultV1);
  }

  provisionTenant(req: OrgTenantProvisionRequestV1): Promise<OrgTenantProvisionResultV1> {
    return this.command(ORG_TENANT_PROVISION_PATH, req, 'tenant provisioning', isOrgTenantProvisionResultV1);
  }

  deactivateTenant(req: OrgTenantDeactivateRequestV1): Promise<OrgTenantDeactivatedV1> {
    return this.tenantCommand(ORG_TENANT_DEACTIVATE_PATH, req, 'tenant deactivation', isOrgTenantDeactivatedV1);
  }

  transitionTenantLifecycle(req: OrgTenantLifecycleRequestV1): Promise<OrgTenantLifecycleResultV1> {
    return this.tenantCommand(ORG_TENANT_LIFECYCLE_PATH, req, 'tenant lifecycle change', isOrgTenantLifecycleResultV1);
  }

  setTenantSubdomain(req: OrgTenantSubdomainRequestV1): Promise<OrgTenantSubdomainV1> {
    return this.command(ORG_TENANT_SUBDOMAIN_PATH, req, 'tenant subdomain', isOrgTenantSubdomainV1);
  }

  recordOwnerInviteSent(req: OrgOwnerInviteRecordedRequestV1): Promise<OrgOwnerInviteRecordedV1> {
    return this.tenantCommand(ORG_TENANT_OWNER_INVITE_RECORDED_PATH, req, 'owner invite record', isOrgOwnerInviteRecordedV1);
  }

  createUser(req: OrgUserCreateRequestV1): Promise<OrgUserCreatedV1> {
    return this.tenantCommand(ORG_USER_CREATE_PATH, req, 'user creation', isOrgUserCreatedV1);
  }

  async rejectCrossTenantInvitation(req: OrgInvitationRejectCrossTenantRequestV1): Promise<never> {
    // The command always answers its refusal (re-raised by `send`); a 2xx is not a valid answer.
    await this.send(ORG_INVITATION_REJECT_CROSS_TENANT_PATH, req, req.request_id, 'cross-tenant invitation refusal');
    throw this.fail('cross-tenant invitation refusal', 'org_malformed', req.request_id);
  }

  releaseDomainClaim(req: OrgDomainClaimReleaseRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    return this.tenantCommand(ORG_DOMAIN_CLAIM_RELEASE_PATH, req, 'domain claim release', isOrgDomainClaimOperatorViewV1);
  }

  promoteDomainClaim(req: OrgDomainClaimPromoteRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    return this.tenantCommand(ORG_DOMAIN_CLAIM_PROMOTE_PATH, req, 'domain claim promotion', isOrgDomainClaimOperatorViewV1);
  }

  grantDomainException(req: OrgDomainExceptionGrantRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    return this.tenantCommand(ORG_DOMAIN_EXCEPTION_GRANT_PATH, req, 'domain exception grant', isOrgDomainClaimOperatorViewV1);
  }

  revokeDomainException(req: OrgDomainExceptionRevokeRequestV1): Promise<OrgDomainClaimOperatorViewV1> {
    return this.tenantCommand(ORG_DOMAIN_EXCEPTION_REVOKE_PATH, req, 'domain exception revoke', isOrgDomainClaimOperatorViewV1);
  }

  // ── transport ──

  private async tenantCommand<T extends { tenant_id: string }>(path: string, req: { tenant_id: string; request_id: string }, what: string, check: (v: unknown) => v is T): Promise<T> {
    const b = await this.command(path, req, what, check);
    if (b.tenant_id !== req.tenant_id) throw this.fail(what, 'org_malformed', req.request_id);
    return b;
  }

  private async command<T>(path: string, req: { request_id: string }, what: string, check: (v: unknown) => v is T): Promise<T> {
    const body = await this.send(path, req, req.request_id, what);
    if (!check(body)) throw this.fail(what, 'org_malformed', req.request_id);
    return body;
  }

  private fail(what: string, reason: string, requestId: string): Error {
    this.options.onFailure?.(what, reason);
    return this.options.unavailable?.(reason, requestId) ?? new OrgCommandUnavailableError(reason, requestId);
  }

  private async send(path: string, body: object, requestId: string, what: string): Promise<unknown> {
    const secret = orgS2sKey('platform', this.env);
    if (secret === undefined) throw this.fail(what, 'not_configured', requestId);
    const req = buildOrgCommandRequest({ baseUrl: this.env['ORG_SERVICE_URL'] ?? DEFAULT_URL, path, body, caller: 'platform', secret, nowSec: Math.floor(Date.now() / 1000) });
    let res: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      res = await this.fetchFn(req.url, { method: req.method, headers: req.headers, body: req.body, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      throw this.fail(what, e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'org_unreachable', requestId);
    }
    let answer: unknown;
    try {
      answer = await res.json();
    } catch {
      throw this.fail(what, res.ok ? 'org_malformed' : `status_${String(res.status)}`, requestId);
    }
    if (res.ok) return answer;
    const refusal = operatorRefusal(res.status, answer);
    if (refusal === null) throw this.fail(what, `status_${String(res.status)}`, requestId);
    this.options.onFailure?.(what, `refused_${refusal.code}`);
    throw this.options.refused?.(refusal, requestId) ?? new OrgCommandRefusedError(refusal, requestId);
  }
}
