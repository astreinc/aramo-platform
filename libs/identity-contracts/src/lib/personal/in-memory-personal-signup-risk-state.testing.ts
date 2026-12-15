import type {
  SignPersonalRisk,
  SignPersonalRiskActionRequestV1,
  SignPersonalRiskRestrictRequestV1,
  SignPersonalRiskReviewStatesV1,
  SignPersonalRiskSeedRequestV1,
  SignPersonalRiskStateV1,
} from './personal-risk.contract.js';
import type { PersonalSignupRiskSeed, PersonalSignupRiskState } from './personal-signup.ports.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5 (S4b / S6) — TEST-ONLY. The Personal risk
// state is Sign's (sign-service's /internal/sign/personal-risk/*); a spec that exercises the signup store
// (org-service, libs/identity) binds PERSONAL_SIGNUP_RISK_STATE to this in-memory stand-in instead of a
// sign-service. The risk-state transitions themselves are proven where they live
// (libs/sign/src/tests/personal-risk-state.integration.spec.ts).

export type InMemoryRiskRow = PersonalSignupRiskSeed;

export class InMemoryPersonalSignupRiskState implements PersonalSignupRiskState {
  readonly states = new Map<string, InMemoryRiskRow>();

  /** The tenant's risk row as Sign would report it (no restriction / decision here), or null. */
  stateOf(tenant_id: string): (InMemoryRiskRow & { restricted_until: null; decided_by: null }) | null {
    const s = this.states.get(tenant_id);
    return s === undefined ? null : { ...s, restricted_until: null, decided_by: null };
  }

  /** Puts a tenant's row in a given state (what a Sign-side transition would leave behind). */
  set(tenant_id: string, patch: Partial<Omit<InMemoryRiskRow, 'tenant_id'>>): void {
    const base: InMemoryRiskRow = this.states.get(tenant_id) ?? {
      tenant_id,
      state: 'clear',
      step_up_required: false,
      phone_e164: null,
      phone_verified_at: null,
      reason: null,
      now: new Date(),
    };
    this.states.set(tenant_id, { ...base, ...patch, tenant_id });
  }

  async phoneHeldByTenant(phone_e164: string, except_tenant_id: string | null): Promise<boolean> {
    return [...this.states.values()].some((s) => s.phone_e164 === phone_e164 && s.tenant_id !== except_tenant_id);
  }

  async closedTenantIds(tenant_ids: readonly string[]): Promise<string[]> {
    return tenant_ids.filter((id) => this.states.get(id)?.state === 'closed');
  }

  async seed(input: PersonalSignupRiskSeed): Promise<void> {
    this.states.set(input.tenant_id, { ...input });
  }

  async reviewStates(limit: number): Promise<SignPersonalRiskReviewStatesV1> {
    const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());
    const items = [...this.states.values()]
      .filter((s) => s.state === 'review' || s.state === 'restricted')
      .slice(0, limit)
      .map((s) => ({
        tenant_id: s.tenant_id,
        state: s.state,
        step_up_required: s.step_up_required,
        review_pending: s.state === 'review',
        phone_verified_at: iso(s.phone_verified_at),
        restricted_until: null,
        reason: s.reason,
        decided_by: null,
        step_up_cleared_by: null,
        review_clears_phone_step: false,
        created_at: s.now.toISOString(),
        updated_at: s.now.toISOString(),
      }));
    return { items, phone_verification_available: false };
  }
}

/**
 * TEST-ONLY — sign-service's Personal risk contract (SignPersonalRisk), in memory, for a caller's spec
 * (platform-admin's operator console) that has no sign-service. It keeps the contract's shape and the
 * transitions a caller relies on (clear-review lifts the phone step only while SMS is unavailable; reinstate
 * only from restricted; close is final); the full rules are Sign's (libs/sign personal-risk-state spec).
 * `refuse` builds the error a Sign refusal surfaces as (the HTTP client passes it through).
 */
export class InMemorySignPersonalRisk implements SignPersonalRisk {
  readonly states = new Map<string, SignPersonalRiskStateV1>();
  /** Every action the caller made, in order (the audit events Sign would record). */
  readonly actions: { action: 'clear_review' | 'restrict' | 'reinstate' | 'close'; tenant_id: string; actor_id: string; reason: string | null }[] = [];

  constructor(private readonly options: { smsAvailable: () => boolean; refuse: (reason: string) => Error }) {}

  /** Seeds a tenant's row (what a Personal signup leaves). */
  put(tenant_id: string, patch: Partial<Omit<SignPersonalRiskStateV1, 'tenant_id'>> = {}): void {
    const at = new Date().toISOString();
    const row: SignPersonalRiskStateV1 = {
      tenant_id,
      state: 'clear',
      step_up_required: false,
      review_pending: false,
      phone_verified_at: null,
      restricted_until: null,
      reason: null,
      decided_by: null,
      step_up_cleared_by: null,
      review_clears_phone_step: false,
      created_at: at,
      updated_at: at,
      ...patch,
    };
    this.states.set(tenant_id, this.withDerived({ ...row, review_pending: patch.review_pending ?? row.state === 'review' }));
  }

  private withDerived(v: SignPersonalRiskStateV1): SignPersonalRiskStateV1 {
    return { ...v, review_clears_phone_step: v.step_up_required && v.phone_verified_at === null && !this.options.smsAvailable() };
  }

  private must(tenant_id: string): SignPersonalRiskStateV1 {
    const v = this.states.get(tenant_id);
    if (v === undefined) throw this.options.refuse('no_personal_risk_state');
    return this.withDerived(v);
  }

  private save(v: SignPersonalRiskStateV1): SignPersonalRiskStateV1 {
    const next = this.withDerived({ ...v, updated_at: new Date().toISOString() });
    this.states.set(v.tenant_id, next);
    return next;
  }

  async state(tenant_id: string): Promise<SignPersonalRiskStateV1 | null> {
    const v = this.states.get(tenant_id);
    return v === undefined ? null : this.withDerived(v);
  }

  async reviewStates(limit: number): Promise<SignPersonalRiskReviewStatesV1> {
    const items = [...this.states.values()].filter((s) => s.state === 'review' || s.state === 'restricted').slice(0, limit).map((s) => this.withDerived(s));
    return { items, phone_verification_available: this.options.smsAvailable() };
  }

  async clearReview(req: SignPersonalRiskActionRequestV1): Promise<SignPersonalRiskStateV1> {
    const v = this.must(req.tenant_id);
    if (!v.review_pending) throw this.options.refuse('illegal_risk_transition');
    const lift = v.review_clears_phone_step;
    this.actions.push({ action: 'clear_review', ...req });
    return this.save({
      ...v,
      state: v.state === 'review' ? 'clear' : v.state,
      review_pending: false,
      step_up_required: lift ? false : v.step_up_required,
      step_up_cleared_by: lift ? 'review' : v.step_up_cleared_by,
      decided_by: req.actor_id,
    });
  }

  async restrict(req: SignPersonalRiskRestrictRequestV1): Promise<SignPersonalRiskStateV1> {
    const v = this.must(req.tenant_id);
    this.actions.push({ action: 'restrict', tenant_id: req.tenant_id, actor_id: req.actor_id, reason: req.reason });
    if (v.state === 'closed') return v;
    return this.save({ ...v, state: 'restricted', review_pending: v.review_pending || v.state === 'review', restricted_until: req.until, reason: req.reason, decided_by: req.actor_id });
  }

  async reinstate(req: SignPersonalRiskActionRequestV1): Promise<SignPersonalRiskStateV1> {
    const v = this.must(req.tenant_id);
    if (v.state !== 'restricted') throw this.options.refuse('illegal_risk_transition');
    this.actions.push({ action: 'reinstate', ...req });
    return this.save({ ...v, state: v.review_pending ? 'review' : 'clear', restricted_until: null, decided_by: req.actor_id });
  }

  async close(req: SignPersonalRiskActionRequestV1): Promise<SignPersonalRiskStateV1> {
    const v = this.must(req.tenant_id);
    this.actions.push({ action: 'close', ...req });
    return this.save({ ...v, state: 'closed', decided_by: req.actor_id });
  }

  async closedTenants(tenant_ids: readonly string[]): Promise<string[]> {
    return tenant_ids.filter((id) => this.states.get(id)?.state === 'closed');
  }

  async phoneHeld(): Promise<boolean> {
    return false;
  }

  async seed(req: SignPersonalRiskSeedRequestV1): Promise<void> {
    this.put(req.tenant_id, { state: req.state, step_up_required: req.step_up_required, phone_verified_at: req.phone_verified_at, reason: req.reason });
  }
}
