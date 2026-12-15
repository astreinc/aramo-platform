import { Inject, Injectable, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  PRIVACY_STATUS_LABEL,
  TENANT_OWNER_ROLE_KEY,
  normalizePrivacyReference,
  privacyEmailKeyAvailable,
  type PrivacyRequestStatus,
  isRetiredEmailTombstone,
} from '@aramo/identity-contracts';
import {
  ORG_PRIVACY_CALLER_EVENTS,
  ORG_PRIVACY_SIGN_DATA_DELETED,
  type OrgPrivacyAccountRetiredV1,
  type OrgPrivacyActorV1,
  type OrgPrivacyAssignRequestV1,
  type OrgPrivacyAttemptsRequestV1,
  type OrgPrivacyAvailabilityV1,
  type OrgPrivacyContactV1,
  type OrgPrivacyCreateRequestV1,
  type OrgPrivacyDependenciesRequestV1,
  type OrgPrivacyDependenciesV1,
  type OrgPrivacyEventRecordedV1,
  type OrgPrivacyEventRequestV1,
  type OrgPrivacyEventsV1,
  type OrgPrivacyExecutionAttemptsV1,
  type OrgPrivacyFindRequestV1,
  type OrgPrivacyFoundV1,
  type OrgPrivacyListRequestV1,
  type OrgPrivacyProofConsumedV1,
  type OrgPrivacyProofConsumeRequestV1,
  type OrgPrivacyProofCountRequestV1,
  type OrgPrivacyProofCountV1,
  type OrgPrivacyProofIssuedV1,
  type OrgPrivacyProofIssueRequestV1,
  type OrgPrivacyRequestListV1,
  type OrgPrivacyRequestRefV1,
  type OrgPrivacyRequestV1,
  type OrgPrivacyRetireAccountRequestV1,
  type OrgPrivacySubjectFoundV1,
  type OrgPrivacySubjectRequestV1,
  type OrgPrivacyTenantClosedV1,
  type OrgPrivacyTransitionRequestV1,
} from '@aramo/org-connections';

import { TenantEntitlementReader } from '../tenant-entitlement-reader.service.js';
import { TenantService } from '../tenant.service.js';

import { PrivacyRequestService, type PrivacyActor, type PrivacyRequestRecord } from './privacy-request.service.js';
import { PrivacySubjectService, type PrivacySubjectContext } from './privacy-subject.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-8 + PO ruling H1 (2026-12-15) — the
// org-service side of the privacy-request contracts (@aramo/org-connections privacy-requests-contract).
// org-service owns the privacy-request records and the privacy subject; the products (Aramo Sign) and
// the privacy-team console (platform-admin) call these commands with their VERIFIED caller. Each
// command enforces the per-caller policy (ORG_PRIVACY_CALLER_POLICY_V1 below) before it reaches the
// unchanged record service (PrivacyRequestService) and subject service (PrivacySubjectService).
//
// Account retirement (H1): org-service orchestrates the identity side after Sign reported that its own
// data is deleted (the SIGN_DATA_DELETED event since the request entered EXECUTING):
//   close-tenant              the Personal tenant OFFBOARDING → CLOSED ((a) must be clear);
//   retire-account deactivate membership + user deactivated ((a)–(d) re-checked here: no other product,
//                             membership, shared sign-in identity or platform role);
//   [Sign retires the Cognito user — the pool key and its IAM grant are Sign's (typed divergence)]
//   retire-account complete   User.email tombstoned (principal version bumped), then the user's sign-in
//                             links removed by auth-service (POST /internal/auth/sign-in-links/remove).
// Every step is idempotent and re-validated on each call; a failure (auth-service unreachable included)
// answers an error, the request stays EXECUTING, and Sign's worker retries — the next call resumes.

/** The sign-in link operations org-service needs from auth-service (bound to AuthSignInLinksHttpClient, caller org). */
export const PRIVACY_SIGN_IN_LINKS = 'PRIVACY_SIGN_IN_LINKS';
export interface PrivacySignInLinks {
  removeForUser(req: { user_id: string; request_id: string }): Promise<{ user_id: string; external_identities: number; external_identity_idps: number; pending_links: number }>;
  facts(req: { user_id: string; emails: string[]; request_id: string }): Promise<{ user_id: string; cognito_sub: string | null; links: number; shared_identity_users: number }>;
}

export type OrgPrivacyCaller = 'sign' | 'platform';

/**
 * ORG_PRIVACY_CALLER_POLICY_V1 — what each caller may do.
 *   sign      actors SUBJECT / SYSTEM; creates IN_APP (subject named, no contact) or WEB (from a consumed,
 *             unlinked email proof); moves its own flow only: IDENTITY_VALIDATED, DATA_INVENTORY,
 *             REFERRED_TO_ORGANIZATION, EXECUTING (a self-service IN_APP account-holder request only),
 *             COMPLETED (from EXECUTING only); lists by subject / open-for-subject / executing.
 *   platform  actor OPERATOR (named); creates OPERATOR requests (contact email); any legal transition
 *             (the console's own rules stay in platform-admin); lists the queue.
 *   Events: ORG_PRIVACY_CALLER_EVENTS.
 */
const SIGN_TRANSITIONS: ReadonlySet<PrivacyRequestStatus> = new Set(['IDENTITY_VALIDATED', 'DATA_INVENTORY', 'REFERRED_TO_ORGANIZATION', 'EXECUTING', 'COMPLETED']);
const SIGN_ONLY_CAPABILITIES: ReadonlySet<string> = new Set(['core', 'sign']);
const PRIVACY_DELETION_REASON = 'privacy_deletion';

function forbidden(requestId: string, reason: string): AramoError {
  return new AramoError('INSUFFICIENT_PERMISSIONS', 'This caller may not make this privacy change', 403, { requestId, details: { reason } });
}
function conflict(requestId: string, message: string, reason: string, details: Record<string, unknown> = {}): AramoError {
  return new AramoError('IDEMPOTENCY_KEY_CONFLICT', message, 409, { requestId, details: { reason, ...details } });
}
function notFound(requestId: string, reason = 'privacy_request_not_found'): AramoError {
  return new AramoError('NOT_FOUND', 'Privacy request not found', 404, { requestId, details: { reason } });
}
function invalid(requestId: string, field: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `${field} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${field}`, field } });
}

/** The wire shape (dates ISO; the contact never leaves — only whether one is stored). */
export function orgPrivacyWire(r: PrivacyRequestRecord): OrgPrivacyRequestV1 {
  return {
    id: r.id,
    reference: r.reference,
    product: r.product,
    request_type: r.request_type,
    subject_kind: r.subject_kind,
    channel: r.channel,
    status: r.status,
    status_label: PRIVACY_STATUS_LABEL[r.status],
    subject_user_id: r.subject_user_id,
    subject_tenant_id: r.subject_tenant_id,
    referred_tenant_id: r.referred_tenant_id,
    contact_present: r.contact_email_ciphertext !== null,
    due_at: r.due_at.toISOString(),
    assigned_operator_id: r.assigned_operator_id,
    inventory: r.inventory,
    completion_evidence: r.completion_evidence,
    outcome_code: r.outcome_code,
    outcome_text: r.outcome_text,
    identity_validated_at: r.identity_validated_at?.toISOString() ?? null,
    completed_at: r.completed_at?.toISOString() ?? null,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}

@Injectable()
export class OrgPrivacyService {
  constructor(
    private readonly requests: PrivacyRequestService,
    private readonly subjects: PrivacySubjectService,
    private readonly tenants: TenantService,
    private readonly entitlements: TenantEntitlementReader,
    @Optional() @Inject(PRIVACY_SIGN_IN_LINKS) private readonly links?: PrivacySignInLinks,
  ) {}

  // ── policy ──

  private actor(caller: OrgPrivacyCaller, a: OrgPrivacyActorV1, requestId: string): PrivacyActor {
    if (caller === 'sign' && (a.actor_type === 'SUBJECT' || a.actor_type === 'SYSTEM')) return a;
    if (caller === 'platform' && a.actor_type === 'OPERATOR' && a.actor_id !== null) return a;
    throw forbidden(requestId, 'privacy_actor_not_allowed');
  }

  private async must(id: string, requestId: string): Promise<PrivacyRequestRecord> {
    const r = await this.requests.findById(id);
    if (r === null) throw notFound(requestId);
    return r;
  }

  // ── records ──

  async create(caller: OrgPrivacyCaller, req: OrgPrivacyCreateRequestV1): Promise<OrgPrivacyRequestV1> {
    const rid = req.request_id;
    const actor = this.actor(caller, req.actor, rid);
    const base = { product: req.product, request_type: req.request_type, subject_kind: req.subject_kind, channel: req.channel, actor, ...(req.payload !== undefined ? { payload: req.payload } : {}) };
    if (caller === 'platform') {
      if (req.channel !== 'OPERATOR' || req.email_proof_id != null) throw forbidden(rid, 'privacy_channel_not_allowed');
      if (req.contact_email == null) throw invalid(rid, 'contact_email');
      if (!privacyEmailKeyAvailable()) throw unavailable(rid);
      return orgPrivacyWire(await this.requests.create({ ...base, contact_email: req.contact_email }));
    }
    if (req.contact_email != null) throw forbidden(rid, 'privacy_contact_not_allowed');
    if (req.channel === 'IN_APP') {
      if (req.email_proof_id != null) throw invalid(rid, 'email_proof_id');
      if (req.subject_user_id == null || req.subject_tenant_id == null) throw invalid(rid, 'subject_user_id');
      return orgPrivacyWire(await this.requests.create({ ...base, subject_user_id: req.subject_user_id, subject_tenant_id: req.subject_tenant_id }));
    }
    if (req.channel !== 'WEB') throw forbidden(rid, 'privacy_channel_not_allowed');
    if (req.email_proof_id == null) throw invalid(rid, 'email_proof_id');
    if (req.subject_user_id != null || req.subject_tenant_id != null) throw invalid(rid, 'subject_user_id');
    // The protected contact is copied from the consumed proof — the email never travels in this command.
    const proof = await this.requests.findEmailProof(req.email_proof_id);
    if (proof === null || proof.consumed_at === null || proof.request_id !== null || proof.product !== req.product || proof.request_type !== req.request_type) {
      throw conflict(rid, 'The email proof cannot start this request', 'privacy_proof_unusable');
    }
    const r = await this.requests.create({ ...base, contact_protected: { hash: proof.email_hash, ciphertext: proof.email_ciphertext } });
    await this.requests.linkProof(proof.id, r.id);
    return orgPrivacyWire(r);
  }

  async transition(caller: OrgPrivacyCaller, req: OrgPrivacyTransitionRequestV1): Promise<OrgPrivacyRequestV1> {
    const rid = req.request_id;
    const actor = this.actor(caller, req.actor, rid);
    let from = req.from as PrivacyRequestStatus[] | undefined;
    if (caller === 'sign') {
      const cur = await this.must(req.id, rid);
      if (cur.product !== 'SIGN' || !SIGN_TRANSITIONS.has(req.to)) throw forbidden(rid, 'privacy_transition_not_allowed');
      if (req.to === 'EXECUTING' && !(cur.channel === 'IN_APP' && cur.subject_kind === 'ACCOUNT_HOLDER' && cur.request_type === 'DELETION')) {
        throw forbidden(rid, 'privacy_self_service_execution_not_allowed');
      }
      if (req.to === 'COMPLETED') from = ['EXECUTING'];
    }
    const r = await this.requests.transition(req.id, req.to, actor, {
      requestId: rid,
      ...(req.patch !== undefined ? { patch: req.patch } : {}),
      ...(req.payload !== undefined ? { payload: req.payload } : {}),
      ...(from !== undefined ? { from } : {}),
    });
    return orgPrivacyWire(r);
  }

  async recordEvent(caller: OrgPrivacyCaller, req: OrgPrivacyEventRequestV1): Promise<OrgPrivacyEventRecordedV1> {
    const actor = this.actor(caller, req.actor, req.request_id);
    if (!ORG_PRIVACY_CALLER_EVENTS[caller].includes(req.event_type)) throw forbidden(req.request_id, 'privacy_event_not_allowed');
    await this.requests.recordEvent(req.id, req.event_type, actor, req.payload ?? {}, new Date(), { touch: req.touch === true });
    return { id: req.id, recorded: true };
  }

  async assign(caller: OrgPrivacyCaller, req: OrgPrivacyAssignRequestV1): Promise<OrgPrivacyRequestV1> {
    const actor = this.actor(caller, req.actor, req.request_id);
    return orgPrivacyWire(await this.requests.assign(req.id, req.operator_id, actor, req.request_id));
  }

  async find(_caller: OrgPrivacyCaller, req: OrgPrivacyFindRequestV1): Promise<OrgPrivacyFoundV1> {
    if (req.id !== undefined) {
      const r = await this.requests.findById(req.id);
      return { request: r === null ? null : orgPrivacyWire(r) };
    }
    const ref = normalizePrivacyReference(req.reference);
    if (ref === null) return { request: null };
    const r = await this.requests.findByReference(ref);
    if (r === null) return { request: null };
    // The web status lookup: the reference AND the email (keyed-hash match); a mismatch answers nothing.
    if (req.contact_email !== undefined && !this.requests.contactMatches(r, req.contact_email)) return { request: null };
    return { request: orgPrivacyWire(r) };
  }

  async list(caller: OrgPrivacyCaller, req: OrgPrivacyListRequestV1): Promise<OrgPrivacyRequestListV1> {
    const rid = req.request_id;
    if (caller === 'sign') {
      if (req.by === 'subject') return { items: (await this.requests.listForSubject(req.subject_user_id, req.subject_tenant_id, req.limit ?? 20)).map(orgPrivacyWire) };
      if (req.by === 'open_for_subject') {
        const r = await this.requests.findOpenForSubject(req.subject_user_id, req.subject_tenant_id, req.request_type);
        return { items: r === null ? [] : [orgPrivacyWire(r)] };
      }
      if (req.by === 'executing') return { items: (await this.requests.listExecuting(req.product, req.limit ?? 20)).map(orgPrivacyWire) };
      throw forbidden(rid, 'privacy_list_not_allowed');
    }
    if (req.by !== 'queue') throw forbidden(rid, 'privacy_list_not_allowed');
    const rows = await this.requests.listQueue({
      ...(req.status !== undefined ? { status: req.status } : {}),
      ...(req.request_type !== undefined ? { request_type: req.request_type } : {}),
      ...(req.include_closed !== undefined ? { include_closed: req.include_closed } : {}),
      ...(req.limit !== undefined ? { limit: req.limit } : {}),
      ...(req.channel !== undefined ? { channel: req.channel } : {}),
      ...(req.subject_kind !== undefined ? { subject_kind: req.subject_kind } : {}),
      ...(req.assigned_operator_id !== undefined ? { assigned_operator_id: req.assigned_operator_id } : {}),
      ...(req.overdue !== undefined ? { overdue: req.overdue } : {}),
      ...(req.reference !== undefined ? { reference: req.reference } : {}),
    });
    return { items: rows.map(orgPrivacyWire) };
  }

  async events(req: OrgPrivacyRequestRefV1): Promise<OrgPrivacyEventsV1> {
    await this.must(req.id, req.request_id);
    const events = await this.requests.events(req.id);
    return { id: req.id, events: events.map((e) => ({ ...e, created_at: e.created_at.toISOString() })) };
  }

  async executionAttempts(req: OrgPrivacyAttemptsRequestV1): Promise<OrgPrivacyExecutionAttemptsV1> {
    const m = await this.requests.executionAttempts(req.ids);
    return { items: [...m.entries()].map(([id, a]) => ({ id, attempts: a.attempts, last_failure_at: a.last_failure_at?.toISOString() ?? null, last_error: a.last_error })) };
  }

  async contact(req: OrgPrivacyRequestRefV1): Promise<OrgPrivacyContactV1> {
    const r = await this.must(req.id, req.request_id);
    return { id: r.id, contact_email: this.requests.contactEmail(r) };
  }

  availability(): OrgPrivacyAvailabilityV1 {
    return { email_key: privacyEmailKeyAvailable() };
  }

  // ── web email-ownership proofs (sign) ──

  async proofCount(req: OrgPrivacyProofCountRequestV1): Promise<OrgPrivacyProofCountV1> {
    if (!privacyEmailKeyAvailable()) throw unavailable(req.request_id);
    return { count: await this.requests.proofCountSince(req.email, new Date(req.since)) };
  }

  async issueProof(req: OrgPrivacyProofIssueRequestV1): Promise<OrgPrivacyProofIssuedV1> {
    if (!privacyEmailKeyAvailable()) throw unavailable(req.request_id);
    const p = await this.requests.issueEmailProof({ email: req.email, request_type: req.request_type, product: req.product });
    return { token: p.token, proof_id: p.proof_id, expires_at: p.expires_at.toISOString() };
  }

  async consumeProof(req: OrgPrivacyProofConsumeRequestV1): Promise<OrgPrivacyProofConsumedV1> {
    if (!privacyEmailKeyAvailable()) return { kind: 'none' };
    const p = await this.requests.consumeEmailProof(req.token);
    if (p === null) return { kind: 'none' };
    if (p.kind === 'repeat') return p;
    return { kind: 'fresh', proof_id: p.proof_id, email: p.email, request_type: p.request_type, product: p.product };
  }

  // ── the subject ──

  /**
   * { user_id, tenant_id }: the subject in its tenant. { email }: the account whose sign-in email it is,
   * in ANY tenant (the web request and the operator inventory start from an email only) — typed
   * divergence D7B-S3B-DV-1: a cross-tenant lookup, limited by the route's caller list (sign, platform)
   * to the privacy flows; the answer is the privacy context only.
   */
  async subject(req: OrgPrivacySubjectRequestV1): Promise<OrgPrivacySubjectFoundV1> {
    let user_id = req.user_id;
    let tenant_id = req.tenant_id;
    if (req.email !== undefined) {
      const account = await this.subjects.findAccountByEmail(req.email);
      if (account === null) return { subject: null };
      user_id = account.user_id;
      tenant_id = account.tenant_id;
    }
    if (user_id === undefined || tenant_id === undefined) throw invalid(req.request_id, 'user_id');
    return { subject: await this.subjects.context(user_id, tenant_id) };
  }

  /** The organization's part of the M-A8 §3.2 inspection: (a) (b) (c via auth-service) (d) + the tenant hold. */
  async dependencies(req: OrgPrivacyDependenciesRequestV1): Promise<OrgPrivacyDependenciesV1> {
    const { user_id, tenant_id } = req;
    const f = await this.subjects.dependencyFacts(user_id, tenant_id);
    if (f === null) throw notFound(req.request_id, 'privacy_subject_not_in_tenant');
    const caps = await this.entitlements.getCapabilities(tenant_id);
    const a_other_products = [...caps].filter((c) => !SIGN_ONLY_CAPABILITIES.has(c)).sort();
    const facts = await this.signInLinks(req.request_id).facts({ user_id, emails: [f.email.trim().toLowerCase()], request_id: req.request_id });
    return {
      user_id,
      tenant_id,
      a_other_products,
      b_other_memberships: f.b_other_memberships,
      c_shared_identity_users: facts.shared_identity_users,
      d_platform_roles: f.d_platform_roles,
      tenant_legal_hold: f.legal_hold,
      cognito_sub: facts.cognito_sub,
    };
  }

  // ── account retirement (H1; sign) ──

  /** An EXECUTING Sign DELETION of a Personal account holder whose Sign data Sign reported deleted. */
  private async retirable(id: string, requestId: string): Promise<{ req: PrivacyRequestRecord; ctx: PrivacySubjectContext }> {
    const req = await this.must(id, requestId);
    if (req.product !== 'SIGN' || req.request_type !== 'DELETION') throw conflict(requestId, 'Only a Sign deletion retires an account', 'privacy_not_a_sign_deletion');
    if (req.status !== 'EXECUTING') throw conflict(requestId, 'The request is not executing', 'privacy_request_wrong_status', { status: req.status });
    if (req.subject_user_id === null || req.subject_tenant_id === null) throw conflict(requestId, 'No account subject', 'privacy_no_account_subject');
    const ctx = await this.subjects.context(req.subject_user_id, req.subject_tenant_id);
    if (ctx === null) throw conflict(requestId, 'The subject no longer belongs to the organization', 'privacy_subject_mismatch');
    if (!(ctx.tenant_kind === 'PERSONAL' && ctx.role_keys.includes(TENANT_OWNER_ROLE_KEY))) throw conflict(requestId, 'Only a Personal account holder is retired', 'privacy_not_account_holder');
    if (ctx.legal_hold) throw conflict(requestId, 'The organization is under legal hold', 'privacy_legal_hold');
    if (!(await this.signDataDeleted(req.id))) throw conflict(requestId, 'Sign has not reported its data deleted', 'privacy_sign_data_not_deleted');
    return { req, ctx };
  }

  /** SIGN_DATA_DELETED recorded since the request last entered EXECUTING. */
  private signDataDeleted(request_id: string): Promise<boolean> {
    return this.requests.eventSinceExecuting(request_id, ORG_PRIVACY_SIGN_DATA_DELETED);
  }

  async closeTenant(req: OrgPrivacyRequestRefV1): Promise<OrgPrivacyTenantClosedV1> {
    const { ctx } = await this.retirable(req.id, req.request_id);
    const caps = await this.entitlements.getCapabilities(ctx.tenant_id);
    if ([...caps].some((c) => !SIGN_ONLY_CAPABILITIES.has(c))) throw conflict(req.request_id, 'The tenant carries another product', 'privacy_tenant_has_other_product');
    if (ctx.tenant_status === 'CLOSED') return { id: req.id, tenant_closed: false };
    const base = { tenant_id: ctx.tenant_id, actor_id: ctx.user_id, actor_type: 'user' as const, source: 'privacy_deletion', reason_code: PRIVACY_DELETION_REASON, request_id: req.request_id };
    if (ctx.tenant_status === 'ACTIVE' || ctx.tenant_status === 'SUSPENDED') {
      await this.tenants.transitionTenantStatus({ ...base, to: 'OFFBOARDING', retention_policy_code: 'sign_privacy_deletion', close_at: new Date() });
    }
    const res = await this.tenants.transitionTenantStatus({ ...base, to: 'CLOSED' });
    return { id: req.id, tenant_closed: res.changed };
  }

  async retireAccount(req: OrgPrivacyRetireAccountRequestV1): Promise<OrgPrivacyAccountRetiredV1> {
    const { ctx } = await this.retirable(req.id, req.request_id);
    const tombstoned = isRetiredEmailTombstone(ctx.user_id, ctx.email);
    if (req.step === 'deactivate') {
      // Re-checked here, never trusted from the caller: no other product, membership, shared sign-in
      // identity or platform role. (e) the Cognito pool is checked by Sign, which holds the pool.
      if (!tombstoned) {
        const d = await this.dependencies({ request_id: req.request_id, user_id: ctx.user_id, tenant_id: ctx.tenant_id });
        if (d.a_other_products.length > 0 || d.b_other_memberships > 0 || d.c_shared_identity_users > 0 || d.d_platform_roles.length > 0) {
          throw conflict(req.request_id, 'The identity is still used elsewhere', 'privacy_identity_dependencies');
        }
      }
      const r = await this.subjects.retireAccountHolder(ctx.user_id, ctx.tenant_id);
      return { id: req.id, step: 'deactivate', ...r };
    }
    if (ctx.user_active) throw conflict(req.request_id, 'Deactivate the account first', 'privacy_subject_still_active');
    if (req.idp_retirement === 'already_retired' && !tombstoned) throw conflict(req.request_id, 'The account is not retired yet', 'privacy_not_already_retired');
    const t = await this.subjects.tombstoneRetiredEmail(ctx.user_id, ctx.tenant_id);
    const removed = await this.signInLinks(req.request_id).removeForUser({ user_id: ctx.user_id, request_id: req.request_id });
    return {
      id: req.id,
      step: 'complete',
      email_tombstoned: t.email_tombstoned,
      external_identities_removed: removed.external_identities,
      external_identity_idps_removed: removed.external_identity_idps,
      pending_links_removed: removed.pending_links,
    };
  }

  private signInLinks(requestId: string): PrivacySignInLinks {
    if (this.links === undefined) throw new AramoError('AUTH_SERVICE_UNAVAILABLE', 'The sign-in links could not be reached', 503, { requestId, details: { reason: 'not_configured' } });
    return this.links;
  }
}

function unavailable(requestId: string): AramoError {
  return new AramoError('ESIGN_SEND_UNAVAILABLE', 'PRIVACY_REQUEST_EMAIL_KEY is not configured', 503, { requestId, details: { reason: 'privacy_requests_unavailable' } });
}
