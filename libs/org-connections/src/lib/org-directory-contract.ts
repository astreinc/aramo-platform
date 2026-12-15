import { ORG_S2S_BODY_DIGEST_PARAM, orgS2sBodyDigest } from './microsoft-token-request.js';
import { signOrgServiceRequest, type OrgS2sProductCaller } from './org-s2s.js';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-9 / D-8 — the last direct
// `identity` reads of the ATS, documents-service and Sign close through org-service, which owns tenant
// identity (the same contract family as the A1-3 organization-branding read; same transport, private
// network only, signed `aramo-org-s2s-v2` with the caller's own key — Phase 3 Amendment A2-1; nginx
// exposes no /internal/):
//
//   GET  /internal/org/users/display-name?user_id=<uuid>      → { user_id, display_name }
//        the user's display name as stored (the ATS's sending recruiter for an RTR / offer; Sign's
//        Personal workspace label). 404 NOT_FOUND (user_not_found) when no user is on record.
//   GET  /internal/org/tenants/status?tenant_id=<uuid>        → { tenant_id, kind, status, is_active }
//        tenant existence and lifecycle as stored (documents-service's tenant checks and write
//        freeze). 404 NOT_FOUND (tenant_not_found) when no tenant is on record.
//   POST /internal/org/audit-events?body_sha256=<hex>         → 201 { id }
//        an organization-visible audit event (documents-service's tenant-scoped template events),
//        recorded by org-service in the organization audit ledger Org Home reads. The body is bound by
//        the signed `body_sha256` (the R-4 token precedent). D-7(b) (LOCKED) R-4 widens the route from
//        the `identity.document_template.` prefix to a VERSIONED ALLOWLIST OF EVENT TYPES PER CALLER
//        (ORG_AUDIT_EVENT_TYPES_BY_CALLER_V1): documents-service its tenant-scoped template events,
//        ats-service its contact, tenant-setting and AUTHZ-D4a client-ownership events. An event type
//        that is not on the verified caller's list is refused 400 (field event_type).
//
// A caller FAILS CLOSED (503 ORG_SERVICE_UNAVAILABLE) on an unreachable, unconfigured or malformed
// answer. Pact consumers ats-org-branding (display name), documents-org-branding (tenant status, audit
// event) and sign-org-branding (display name) pin these shapes; verified by pact/provider/src/verify-org.ts.

export const ORG_USER_DISPLAY_NAME_PATH = '/internal/org/users/display-name';
export const ORG_TENANT_STATUS_PATH = '/internal/org/tenants/status';
export const ORG_AUDIT_EVENTS_PATH = '/internal/org/audit-events';
/** The prefix every documents-service event on the allowlist shares (the route's pre-D-7(b) rule). */
export const ORG_AUDIT_EVENT_TYPE_PREFIX = 'identity.document_template.';

/** The version of the per-caller audit allowlist below (a change to a list is a new version). */
export const ORG_AUDIT_EVENT_ALLOWLIST_VERSION = 4;

/**
 * D-7(b) (LOCKED) R-4 — the organization audit events each product may record through org-service
 * (version 1). A caller with no list records nothing. Every type is a member of the identity audit
 * ledger's closed EVENT_TYPES set (libs/identity identity-audit.repository.ts).
 */
export const ORG_AUDIT_EVENT_TYPES_BY_CALLER_V1: Readonly<Partial<Record<OrgS2sProductCaller, readonly string[]>>> = {
  // The tenant-scoped template events of the Documents template audit (rtr-template-capabilities.module.ts).
  documents: [
    'identity.document_template.draft_discarded',
    'identity.document_template.adopted',
    'identity.document_template.created',
    'identity.document_template.version_activated',
    'identity.document_template.selection_set',
    'identity.document_template.selection_cleared',
    'identity.document_template.fixed_form_hidden',
    'identity.document_template.fixed_form_shown',
    'identity.document_template.draft_from_master',
    'identity.document_template.master_version_kept',
  ],
  // ats-service: CONTACTS-1 soft delete / restore (contact-audit-sink.adapter.ts), Settings S2 tenant
  // settings (tenant-settings.controller.ts), AUTHZ-D4a client ownership (libs/company d4a.service.ts).
  ats: [
    'identity.contact.deleted',
    'identity.contact.restored',
    'identity.tenant_setting.updated',
    'identity.user_client_assignment.created',
    'identity.user_client_assignment.removed',
    'identity.team.client_ownership.added',
    'identity.team.client_ownership.removed',
  ],
  // Version 2 (D-7(b) S4, R-2) — auth-service: the session events of its AuditSink
  // (identity-audit-sink.adapter.ts) and the reconcile-by-verified-email link event of its principal
  // directory (identity-principal-directory.adapter.ts).
  auth: [
    'identity.session.issued',
    'identity.session.refreshed',
    'identity.session.revoked',
    'identity.session.reuse_detected',
    'identity.external_identity.linked',
    // Version 4 (D-7(b) S4b part 2) — proven account linking moved to auth-service with the link tables: the
    // removal of a sign-in method (account-link.adapter.ts), formerly written in-process by IdentityLinkService.
    'identity.external_identity.unlinked',
  ],
  // Version 3 (D-7(b) S4b, R-5) — sign-service: the Personal risk events of PersonalRiskService (@aramo/sign),
  // which moved to Sign with TenantRiskState. Tenant-scoped (the Personal tenant). Recorded before the
  // risk-state transaction commits (a refused or failed record rolls the change back).
  sign: [
    'identity.personal.risk.review_flagged',
    'identity.personal.risk.step_up_required',
    'identity.personal.risk.phone_verified',
    'identity.personal.risk.restricted',
    'identity.personal.risk.review_cleared',
    'identity.personal.risk.reinstated',
    'identity.personal.risk.closed',
    'identity.personal.risk.send_location_signal',
  ],
};

/**
 * Version 2 (D-7(b) S4) — the event types a caller may record WITHOUT a tenant (tenant_id null: the
 * ledger's global events). Only auth-service records a global event (the account-level link event). Whether a type is legal globally or per tenant is still the ledger's own
 * mapping check (IdentityAuditRepository.writeEvent), unchanged.
 */
export const ORG_AUDIT_GLOBAL_EVENT_TYPES_BY_CALLER_V1: Readonly<Partial<Record<OrgS2sProductCaller, readonly string[]>>> = {
  // The ledger maps the session events to a tenant (TENANT_SCOPED_EVENT_TYPES) and the link event to none.
  auth: ['identity.external_identity.linked', 'identity.external_identity.unlinked'],
};

/** True when `caller` may record `event_type` (allowlist version 4). */
export function orgAuditEventAllowed(caller: OrgS2sProductCaller, event_type: string): boolean {
  return ORG_AUDIT_EVENT_TYPES_BY_CALLER_V1[caller]?.includes(event_type) === true;
}

/** True when `caller` may record `event_type` with no tenant (allowlist version 4). */
export function orgAuditGlobalEventAllowed(caller: OrgS2sProductCaller, event_type: string): boolean {
  return ORG_AUDIT_GLOBAL_EVENT_TYPES_BY_CALLER_V1[caller]?.includes(event_type) === true;
}

export interface OrgUserDisplayNameV1 {
  user_id: string;
  display_name: string | null;
}

export interface OrgTenantStatusV1 {
  tenant_id: string;
  // 'BUSINESS' | 'PERSONAL' as stored.
  kind: string;
  // The tenant lifecycle status as stored (PROVISIONED / ACTIVE / SUSPENDED / OFFBOARDING / CLOSED).
  status: string;
  is_active: boolean;
}

export interface OrgAuditEventRequestV1 {
  /** The tenant; null only for a type on the caller's global list (ORG_AUDIT_GLOBAL_EVENT_TYPES_BY_CALLER_V1). */
  tenant_id: string | null;
  actor_type: 'user' | 'system';
  actor_id: string | null;
  event_type: string;
  subject_id: string;
  event_payload: Record<string, unknown>;
}

export interface OrgAuditEventResponseV1 {
  id: string;
}

type SignedGet = { url: string; method: 'GET'; headers: Record<string, string> };

function signedGet(baseUrl: string, path: string, query: string, caller: OrgS2sProductCaller, secret: string, nowSec: number): SignedGet {
  const base = baseUrl.replace(/\/+$/, '');
  const url = `${base}${path}?${query}`;
  const signed = signOrgServiceRequest({ method: 'GET', url, caller, secret, nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

/** Builds the signed display-name read (the clients and the Pact consumers use this). `secret` = the caller's key. */
export function buildOrgUserDisplayNameRequest(input: { baseUrl: string; user_id: string; caller: OrgS2sProductCaller; secret: string; nowSec: number }): SignedGet {
  return signedGet(input.baseUrl, ORG_USER_DISPLAY_NAME_PATH, `user_id=${encodeURIComponent(input.user_id)}`, input.caller, input.secret, input.nowSec);
}

/** Builds the signed tenant-status read (the client and the Pact consumer use this). `secret` = the caller's key. */
export function buildOrgTenantStatusRequest(input: { baseUrl: string; tenant_id: string; caller: OrgS2sProductCaller; secret: string; nowSec: number }): SignedGet {
  return signedGet(input.baseUrl, ORG_TENANT_STATUS_PATH, `tenant_id=${encodeURIComponent(input.tenant_id)}`, input.caller, input.secret, input.nowSec);
}

/** Builds the signed audit-event write, the body bound by body_sha256 (the client and the Pact consumer use this). */
export function buildOrgAuditEventRequest(input: {
  baseUrl: string;
  event: OrgAuditEventRequestV1;
  caller: OrgS2sProductCaller;
  secret: string;
  nowSec: number;
}): { url: string; method: 'POST'; headers: Record<string, string>; body: string } {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${ORG_AUDIT_EVENTS_PATH}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(input.event)}`;
  const signed = signOrgServiceRequest({ method: 'POST', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return {
    url,
    method: 'POST',
    headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(input.event),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isOrgUserDisplayNameV1(v: unknown): v is OrgUserDisplayNameV1 {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o['user_id'] === 'string' && (o['display_name'] === null || typeof o['display_name'] === 'string');
}

export function isOrgTenantStatusV1(v: unknown): v is OrgTenantStatusV1 {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o['tenant_id'] === 'string' && typeof o['kind'] === 'string' && typeof o['status'] === 'string' && typeof o['is_active'] === 'boolean';
}

export function isOrgAuditEventResponseV1(v: unknown): v is OrgAuditEventResponseV1 {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  return typeof (v as Record<string, unknown>)['id'] === 'string';
}

/** Server-side shape check of an audit-event write by `caller` (org-service refuses anything else with 400). */
export function orgAuditEventRequestProblem(v: unknown, caller: OrgS2sProductCaller): string | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'body';
  const o = v as Record<string, unknown>;
  const globalEvent = o['tenant_id'] === null;
  if (!globalEvent && (typeof o['tenant_id'] !== 'string' || !UUID.test(o['tenant_id']))) return 'tenant_id';
  if (o['actor_type'] !== 'user' && o['actor_type'] !== 'system') return 'actor_type';
  if (o['actor_id'] !== null && (typeof o['actor_id'] !== 'string' || !UUID.test(o['actor_id']))) return 'actor_id';
  if (typeof o['event_type'] !== 'string' || !orgAuditEventAllowed(caller, o['event_type'])) return 'event_type';
  if (globalEvent && !orgAuditGlobalEventAllowed(caller, o['event_type'])) return 'tenant_id';
  if (typeof o['subject_id'] !== 'string' || !UUID.test(o['subject_id'])) return 'subject_id';
  const p = o['event_payload'];
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return 'event_payload';
  return null;
}
