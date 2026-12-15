import {
  ORG_COMMAND_UUID_RE,
  ORG_COMMANDS_TIMEOUT_MS,
  OrgCommandRefusedError,
  OrgCommandUnavailableError,
  buildOrgCommandRequest,
  orgCommandPersonRefusal,
  type OrgCommandFetch,
  type OrgCommandRefusal,
  type OrgCommandSignedPost,
} from './identity-commands-contract.js';
import { orgS2sKey, signOrgServiceRequest, type OrgS2sProductCaller } from './org-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-8 + PO ruling H1 (2026-12-15) — the
// privacy-request contracts. The privacy-request records (request, events, email-ownership proofs) and
// the privacy subject (identity User / membership / tenant) are org-service's; Aramo Sign and the
// platform console run their privacy flows through these signed commands instead of writing the
// identity schema. Private network only, aramo-org-s2s-v2 with the caller's own key, each route's
// caller list in ORG_S2S_ROUTE_CALLERS; every POST body bound by the signed body_sha256.
//
//   POST privacy-requests/create              sign, platform  → OrgPrivacyRequestV1
//   POST privacy-requests/transition          sign, platform  → OrgPrivacyRequestV1
//   POST privacy-requests/event               sign, platform  → OrgPrivacyEventRecordedV1
//   POST privacy-requests/assign              platform        → OrgPrivacyRequestV1
//   POST privacy-requests/find                sign, platform  → OrgPrivacyFoundV1
//   POST privacy-requests/list                sign, platform  → OrgPrivacyRequestListV1
//   POST privacy-requests/events              platform        → OrgPrivacyEventsV1
//   POST privacy-requests/execution-attempts  sign, platform  → OrgPrivacyExecutionAttemptsV1
//   POST privacy-requests/contact             platform        → OrgPrivacyContactV1
//   GET  privacy-requests/availability        sign, platform  → OrgPrivacyAvailabilityV1
//   POST privacy-requests/email-proofs/count  sign            → OrgPrivacyProofCountV1
//   POST privacy-requests/email-proofs/issue  sign            → OrgPrivacyProofIssuedV1
//   POST privacy-requests/email-proofs/consume sign           → OrgPrivacyProofConsumedV1
//   POST privacy-requests/subject             sign, platform  → OrgPrivacySubjectFoundV1
//   POST privacy-requests/dependencies        sign, platform  → OrgPrivacyDependenciesV1
//   POST privacy-requests/close-tenant        sign            → OrgPrivacyTenantClosedV1
//   POST privacy-requests/retire-account      sign            → OrgPrivacyAccountRetiredV1
//
// Per-caller policy (org-service enforces it; ORG_PRIVACY_CALLER_POLICY_V1): `sign` acts for the
// SIGN product with SUBJECT / SYSTEM actors, creates IN_APP / WEB requests only, may move a request
// only along its own flow (EXECUTING only for a self-service IN_APP account-holder deletion;
// COMPLETED only from EXECUTING) and appends only its execution events; `platform` acts with an
// OPERATOR actor, creates OPERATOR requests and appends only operator events. The contact email
// never travels to `sign` (a WEB request copies the protected contact from its consumed email proof);
// the operator console reads it through `contact` (platform only).
//
// Account retirement (PO ruling H1): Sign deletes its own data first and records SIGN_DATA_DELETED;
// org-service then closes the Personal tenant (`close-tenant`) and retires the account
// (`retire-account`, step `deactivate` → Sign retires the Cognito user it holds the pool key for →
// step `complete`: the email tombstone, then the sign-in links removed by auth-service's
// POST /internal/auth/sign-in-links/remove). Every step is idempotent; a failed step leaves the request
// EXECUTING and the next attempt resumes where the last one stopped.
//
// Refusals the person must see (400 / 404 / 409) come back as the org-service error envelope and are
// re-raised (`refused`); anything else fails closed with the caller's `unavailable` error.

const P = '/internal/org/privacy-requests';
export const ORG_PRIVACY_CREATE_PATH = `${P}/create`;
export const ORG_PRIVACY_TRANSITION_PATH = `${P}/transition`;
export const ORG_PRIVACY_EVENT_PATH = `${P}/event`;
export const ORG_PRIVACY_ASSIGN_PATH = `${P}/assign`;
export const ORG_PRIVACY_FIND_PATH = `${P}/find`;
export const ORG_PRIVACY_LIST_PATH = `${P}/list`;
export const ORG_PRIVACY_EVENTS_PATH = `${P}/events`;
export const ORG_PRIVACY_ATTEMPTS_PATH = `${P}/execution-attempts`;
export const ORG_PRIVACY_CONTACT_PATH = `${P}/contact`;
export const ORG_PRIVACY_AVAILABILITY_PATH = `${P}/availability`;
export const ORG_PRIVACY_PROOF_COUNT_PATH = `${P}/email-proofs/count`;
export const ORG_PRIVACY_PROOF_ISSUE_PATH = `${P}/email-proofs/issue`;
export const ORG_PRIVACY_PROOF_CONSUME_PATH = `${P}/email-proofs/consume`;
export const ORG_PRIVACY_SUBJECT_PATH = `${P}/subject`;
export const ORG_PRIVACY_DEPENDENCIES_PATH = `${P}/dependencies`;
export const ORG_PRIVACY_CLOSE_TENANT_PATH = `${P}/close-tenant`;
export const ORG_PRIVACY_RETIRE_ACCOUNT_PATH = `${P}/retire-account`;

/** The DI token every service binds to its OrgPrivacyRequests (the HTTP client; a spec's in-process binding). */
export const ORG_PRIVACY_REQUESTS = 'ORG_PRIVACY_REQUESTS';

// ── vocabularies (mirrors @aramo/identity-contracts privacy-request.model; libs/identity asserts parity) ──

export const ORG_PRIVACY_REQUEST_TYPES = ['DELETION', 'ACCESS', 'EXPORT', 'CORRECTION'] as const;
export const ORG_PRIVACY_SUBJECT_KINDS = ['ACCOUNT_HOLDER', 'BUSINESS_MEMBER', 'GUEST_SIGNER', 'FORMER_USER', 'AUTHORIZED_REPRESENTATIVE'] as const;
export const ORG_PRIVACY_CHANNELS = ['IN_APP', 'WEB', 'OPERATOR'] as const;
export const ORG_PRIVACY_PRODUCTS = ['SIGN'] as const;
export const ORG_PRIVACY_STATUSES = ['RECEIVED', 'IDENTITY_VALIDATED', 'DATA_INVENTORY', 'REFERRED_TO_ORGANIZATION', 'EXECUTING', 'COMPLETED', 'DENIED_WITH_REASON', 'CANCELLED'] as const;
export const ORG_PRIVACY_ACTOR_TYPES = ['SUBJECT', 'OPERATOR', 'SYSTEM'] as const;
export type OrgPrivacyRequestType = (typeof ORG_PRIVACY_REQUEST_TYPES)[number];
export type OrgPrivacySubjectKind = (typeof ORG_PRIVACY_SUBJECT_KINDS)[number];
export type OrgPrivacyChannel = (typeof ORG_PRIVACY_CHANNELS)[number];
export type OrgPrivacyProduct = (typeof ORG_PRIVACY_PRODUCTS)[number];
export type OrgPrivacyStatus = (typeof ORG_PRIVACY_STATUSES)[number];
export type OrgPrivacyActorType = (typeof ORG_PRIVACY_ACTOR_TYPES)[number];

/** The events each caller may append (`event`); everything else is written by org-service itself. */
export const ORG_PRIVACY_CALLER_EVENTS: Readonly<Record<'sign' | 'platform', readonly string[]>> = {
  sign: ['ACCOUNT_CLOSED', 'LEGAL_HOLD', 'IDENTITY_RETIREMENT_REFERRED', 'EXECUTION_FAILED', 'EXECUTION_GAVE_UP', 'SUBJECT_MISMATCH', 'NO_ACCOUNT_SUBJECT', 'SIGN_DATA_DELETED'],
  platform: ['CONTACT_REVEALED', 'NOTE', 'RETURNED_TO_QUEUE'],
};
/** The event Sign records once its own data of the subject is deleted (close-tenant / retire-account require it). */
export const ORG_PRIVACY_SIGN_DATA_DELETED = 'SIGN_DATA_DELETED';
/** What Sign reports about the Cognito user at retire-account `complete`. */
export const ORG_PRIVACY_IDP_RETIREMENTS = ['deleted', 'not_found', 'no_cognito_subject', 'already_retired'] as const;
export type OrgPrivacyIdpRetirement = (typeof ORG_PRIVACY_IDP_RETIREMENTS)[number];

// ── shapes ────────────────────────────────────────────────────────────────────────────────────────

export interface OrgPrivacyActorV1 {
  actor_type: OrgPrivacyActorType;
  actor_id: string | null;
}

/** A privacy request on the wire: dates ISO-8601; the contact email is never part of it (only `contact_present`). */
export interface OrgPrivacyRequestV1 {
  id: string;
  reference: string;
  product: OrgPrivacyProduct;
  request_type: OrgPrivacyRequestType;
  subject_kind: OrgPrivacySubjectKind;
  channel: OrgPrivacyChannel;
  status: OrgPrivacyStatus;
  status_label: string;
  subject_user_id: string | null;
  subject_tenant_id: string | null;
  referred_tenant_id: string | null;
  contact_present: boolean;
  due_at: string;
  assigned_operator_id: string | null;
  inventory: Record<string, unknown> | null;
  completion_evidence: Record<string, unknown> | null;
  outcome_code: string | null;
  outcome_text: string | null;
  identity_validated_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

/** What the requester sees (the same projection the record service's view() made). */
export interface OrgPrivacyRequestViewV1 {
  reference: string;
  request_type: OrgPrivacyRequestType;
  subject_kind: OrgPrivacySubjectKind;
  channel: OrgPrivacyChannel;
  status: OrgPrivacyStatus;
  status_label: string;
  referred_to_organization: boolean;
  due_at: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  outcome_code: string | null;
  outcome_text: string | null;
}

export function orgPrivacyRequestView(r: OrgPrivacyRequestV1): OrgPrivacyRequestViewV1 {
  return {
    reference: r.reference,
    request_type: r.request_type,
    subject_kind: r.subject_kind,
    channel: r.channel,
    status: r.status,
    status_label: r.status_label,
    referred_to_organization: r.referred_tenant_id !== null,
    due_at: r.due_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
    completed_at: r.completed_at,
    outcome_code: r.outcome_code,
    outcome_text: r.outcome_text,
  };
}

export interface OrgPrivacyPatchV1 {
  subject_kind?: OrgPrivacySubjectKind;
  subject_user_id?: string | null;
  subject_tenant_id?: string | null;
  referred_tenant_id?: string | null;
  inventory?: Record<string, unknown>;
  completion_evidence?: Record<string, unknown>;
  outcome_code?: string | null;
  outcome_text?: string | null;
}

interface Cmd {
  request_id: string;
}

export interface OrgPrivacyCreateRequestV1 extends Cmd {
  product: OrgPrivacyProduct;
  request_type: OrgPrivacyRequestType;
  subject_kind: OrgPrivacySubjectKind;
  channel: OrgPrivacyChannel;
  subject_user_id?: string | null;
  subject_tenant_id?: string | null;
  /** OPERATOR requests (platform): the plain contact email, stored only as keyed hash + ciphertext. */
  contact_email?: string | null;
  /** WEB requests (sign): the consumed email proof the protected contact is copied from (then linked). */
  email_proof_id?: string | null;
  actor: OrgPrivacyActorV1;
  payload?: Record<string, unknown>;
}

export interface OrgPrivacyTransitionRequestV1 extends Cmd {
  id: string;
  to: OrgPrivacyStatus;
  actor: OrgPrivacyActorV1;
  patch?: OrgPrivacyPatchV1;
  payload?: Record<string, unknown>;
  from?: OrgPrivacyStatus[];
}

export interface OrgPrivacyEventRequestV1 extends Cmd {
  id: string;
  event_type: string;
  actor: OrgPrivacyActorV1;
  payload?: Record<string, unknown>;
  /** Also stamps updated_at (a failed execution moves to the back of the worker queue). */
  touch?: boolean;
}
export interface OrgPrivacyEventRecordedV1 {
  id: string;
  recorded: true;
}

export interface OrgPrivacyAssignRequestV1 extends Cmd {
  id: string;
  operator_id: string;
  actor: OrgPrivacyActorV1;
}

/** Exactly one of: { id } · { reference } · { reference, contact_email } (keyed-hash match; a mismatch is null). */
export interface OrgPrivacyFindRequestV1 extends Cmd {
  id?: string;
  reference?: string;
  contact_email?: string;
}
export interface OrgPrivacyFoundV1 {
  request: OrgPrivacyRequestV1 | null;
}

export type OrgPrivacyListQueryV1 =
  | { by: 'subject'; subject_user_id: string; subject_tenant_id: string; limit?: number }
  | { by: 'open_for_subject'; subject_user_id: string; subject_tenant_id: string; request_type: OrgPrivacyRequestType }
  | { by: 'executing'; product: OrgPrivacyProduct; limit?: number }
  | {
      by: 'queue';
      status?: OrgPrivacyStatus;
      request_type?: OrgPrivacyRequestType;
      include_closed?: boolean;
      limit?: number;
      channel?: OrgPrivacyChannel;
      subject_kind?: OrgPrivacySubjectKind;
      assigned_operator_id?: string;
      overdue?: boolean;
      reference?: string;
    };
export type OrgPrivacyListRequestV1 = OrgPrivacyListQueryV1 & Cmd;
export interface OrgPrivacyRequestListV1 {
  items: OrgPrivacyRequestV1[];
}

export interface OrgPrivacyEventV1 {
  id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  actor_type: string;
  actor_id: string | null;
  payload: Record<string, unknown>;
  created_at: string;
}
export interface OrgPrivacyEventsV1 {
  id: string;
  events: OrgPrivacyEventV1[];
}

export interface OrgPrivacyAttemptsRequestV1 extends Cmd {
  ids: string[];
}
export interface OrgPrivacyExecutionAttemptsV1 {
  items: Array<{ id: string; attempts: number; last_failure_at: string | null; last_error: string | null }>;
}

export interface OrgPrivacyContactV1 {
  id: string;
  contact_email: string | null;
}

export interface OrgPrivacyAvailabilityV1 {
  email_key: boolean;
}

export interface OrgPrivacyProofCountRequestV1 extends Cmd {
  email: string;
  since: string;
}
export interface OrgPrivacyProofCountV1 {
  count: number;
}
export interface OrgPrivacyProofIssueRequestV1 extends Cmd {
  email: string;
  request_type: OrgPrivacyRequestType;
  product: OrgPrivacyProduct;
}
export interface OrgPrivacyProofIssuedV1 {
  token: string;
  proof_id: string;
  expires_at: string;
}
export interface OrgPrivacyProofConsumeRequestV1 extends Cmd {
  token: string;
}
export type OrgPrivacyProofConsumedV1 =
  | { kind: 'fresh'; proof_id: string; email: string; request_type: OrgPrivacyRequestType; product: OrgPrivacyProduct }
  | { kind: 'repeat'; request_id: string }
  | { kind: 'none' };

/** { user_id, tenant_id } (the subject in its tenant) or { email } (the account whose sign-in email it is — any tenant). */
export interface OrgPrivacySubjectRequestV1 extends Cmd {
  user_id?: string;
  tenant_id?: string;
  email?: string;
}
export interface OrgPrivacySubjectV1 {
  user_id: string;
  tenant_id: string;
  email: string;
  user_active: boolean;
  tenant_kind: string;
  tenant_status: string;
  legal_hold: boolean;
  membership_id: string | null;
  membership_active: boolean;
  role_keys: string[];
  is_owner: boolean;
}
export interface OrgPrivacySubjectFoundV1 {
  subject: OrgPrivacySubjectV1 | null;
}

export interface OrgPrivacyDependenciesRequestV1 extends Cmd {
  user_id: string;
  tenant_id: string;
}
/** The organization's part of the M-A8 §3.2 dependency inspection: (a) (b) (c) (d) + the tenant legal hold. */
export interface OrgPrivacyDependenciesV1 {
  user_id: string;
  tenant_id: string;
  a_other_products: string[];
  b_other_memberships: number;
  c_shared_identity_users: number;
  d_platform_roles: string[];
  tenant_legal_hold: boolean;
  /** The Cognito subject linked to the user (Sign's retirement step) — never evidence. */
  cognito_sub: string | null;
}

export interface OrgPrivacyRequestRefV1 extends Cmd {
  /** The privacy request (its id). */
  id: string;
}
export interface OrgPrivacyTenantClosedV1 {
  id: string;
  tenant_closed: boolean;
}

export type OrgPrivacyRetireAccountRequestV1 =
  | (OrgPrivacyRequestRefV1 & { step: 'deactivate' })
  | (OrgPrivacyRequestRefV1 & { step: 'complete'; idp_retirement: OrgPrivacyIdpRetirement });
export type OrgPrivacyAccountRetiredV1 =
  | { id: string; step: 'deactivate'; memberships_deactivated: number; users_deactivated: number }
  | {
      id: string;
      step: 'complete';
      email_tombstoned: number;
      external_identities_removed: number;
      external_identity_idps_removed: number;
      pending_links_removed: number;
    };

export interface OrgPrivacyRequests {
  create(req: OrgPrivacyCreateRequestV1): Promise<OrgPrivacyRequestV1>;
  transition(req: OrgPrivacyTransitionRequestV1): Promise<OrgPrivacyRequestV1>;
  recordEvent(req: OrgPrivacyEventRequestV1): Promise<OrgPrivacyEventRecordedV1>;
  assign(req: OrgPrivacyAssignRequestV1): Promise<OrgPrivacyRequestV1>;
  find(req: OrgPrivacyFindRequestV1): Promise<OrgPrivacyFoundV1>;
  list(req: OrgPrivacyListRequestV1): Promise<OrgPrivacyRequestListV1>;
  events(req: OrgPrivacyRequestRefV1): Promise<OrgPrivacyEventsV1>;
  executionAttempts(req: OrgPrivacyAttemptsRequestV1): Promise<OrgPrivacyExecutionAttemptsV1>;
  contact(req: OrgPrivacyRequestRefV1): Promise<OrgPrivacyContactV1>;
  availability(requestId?: string): Promise<OrgPrivacyAvailabilityV1>;
  proofCount(req: OrgPrivacyProofCountRequestV1): Promise<OrgPrivacyProofCountV1>;
  issueProof(req: OrgPrivacyProofIssueRequestV1): Promise<OrgPrivacyProofIssuedV1>;
  consumeProof(req: OrgPrivacyProofConsumeRequestV1): Promise<OrgPrivacyProofConsumedV1>;
  subject(req: OrgPrivacySubjectRequestV1): Promise<OrgPrivacySubjectFoundV1>;
  dependencies(req: OrgPrivacyDependenciesRequestV1): Promise<OrgPrivacyDependenciesV1>;
  closeTenant(req: OrgPrivacyRequestRefV1): Promise<OrgPrivacyTenantClosedV1>;
  retireAccount(req: OrgPrivacyRetireAccountRequestV1): Promise<OrgPrivacyAccountRetiredV1>;
}

// ── validators ────────────────────────────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isNStr = (v: unknown): v is string | null => v === null || typeof v === 'string';
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isUuid = (v: unknown): v is string => isStr(v) && ORG_COMMAND_UUID_RE.test(v);
const isNUuid = (v: unknown): boolean => v === undefined || v === null || isUuid(v);
const isRequestId = (v: unknown): v is string => isStr(v) && v.length > 0 && v.length <= 128;
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isNObj = (v: unknown): boolean => v === null || isObj(v);
const oneOf = <T extends string>(list: readonly T[]) => (v: unknown): v is T => isStr(v) && (list as readonly string[]).includes(v);
const EMAIL_MAX = 320;
const isEmail = (v: unknown): v is string => isStr(v) && v.length > 2 && v.length <= EMAIL_MAX && v.includes('@');
const isIso = (v: unknown): v is string => isStr(v) && !Number.isNaN(Date.parse(v));
export const isOrgPrivacyStatus = oneOf(ORG_PRIVACY_STATUSES);
const isType = oneOf(ORG_PRIVACY_REQUEST_TYPES);
const isKind = oneOf(ORG_PRIVACY_SUBJECT_KINDS);
const isChannel = oneOf(ORG_PRIVACY_CHANNELS);
const isProduct = oneOf(ORG_PRIVACY_PRODUCTS);
const isActorType = oneOf(ORG_PRIVACY_ACTOR_TYPES);
const PAYLOAD_MAX = 16_384;
const isPayload = (v: unknown): boolean => v === undefined || (isObj(v) && JSON.stringify(v).length <= PAYLOAD_MAX);

function actorProblem(v: unknown): string | null {
  if (!isObj(v) || !isActorType(v['actor_type']) || !isNStr(v['actor_id']) || (v['actor_id'] !== null && !isUuid(v['actor_id']))) return 'actor';
  return null;
}

function patchProblem(v: unknown): string | null {
  if (v === undefined) return null;
  if (!isObj(v)) return 'patch';
  if (v['subject_kind'] !== undefined && !isKind(v['subject_kind'])) return 'patch';
  for (const k of ['subject_user_id', 'subject_tenant_id', 'referred_tenant_id']) if (!isNUuid(v[k])) return 'patch';
  for (const k of ['inventory', 'completion_evidence']) if (v[k] !== undefined && !(isObj(v[k]) && JSON.stringify(v[k]).length <= PAYLOAD_MAX)) return 'patch';
  for (const k of ['outcome_code', 'outcome_text']) if (v[k] !== undefined && !isNStr(v[k])) return 'patch';
  const allowed = new Set(['subject_kind', 'subject_user_id', 'subject_tenant_id', 'referred_tenant_id', 'inventory', 'completion_evidence', 'outcome_code', 'outcome_text']);
  if (Object.keys(v).some((k) => !allowed.has(k))) return 'patch';
  return null;
}

/** The field that makes a command body invalid, or null. */
export function orgPrivacyCreateRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  if (!isProduct(v['product'])) return 'product';
  if (!isType(v['request_type'])) return 'request_type';
  if (!isKind(v['subject_kind'])) return 'subject_kind';
  if (!isChannel(v['channel'])) return 'channel';
  if (!isNUuid(v['subject_user_id'])) return 'subject_user_id';
  if (!isNUuid(v['subject_tenant_id'])) return 'subject_tenant_id';
  if (v['contact_email'] !== undefined && v['contact_email'] !== null && !isEmail(v['contact_email'])) return 'contact_email';
  if (!isNUuid(v['email_proof_id'])) return 'email_proof_id';
  const a = actorProblem(v['actor']);
  if (a !== null) return a;
  if (!isPayload(v['payload'])) return 'payload';
  return null;
}

export function orgPrivacyTransitionRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  if (!isUuid(v['id'])) return 'id';
  if (!isOrgPrivacyStatus(v['to'])) return 'to';
  const a = actorProblem(v['actor']);
  if (a !== null) return a;
  const p = patchProblem(v['patch']);
  if (p !== null) return p;
  if (!isPayload(v['payload'])) return 'payload';
  if (v['from'] !== undefined && !(Array.isArray(v['from']) && v['from'].length > 0 && v['from'].every(isOrgPrivacyStatus))) return 'from';
  return null;
}

export function orgPrivacyEventRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  if (!isUuid(v['id'])) return 'id';
  if (!isStr(v['event_type']) || !/^[A-Z_]{1,64}$/.test(v['event_type'])) return 'event_type';
  const a = actorProblem(v['actor']);
  if (a !== null) return a;
  if (!isPayload(v['payload'])) return 'payload';
  if (v['touch'] !== undefined && !isBool(v['touch'])) return 'touch';
  return null;
}

export function orgPrivacyAssignRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  if (!isUuid(v['id'])) return 'id';
  if (!isUuid(v['operator_id'])) return 'operator_id';
  return actorProblem(v['actor']);
}

export function orgPrivacyFindRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  const hasId = v['id'] !== undefined;
  const hasRef = v['reference'] !== undefined;
  if (hasId === hasRef) return 'id';
  if (hasId && !isUuid(v['id'])) return 'id';
  if (hasRef && !(isStr(v['reference']) && v['reference'].length <= 64)) return 'reference';
  if (v['contact_email'] !== undefined && (!hasRef || !isEmail(v['contact_email']))) return 'contact_email';
  return null;
}

export function orgPrivacyListRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  const limitOk = v['limit'] === undefined || (isInt(v['limit']) && v['limit'] >= 1 && v['limit'] <= 500);
  if (!limitOk) return 'limit';
  switch (v['by']) {
    case 'subject':
      return !isUuid(v['subject_user_id']) ? 'subject_user_id' : !isUuid(v['subject_tenant_id']) ? 'subject_tenant_id' : null;
    case 'open_for_subject':
      return !isUuid(v['subject_user_id']) ? 'subject_user_id' : !isUuid(v['subject_tenant_id']) ? 'subject_tenant_id' : !isType(v['request_type']) ? 'request_type' : null;
    case 'executing':
      return isProduct(v['product']) ? null : 'product';
    case 'queue':
      if (v['status'] !== undefined && !isOrgPrivacyStatus(v['status'])) return 'status';
      if (v['request_type'] !== undefined && !isType(v['request_type'])) return 'request_type';
      if (v['channel'] !== undefined && !isChannel(v['channel'])) return 'channel';
      if (v['subject_kind'] !== undefined && !isKind(v['subject_kind'])) return 'subject_kind';
      if (v['assigned_operator_id'] !== undefined && !isUuid(v['assigned_operator_id'])) return 'assigned_operator_id';
      for (const k of ['include_closed', 'overdue']) if (v[k] !== undefined && !isBool(v[k])) return k;
      if (v['reference'] !== undefined && !(isStr(v['reference']) && v['reference'].length <= 64)) return 'reference';
      return null;
    default:
      return 'by';
  }
}

export function orgPrivacyRefRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  return isUuid(v['id']) ? null : 'id';
}

export function orgPrivacyAttemptsRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  if (!Array.isArray(v['ids']) || v['ids'].length > 500 || !v['ids'].every(isUuid)) return 'ids';
  return null;
}

export function orgPrivacyProofCountRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  if (!isEmail(v['email'])) return 'email';
  return isIso(v['since']) ? null : 'since';
}

export function orgPrivacyProofIssueRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  if (!isEmail(v['email'])) return 'email';
  if (!isType(v['request_type'])) return 'request_type';
  return isProduct(v['product']) ? null : 'product';
}

export function orgPrivacyProofConsumeRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  return isStr(v['token']) && v['token'].length <= 256 ? null : 'token';
}

export function orgPrivacySubjectRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  if (v['email'] !== undefined) return v['user_id'] === undefined && v['tenant_id'] === undefined && isEmail(v['email']) ? null : 'email';
  if (!isUuid(v['user_id'])) return 'user_id';
  return isUuid(v['tenant_id']) ? null : 'tenant_id';
}

export function orgPrivacyDependenciesRequestProblem(v: unknown): string | null {
  if (!isObj(v) || !isRequestId(v['request_id'])) return 'request_id';
  if (!isUuid(v['user_id'])) return 'user_id';
  return isUuid(v['tenant_id']) ? null : 'tenant_id';
}

export function orgPrivacyRetireAccountRequestProblem(v: unknown): string | null {
  const r = orgPrivacyRefRequestProblem(v);
  if (r !== null) return r;
  const o = v as Obj;
  if (o['step'] === 'deactivate') return o['idp_retirement'] === undefined ? null : 'idp_retirement';
  if (o['step'] === 'complete') return oneOf(ORG_PRIVACY_IDP_RETIREMENTS)(o['idp_retirement']) ? null : 'idp_retirement';
  return 'step';
}

// ── answer checks ─────────────────────────────────────────────────────────────────────────────────

export function isOrgPrivacyRequestV1(v: unknown): v is OrgPrivacyRequestV1 {
  return (
    isObj(v) &&
    isUuid(v['id']) &&
    isStr(v['reference']) &&
    isProduct(v['product']) &&
    isType(v['request_type']) &&
    isKind(v['subject_kind']) &&
    isChannel(v['channel']) &&
    isOrgPrivacyStatus(v['status']) &&
    isStr(v['status_label']) &&
    isNStr(v['subject_user_id']) &&
    isNStr(v['subject_tenant_id']) &&
    isNStr(v['referred_tenant_id']) &&
    isBool(v['contact_present']) &&
    isIso(v['due_at']) &&
    isNStr(v['assigned_operator_id']) &&
    isNObj(v['inventory']) &&
    isNObj(v['completion_evidence']) &&
    isNStr(v['outcome_code']) &&
    isNStr(v['outcome_text']) &&
    isNStr(v['identity_validated_at']) &&
    isNStr(v['completed_at']) &&
    isIso(v['created_at']) &&
    isIso(v['updated_at'])
  );
}
const isFound = (v: unknown): v is OrgPrivacyFoundV1 => isObj(v) && (v['request'] === null || isOrgPrivacyRequestV1(v['request']));
const isList = (v: unknown): v is OrgPrivacyRequestListV1 => isObj(v) && Array.isArray(v['items']) && v['items'].every(isOrgPrivacyRequestV1);
const isEvent = (v: unknown): v is OrgPrivacyEventV1 =>
  isObj(v) && isStr(v['id']) && isStr(v['event_type']) && isNStr(v['from_status']) && isNStr(v['to_status']) && isStr(v['actor_type']) && isNStr(v['actor_id']) && isObj(v['payload']) && isIso(v['created_at']);
const isEvents = (v: unknown): v is OrgPrivacyEventsV1 => isObj(v) && isStr(v['id']) && Array.isArray(v['events']) && v['events'].every(isEvent);
const isRecorded = (v: unknown): v is OrgPrivacyEventRecordedV1 => isObj(v) && isStr(v['id']) && v['recorded'] === true;
const isAttempts = (v: unknown): v is OrgPrivacyExecutionAttemptsV1 =>
  isObj(v) && Array.isArray(v['items']) && v['items'].every((i) => isObj(i) && isStr(i['id']) && isInt(i['attempts']) && isNStr(i['last_failure_at']) && isNStr(i['last_error']));
const isContact = (v: unknown): v is OrgPrivacyContactV1 => isObj(v) && isStr(v['id']) && isNStr(v['contact_email']);
const isAvailability = (v: unknown): v is OrgPrivacyAvailabilityV1 => isObj(v) && isBool(v['email_key']);
const isCount = (v: unknown): v is OrgPrivacyProofCountV1 => isObj(v) && isInt(v['count']);
const isIssued = (v: unknown): v is OrgPrivacyProofIssuedV1 => isObj(v) && isStr(v['token']) && isStr(v['proof_id']) && isIso(v['expires_at']);
const isConsumed = (v: unknown): v is OrgPrivacyProofConsumedV1 =>
  isObj(v) &&
  ((v['kind'] === 'fresh' && isStr(v['proof_id']) && isStr(v['email']) && isType(v['request_type']) && isProduct(v['product'])) ||
    (v['kind'] === 'repeat' && isStr(v['request_id'])) ||
    v['kind'] === 'none');
export function isOrgPrivacySubjectV1(v: unknown): v is OrgPrivacySubjectV1 {
  return (
    isObj(v) &&
    isStr(v['user_id']) &&
    isStr(v['tenant_id']) &&
    isStr(v['email']) &&
    isBool(v['user_active']) &&
    isStr(v['tenant_kind']) &&
    isStr(v['tenant_status']) &&
    isBool(v['legal_hold']) &&
    isNStr(v['membership_id']) &&
    isBool(v['membership_active']) &&
    isStrArr(v['role_keys']) &&
    isBool(v['is_owner'])
  );
}
const isSubjectFound = (v: unknown): v is OrgPrivacySubjectFoundV1 => isObj(v) && (v['subject'] === null || isOrgPrivacySubjectV1(v['subject']));
const isDependencies = (v: unknown): v is OrgPrivacyDependenciesV1 =>
  isObj(v) &&
  isStr(v['user_id']) &&
  isStr(v['tenant_id']) &&
  isStrArr(v['a_other_products']) &&
  isInt(v['b_other_memberships']) &&
  isInt(v['c_shared_identity_users']) &&
  isStrArr(v['d_platform_roles']) &&
  isBool(v['tenant_legal_hold']) &&
  isNStr(v['cognito_sub']);
const isClosed = (v: unknown): v is OrgPrivacyTenantClosedV1 => isObj(v) && isStr(v['id']) && isBool(v['tenant_closed']);
const isRetired = (v: unknown): v is OrgPrivacyAccountRetiredV1 =>
  isObj(v) &&
  isStr(v['id']) &&
  ((v['step'] === 'deactivate' && isInt(v['memberships_deactivated']) && isInt(v['users_deactivated'])) ||
    (v['step'] === 'complete' &&
      isInt(v['email_tombstoned']) &&
      isInt(v['external_identities_removed']) &&
      isInt(v['external_identity_idps_removed']) &&
      isInt(v['pending_links_removed'])));

export const ORG_PRIVACY_ANSWER_CHECKS = {
  request: isOrgPrivacyRequestV1,
  found: isFound,
  list: isList,
  events: isEvents,
  recorded: isRecorded,
  attempts: isAttempts,
  contact: isContact,
  availability: isAvailability,
  count: isCount,
  issued: isIssued,
  consumed: isConsumed,
  subject: isSubjectFound,
  dependencies: isDependencies,
  closed: isClosed,
  retired: isRetired,
} as const;

// ── request builders (the client and the Pact consumers use these) ────────────────────────────────

export function buildOrgPrivacyPost(input: { baseUrl: string; path: string; body: object; caller: OrgS2sProductCaller; secret: string; nowSec: number }): OrgCommandSignedPost {
  return buildOrgCommandRequest(input);
}

export function buildOrgPrivacyAvailabilityGet(input: { baseUrl: string; caller: OrgS2sProductCaller; secret: string; nowSec: number }): {
  url: string;
  method: 'GET';
  headers: Record<string, string>;
} {
  const url = `${input.baseUrl.replace(/\/+$/, '')}${ORG_PRIVACY_AVAILABILITY_PATH}`;
  const signed = signOrgServiceRequest({ method: 'GET', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

// ── the HTTP client ───────────────────────────────────────────────────────────────────────────────

export interface OrgPrivacyRequestsClientOptions {
  caller: OrgS2sProductCaller;
  fetchFn?: OrgCommandFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  unavailable?: (reason: string, requestId: string) => Error;
  refused?: (refusal: OrgCommandRefusal, requestId: string) => Error;
  onFailure?: (what: string, reason: string) => void;
}

/** The callers' OrgPrivacyRequests: every operation is one signed call to org-service. Never retried. */
export class OrgPrivacyRequestsHttpClient implements OrgPrivacyRequests {
  private readonly fetchFn: OrgCommandFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: OrgPrivacyRequestsClientOptions) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? ORG_COMMANDS_TIMEOUT_MS;
  }

  create(req: OrgPrivacyCreateRequestV1) {
    return this.call(ORG_PRIVACY_CREATE_PATH, req, isOrgPrivacyRequestV1);
  }
  transition(req: OrgPrivacyTransitionRequestV1) {
    return this.call(ORG_PRIVACY_TRANSITION_PATH, req, (v): v is OrgPrivacyRequestV1 => isOrgPrivacyRequestV1(v) && v.id === req.id);
  }
  recordEvent(req: OrgPrivacyEventRequestV1) {
    return this.call(ORG_PRIVACY_EVENT_PATH, req, (v): v is OrgPrivacyEventRecordedV1 => isRecorded(v) && v.id === req.id);
  }
  assign(req: OrgPrivacyAssignRequestV1) {
    return this.call(ORG_PRIVACY_ASSIGN_PATH, req, (v): v is OrgPrivacyRequestV1 => isOrgPrivacyRequestV1(v) && v.id === req.id);
  }
  find(req: OrgPrivacyFindRequestV1) {
    return this.call(ORG_PRIVACY_FIND_PATH, req, isFound);
  }
  list(req: OrgPrivacyListRequestV1) {
    return this.call(ORG_PRIVACY_LIST_PATH, req, isList);
  }
  events(req: OrgPrivacyRequestRefV1) {
    return this.call(ORG_PRIVACY_EVENTS_PATH, req, (v): v is OrgPrivacyEventsV1 => isEvents(v) && v.id === req.id);
  }
  executionAttempts(req: OrgPrivacyAttemptsRequestV1) {
    return this.call(ORG_PRIVACY_ATTEMPTS_PATH, req, isAttempts);
  }
  contact(req: OrgPrivacyRequestRefV1) {
    return this.call(ORG_PRIVACY_CONTACT_PATH, req, (v): v is OrgPrivacyContactV1 => isContact(v) && v.id === req.id);
  }
  async availability(requestId = 'unknown'): Promise<OrgPrivacyAvailabilityV1> {
    const what = 'privacy availability';
    const signed = buildOrgPrivacyAvailabilityGet({ baseUrl: this.baseUrl(), caller: this.options.caller, secret: this.secret(requestId, what), nowSec: nowSec() });
    const body = await this.send(signed, requestId, what);
    if (!isAvailability(body)) throw this.fail(what, 'org_malformed', requestId);
    return body;
  }
  proofCount(req: OrgPrivacyProofCountRequestV1) {
    return this.call(ORG_PRIVACY_PROOF_COUNT_PATH, req, isCount);
  }
  issueProof(req: OrgPrivacyProofIssueRequestV1) {
    return this.call(ORG_PRIVACY_PROOF_ISSUE_PATH, req, isIssued);
  }
  consumeProof(req: OrgPrivacyProofConsumeRequestV1) {
    return this.call(ORG_PRIVACY_PROOF_CONSUME_PATH, req, isConsumed);
  }
  subject(req: OrgPrivacySubjectRequestV1) {
    return this.call(ORG_PRIVACY_SUBJECT_PATH, req, isSubjectFound);
  }
  dependencies(req: OrgPrivacyDependenciesRequestV1) {
    return this.call(ORG_PRIVACY_DEPENDENCIES_PATH, req, (v): v is OrgPrivacyDependenciesV1 => isDependencies(v) && v.user_id === req.user_id && v.tenant_id === req.tenant_id);
  }
  closeTenant(req: OrgPrivacyRequestRefV1) {
    return this.call(ORG_PRIVACY_CLOSE_TENANT_PATH, req, (v): v is OrgPrivacyTenantClosedV1 => isClosed(v) && v.id === req.id);
  }
  retireAccount(req: OrgPrivacyRetireAccountRequestV1) {
    return this.call(ORG_PRIVACY_RETIRE_ACCOUNT_PATH, req, (v): v is OrgPrivacyAccountRetiredV1 => isRetired(v) && v.id === req.id && v.step === req.step);
  }

  // ── transport ──

  private async call<T>(path: string, req: Cmd & object, check: (v: unknown) => v is T): Promise<T> {
    const what = `privacy ${path.slice(P.length + 1)}`;
    const signed = buildOrgPrivacyPost({ baseUrl: this.baseUrl(), path, body: req, caller: this.options.caller, secret: this.secret(req.request_id, what), nowSec: nowSec() });
    const body = await this.send(signed, req.request_id, what);
    if (!check(body)) throw this.fail(what, 'org_malformed', req.request_id);
    return body;
  }

  private baseUrl(): string {
    return this.env['ORG_SERVICE_URL'] ?? 'http://org-service:3005';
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

  private async send(req: { url: string; method: string; headers: Record<string, string>; body?: string }, requestId: string, what: string): Promise<unknown> {
    let res: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      res = await this.fetchFn(req.url, { method: req.method, headers: req.headers, ...(req.body !== undefined ? { body: req.body } : {}), signal: AbortSignal.timeout(this.timeoutMs) });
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
