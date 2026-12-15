import { createHash, randomBytes, randomUUID } from 'node:crypto';

import {
  ORG_PRIVACY_CALLER_EVENTS,
  type OrgPrivacyEventV1,
  type OrgPrivacyRequests,
  type OrgPrivacyRequestV1,
  type OrgPrivacyStatus,
} from '@aramo/org-connections';

import { orgFakeRefusal, type InMemoryOrgService } from './org-contract-fake.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-8 (a), R-4, R-8.
//
// ORG_PRIVACY_REQUESTS (sign-service caller `sign`, platform-admin caller `platform`) over the shared contract
// fake's in-memory state. Records, events and email proofs live in `FakePrivacyStore` (one per fake: pass the
// same store to both callers' facades so a spec sees one queue). The org-service privacy specs cover the
// real rules (statuses, caller event lists, retirement); this keeps the record shape, the caller event list,
// the closed statuses and the subject / dependency / retirement facts derived from the fake's org state.

const CLOSED: readonly OrgPrivacyStatus[] = ['COMPLETED', 'DENIED_WITH_REASON', 'CANCELLED'];
const DUE_DAYS = 30;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export interface FakePrivacyRecord extends OrgPrivacyRequestV1 {
  contact_email: string | null;
  attempts: number;
  last_failure_at: string | null;
  last_error: string | null;
}

export class FakePrivacyStore {
  readonly requests = new Map<string, FakePrivacyRecord>();
  readonly events = new Map<string, OrgPrivacyEventV1[]>();
  /**
   * Email proofs by token digest. As org-service's proof row: `consumed` on first use, `request_id` the privacy
   * request the WEB create linked to it (a repeat answers that request; consumed but unlinked answers none).
   */
  readonly proofs = new Map<string, { proof_id: string; email: string; request_type: FakePrivacyRecord['request_type']; product: 'SIGN'; issued_at: Date; consumed: boolean; request_id: string | null }>();
  /** Whether the contact-email key is configured (availability). */
  emailKey = true;
  /** Retirement steps the consumer drove (the spec's oracle). */
  readonly retirements: Array<{ id: string; step: string; idp_retirement?: string }> = [];
  /**
   * A public reference in org-service's format (@aramo/identity-contracts newPrivacyReference, restated here: libs/common
   * cannot import it): PR- + three groups of four Crockford base32 symbols.
   */
  nextReference(): string {
    const bytes = randomBytes(12);
    let out = '';
    for (let i = 0; i < 12; i += 1) out += CROCKFORD[(bytes[i] ?? 0) % 32];
    return `PR-${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}`;
  }
}

const wire = (r: FakePrivacyRecord): OrgPrivacyRequestV1 => {
  const { contact_email, attempts: _a, last_failure_at: _f, last_error: _e, ...rest } = r;
  void _a;
  void _f;
  void _e;
  return { ...rest, contact_present: contact_email !== null };
};

/** ORG_PRIVACY_REQUESTS over the fake, as `caller`. */
export function fakeOrgPrivacyRequests(org: InMemoryOrgService, caller: 'sign' | 'platform', store: FakePrivacyStore): OrgPrivacyRequests {
  const get = (id: string, request_id: string): FakePrivacyRecord => {
    const r = store.requests.get(id);
    if (r === undefined) throw orgFakeRefusal('NOT_FOUND', 'The privacy request was not found', 404, { reason: 'privacy_request_not_found' }, request_id);
    return r;
  };
  const event = (id: string, e: Omit<OrgPrivacyEventV1, 'id' | 'created_at'>): void => {
    const list = store.events.get(id) ?? [];
    list.push({ id: randomUUID(), created_at: org.now().toISOString(), ...e });
    store.events.set(id, list);
  };
  const subjectOf = (user_id: string, tenant_id: string) => {
    const u = org.users.get(user_id);
    const t = org.tenants.get(tenant_id);
    if (u === undefined || t === undefined) return null;
    const m = org.memberships.find((x) => x.tenant_id === tenant_id && x.user_id === user_id && x.site_id === null);
    return {
      user_id,
      tenant_id,
      email: u.email,
      user_active: u.is_active,
      tenant_kind: t.kind,
      tenant_status: t.status,
      legal_hold: t.legal_hold,
      membership_id: m?.membership_id ?? null,
      membership_active: m?.is_active ?? false,
      role_keys: m === undefined ? [] : [...m.role_keys].sort(),
      is_owner: m?.role_keys.includes('tenant_owner') ?? false,
    };
  };
  return {
    create: async (req) => {
      org.calls.push({ port: 'privacy', method: 'create', args: { caller, ...req } });
      // A WEB request starts from a consumed, not-yet-linked email proof of the same product and type; org-service
      // copies the proof's protected contact and links the proof to the new request (the repeat answer).
      const proof = req.email_proof_id == null ? undefined : [...store.proofs.values()].find((p) => p.proof_id === req.email_proof_id);
      if (req.email_proof_id != null && (proof === undefined || !proof.consumed || proof.request_id !== null || proof.product !== req.product || proof.request_type !== req.request_type)) {
        throw orgFakeRefusal('IDEMPOTENCY_KEY_CONFLICT', 'The email proof cannot start this request', 409, { reason: 'privacy_proof_unusable' }, req.request_id);
      }
      const at = org.now();
      const r: FakePrivacyRecord = {
        id: randomUUID(),
        reference: store.nextReference(),
        product: req.product,
        request_type: req.request_type,
        subject_kind: req.subject_kind,
        channel: req.channel,
        status: 'RECEIVED',
        status_label: 'RECEIVED',
        subject_user_id: req.subject_user_id ?? null,
        subject_tenant_id: req.subject_tenant_id ?? null,
        referred_tenant_id: null,
        contact_present: false,
        contact_email: proof?.email ?? req.contact_email ?? null,
        due_at: new Date(at.getTime() + DUE_DAYS * 86_400_000).toISOString(),
        assigned_operator_id: null,
        inventory: null,
        completion_evidence: null,
        outcome_code: null,
        outcome_text: null,
        identity_validated_at: null,
        completed_at: null,
        created_at: at.toISOString(),
        updated_at: at.toISOString(),
        attempts: 0,
        last_failure_at: null,
        last_error: null,
      };
      store.requests.set(r.id, r);
      if (proof !== undefined) proof.request_id = r.id;
      event(r.id, { event_type: 'CREATED', from_status: null, to_status: 'RECEIVED', actor_type: req.actor.actor_type, actor_id: req.actor.actor_id, payload: req.payload ?? {} });
      return wire(r);
    },
    transition: async (req) => {
      org.calls.push({ port: 'privacy', method: 'transition', args: { caller, ...req } });
      const r = get(req.id, req.request_id);
      if (req.from !== undefined && !req.from.includes(r.status)) throw orgFakeRefusal('VALIDATION_ERROR', 'The privacy request is not in a state this change applies to', 409, { reason: 'illegal_transition', from: r.status, to: req.to }, req.request_id);
      if (CLOSED.includes(r.status)) throw orgFakeRefusal('VALIDATION_ERROR', 'The privacy request is closed', 409, { reason: 'request_closed' }, req.request_id);
      const from = r.status;
      const at = org.now().toISOString();
      Object.assign(r, req.patch ?? {});
      r.status = req.to;
      r.status_label = req.to;
      r.updated_at = at;
      if (req.to === 'IDENTITY_VALIDATED') r.identity_validated_at = at;
      if (CLOSED.includes(req.to)) r.completed_at = at;
      event(r.id, { event_type: 'STATUS_CHANGED', from_status: from, to_status: req.to, actor_type: req.actor.actor_type, actor_id: req.actor.actor_id, payload: req.payload ?? {} });
      return wire(r);
    },
    recordEvent: async (req) => {
      org.calls.push({ port: 'privacy', method: 'recordEvent', args: { caller, ...req } });
      if (!ORG_PRIVACY_CALLER_EVENTS[caller].includes(req.event_type)) throw orgFakeRefusal('VALIDATION_ERROR', 'This caller may not record this event', 400, { reason: 'event_not_allowed', field: 'event_type' }, req.request_id);
      const r = get(req.id, req.request_id);
      if (req.event_type === 'EXECUTION_FAILED') {
        r.attempts += 1;
        r.last_failure_at = org.now().toISOString();
        r.last_error = typeof req.payload?.['error'] === 'string' ? req.payload['error'] : null;
      }
      if (req.touch === true) r.updated_at = org.now().toISOString();
      event(r.id, { event_type: req.event_type, from_status: null, to_status: null, actor_type: req.actor.actor_type, actor_id: req.actor.actor_id, payload: req.payload ?? {} });
      return { id: r.id, recorded: true };
    },
    assign: async (req) => {
      org.calls.push({ port: 'privacy', method: 'assign', args: { caller, ...req } });
      const r = get(req.id, req.request_id);
      r.assigned_operator_id = req.operator_id;
      r.updated_at = org.now().toISOString();
      event(r.id, { event_type: 'ASSIGNED', from_status: null, to_status: null, actor_type: req.actor.actor_type, actor_id: req.actor.actor_id, payload: { operator_id: req.operator_id } });
      return wire(r);
    },
    find: async (req) => {
      org.calls.push({ port: 'privacy', method: 'find', args: { caller, ...req } });
      // As org-service's OrgPrivacyService.find: by id; else by the normalised reference, and when an email
      // is given it must match the request's contact (the web status lookup) or nothing is answered.
      if (req.id !== undefined) {
        const byId = store.requests.get(req.id);
        return { request: byId === undefined ? null : wire(byId) };
      }
      const ref = req.reference?.trim().toUpperCase();
      if (ref === undefined || ref.length === 0) return { request: null };
      const r = [...store.requests.values()].find((x) => x.reference === ref);
      if (r === undefined) return { request: null };
      const norm = (e: string | null | undefined): string | null => (e == null ? null : e.trim().toLowerCase());
      if (req.contact_email !== undefined && (norm(r.contact_email) === null || norm(r.contact_email) !== norm(req.contact_email))) return { request: null };
      return { request: wire(r) };
    },
    list: async (req) => {
      org.calls.push({ port: 'privacy', method: 'list', args: { caller, ...req } });
      let items = [...store.requests.values()];
      if (req.by === 'subject') items = items.filter((r) => r.subject_user_id === req.subject_user_id && r.subject_tenant_id === req.subject_tenant_id);
      else if (req.by === 'open_for_subject') items = items.filter((r) => r.subject_user_id === req.subject_user_id && r.subject_tenant_id === req.subject_tenant_id && r.request_type === req.request_type && !CLOSED.includes(r.status));
      else if (req.by === 'executing') items = items.filter((r) => r.product === req.product && r.status === 'EXECUTING');
      else {
        items = items.filter(
          (r) =>
            (req.status === undefined || r.status === req.status) &&
            (req.request_type === undefined || r.request_type === req.request_type) &&
            (req.include_closed === true || req.status !== undefined || !CLOSED.includes(r.status)) &&
            (req.channel === undefined || r.channel === req.channel) &&
            (req.subject_kind === undefined || r.subject_kind === req.subject_kind) &&
            (req.assigned_operator_id === undefined || r.assigned_operator_id === req.assigned_operator_id) &&
            (req.reference === undefined || r.reference === req.reference) &&
            (req.overdue !== true || new Date(r.due_at).getTime() < org.now().getTime()),
        );
      }
      items.sort((a, b) => a.created_at.localeCompare(b.created_at));
      const limit = 'limit' in req && typeof req.limit === 'number' ? req.limit : items.length;
      return { items: items.slice(0, limit).map(wire) };
    },
    events: async (req) => {
      org.calls.push({ port: 'privacy', method: 'events', args: { caller, ...req } });
      get(req.id, req.request_id);
      return { id: req.id, events: [...(store.events.get(req.id) ?? [])] };
    },
    executionAttempts: async (req) => {
      org.calls.push({ port: 'privacy', method: 'executionAttempts', args: { caller, ...req } });
      return {
        items: req.ids
          .map((id) => store.requests.get(id))
          .filter((r): r is FakePrivacyRecord => r !== undefined)
          .map((r) => ({ id: r.id, attempts: r.attempts, last_failure_at: r.last_failure_at, last_error: r.last_error })),
      };
    },
    contact: async (req) => {
      org.calls.push({ port: 'privacy', method: 'contact', args: { caller, ...req } });
      return { id: req.id, contact_email: get(req.id, req.request_id).contact_email };
    },
    availability: async () => ({ email_key: store.emailKey }),
    proofCount: async (req) => {
      org.calls.push({ port: 'privacy', method: 'proofCount', args: { caller, ...req } });
      const since = new Date(req.since).getTime();
      return { count: [...store.proofs.values()].filter((p) => p.email === req.email.toLowerCase() && p.issued_at.getTime() >= since).length };
    },
    issueProof: async (req) => {
      org.calls.push({ port: 'privacy', method: 'issueProof', args: { caller, ...req } });
      const token = randomUUID();
      const proof_id = randomUUID();
      store.proofs.set(createHash('sha256').update(token).digest('hex'), { proof_id, email: req.email.toLowerCase(), request_type: req.request_type, product: req.product, issued_at: org.now(), consumed: false, request_id: null });
      return { token, proof_id, expires_at: new Date(org.now().getTime() + 86_400_000).toISOString() };
    },
    consumeProof: async (req) => {
      org.calls.push({ port: 'privacy', method: 'consumeProof', args: { caller, ...req } });
      const p = store.proofs.get(createHash('sha256').update(req.token).digest('hex'));
      if (p === undefined) return { kind: 'none' };
      if (p.consumed) return p.request_id === null ? { kind: 'none' } : { kind: 'repeat', request_id: p.request_id };
      p.consumed = true;
      return { kind: 'fresh', proof_id: p.proof_id, email: p.email, request_type: p.request_type, product: p.product };
    },
    subject: async (req) => {
      org.calls.push({ port: 'privacy', method: 'subject', args: { caller, ...req } });
      let user_id = req.user_id;
      let tenant_id = req.tenant_id;
      if (user_id === undefined && req.email !== undefined) {
        const u = [...org.users.values()].find((x) => x.email.toLowerCase() === req.email?.toLowerCase());
        user_id = u?.user_id;
        tenant_id = tenant_id ?? u?.tenant_id;
      }
      if (user_id !== undefined && tenant_id === undefined) tenant_id = org.users.get(user_id)?.tenant_id;
      return { subject: user_id === undefined || tenant_id === undefined ? null : subjectOf(user_id, tenant_id) };
    },
    dependencies: async (req) => {
      org.calls.push({ port: 'privacy', method: 'dependencies', args: { caller, ...req } });
      const t = org.tenants.get(req.tenant_id);
      const others = org.memberships.filter((m) => m.user_id === req.user_id && m.tenant_id !== req.tenant_id && m.is_active);
      const u = org.users.get(req.user_id);
      return {
        user_id: req.user_id,
        tenant_id: req.tenant_id,
        a_other_products: [...(t?.capabilities ?? [])].filter((c) => c !== 'sign').sort(),
        b_other_memberships: others.length,
        c_shared_identity_users: 0,
        d_platform_roles: [],
        tenant_legal_hold: t?.legal_hold ?? false,
        cognito_sub: u?.cognito_sub ?? null,
      };
    },
    closeTenant: async (req) => {
      org.calls.push({ port: 'privacy', method: 'closeTenant', args: { caller, ...req } });
      const r = get(req.id, req.request_id);
      const t = r.subject_tenant_id === null ? undefined : org.tenants.get(r.subject_tenant_id);
      if (t === undefined || t.status === 'CLOSED') return { id: r.id, tenant_closed: false };
      t.status = 'CLOSED';
      t.is_active = false;
      t.closed_at = org.now();
      t.status_changed_at = t.closed_at;
      return { id: r.id, tenant_closed: true };
    },
    retireAccount: async (req) => {
      org.calls.push({ port: 'privacy', method: 'retireAccount', args: { caller, ...req } });
      const r = get(req.id, req.request_id);
      store.retirements.push({ id: r.id, step: req.step, ...(req.step === 'complete' ? { idp_retirement: req.idp_retirement } : {}) });
      const user_id = r.subject_user_id;
      if (req.step === 'deactivate') {
        let memberships_deactivated = 0;
        let users_deactivated = 0;
        const at = org.now();
        for (const m of org.memberships) {
          if (m.user_id === user_id && m.is_active) {
            m.is_active = false;
            m.deactivated_at = at;
            memberships_deactivated++;
          }
        }
        const u = user_id === null ? undefined : org.users.get(user_id);
        if (u !== undefined && u.is_active) {
          u.is_active = false;
          u.deactivated_at = at;
          users_deactivated = 1;
        }
        return { id: r.id, step: 'deactivate', memberships_deactivated, users_deactivated };
      }
      const u = user_id === null ? undefined : org.users.get(user_id);
      let email_tombstoned = 0;
      if (u !== undefined && !u.email.startsWith('retired+')) {
        u.email = `retired+${u.user_id}@invalid.aramo`;
        email_tombstoned = 1;
      }
      return { id: r.id, step: 'complete', email_tombstoned, external_identities_removed: 0, external_identity_idps_removed: 0, pending_links_removed: 0 };
    },
  };
}
