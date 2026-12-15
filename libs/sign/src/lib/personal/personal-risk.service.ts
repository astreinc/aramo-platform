import { Inject, Injectable, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  PERSONAL_ALLOWED_COUNTRIES,
  type GeoEvidence,
  PERSONAL_OTP_MAX_ATTEMPTS,
  PERSONAL_OTP_TTL_MS,
  checkPersonalOtp,
  generatePersonalOtp,
  hashPersonalOtp,
  mayResendPersonalOtp,
  SMS_VERIFICATION_PORT,
  smsVerificationAdapterFromEnv,
  TENANT_RISK_STATE_VALUES,
  type SignPersonalRiskStateV1,
  type SmsVerificationPort,
} from '@aramo/identity-contracts';

import { PrismaService } from '../prisma/prisma.service.js';
import type { PrismaClient } from '../../../prisma/generated/client/client.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED §2 / R-5 (S4b) — MOVED from libs/identity:
// TenantRiskState is Sign's (sign."TenantRiskState"), and this service is the one place that reads and
// writes it. sign-service runs it in-process; org-service (Personal signup) and platform-admin (the operator
// console) reach it only through sign-service's /internal/sign/personal-risk/* routes.
//
// The audit events (identity.personal.risk.*) stay in the organization audit ledger, which is org-service's
// (IdentityAuditEvent). They are recorded through PERSONAL_RISK_AUDIT — bound by sign-service to org-service's
// audit-events command (R-4, caller sign) — INSIDE the risk-state transaction, before it commits: a change
// whose audit event cannot be recorded is rolled back (typed divergence S4B-DV-2: one transaction across
// two owners is no longer possible, so "no change without its event" is kept by audit-before-commit).

/** The organization audit event a risk change records (org-service's ledger, R-4 audit-events). */
export interface PersonalRiskAuditEvent {
  event_type: PersonalRiskEventType;
  tenant_id: string;
  subject_id: string;
  actor_id: string | null;
  payload: Record<string, unknown>;
}

export const PERSONAL_RISK_EVENT_TYPES = [
  'identity.personal.risk.review_flagged',
  'identity.personal.risk.step_up_required',
  'identity.personal.risk.phone_verified',
  'identity.personal.risk.restricted',
  'identity.personal.risk.review_cleared',
  'identity.personal.risk.reinstated',
  'identity.personal.risk.closed',
  'identity.personal.risk.send_location_signal',
] as const;
export type PersonalRiskEventType = (typeof PERSONAL_RISK_EVENT_TYPES)[number];

/** The DI token sign-service binds to org-service's audit-events command (caller sign). */
export const PERSONAL_RISK_AUDIT = 'PERSONAL_RISK_AUDIT';

export interface PersonalRiskAudit {
  /** Records the event; throws when it cannot (the caller's change is then rolled back). */
  record(event: PersonalRiskAuditEvent): Promise<void>;
}

// Aramo-Sign-Personal-Free-Launch-Directive-v1_1 (LOCKED) §6.3–§6.6 — the Personal
// tenant's risk state and the send-time gate.
//
//   state            clear | review | restricted | closed
//   step_up_required the signup (or a young-account send check) asked for phone assurance
//   phone_verified_at phone assurance — set ONLY by a successful phone code check;
//                    clearing review NEVER sets it (correction C)
//   restricted_until with state 'restricted': a future time = temporary automatic
//                    pause (expires by itself); NULL = operator-confirmed restriction
//   step_up_cleared_by 'review' = while SMS was unavailable, an operator's review
//                    lifted the phone step (PO 2026-10-21 "Review replaces phone").
//                    phone_verified_at stays NULL: review is never phone assurance.
//
// Every write records its organization audit event before its transaction commits (see above).

export const TENANT_RISK_STATES = TENANT_RISK_STATE_VALUES;
export type TenantRiskStateValue = (typeof TENANT_RISK_STATES)[number];

export interface TenantRiskStateView {
  tenant_id: string;
  state: TenantRiskStateValue;
  step_up_required: boolean;
  // A review still owed while a temporary restriction is in force (correction D).
  review_pending: boolean;
  phone_e164: string | null;
  phone_verified_at: Date | null;
  restricted_until: Date | null;
  reason: string | null;
  decided_by: string | null;
  step_up_cleared_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export type PersonalSendRefusal =
  | 'personal_review_pending'
  | 'personal_restricted'
  | 'phone_verification_required'
  | 'personal_location_not_supported';

// Where the send came from, against SIGN_PERSONAL_ALLOWED_COUNTRIES. 'unknown' =
// no database / no answer / lookup error — never read as inside or outside.
export type SendLocation = 'inside' | 'outside' | 'unknown';

export type PersonalSendVerdict =
  | { ok: true; location?: SendLocation }
  | {
      ok: false;
      reason: PersonalSendRefusal;
      location?: SendLocation;
      // Set when the refusal must also queue the account for review.
      flag_review?: 'send_location_outside' | 'send_location_unknown';
    };

/** A young account: the risk state is younger than this (location sends then go to review). */
export const SEND_LOCATION_YOUNG_ACCOUNT_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export function sendLocation(ip_country: string | null, allowed: readonly string[]): SendLocation {
  if (ip_country === null) return 'unknown';
  return allowed.includes(ip_country.toUpperCase()) ? 'inside' : 'outside';
}

/** Is a restriction in force at `now`? (until NULL = indefinite; a past until = an expired pause). */
export function restrictionInForce(view: Pick<TenantRiskStateView, 'state' | 'restricted_until'>, now: Date): boolean {
  return view.state === 'restricted' && (view.restricted_until === null || view.restricted_until.getTime() > now.getTime());
}

/**
 * The pure send decision for a Personal sender (§6.3 / §6.6 as amended by the
 * Architect ruling + PO decision of 2026-10-21). No state → fail closed as review pending.
 *   closed / restriction in force                 → personal_restricted
 *   review (or a review owed under a restriction) → personal_review_pending
 *   network country outside the allowed set or UNKNOWN (GeoLite2 is a risk
 *   signal, never a block by itself):
 *     account younger than 7 days, or step-up outstanding
 *                                                → personal_review_pending + flag for review
 *     otherwise                                  → ALLOWED (the caller records the signal)
 *   step-up outstanding, no phone assurance       → phone_verification_required
 * IP location alone never produces personal_location_not_supported here.
 * Guest signers are never evaluated here — this gates the SENDER only.
 */
export function evaluatePersonalSend(
  view: TenantRiskStateView | null,
  input: { ip_country: string | null; now: Date; allowed_countries?: readonly string[] },
): PersonalSendVerdict {
  if (view === null) return { ok: false, reason: 'personal_review_pending' };
  if (view.state === 'closed' || restrictionInForce(view, input.now)) return { ok: false, reason: 'personal_restricted' };
  // A review owed under an expired temporary restriction still holds sending.
  if (view.state === 'review' || (view.state === 'restricted' && view.review_pending)) return { ok: false, reason: 'personal_review_pending' };
  const location = sendLocation(input.ip_country, input.allowed_countries ?? PERSONAL_ALLOWED_COUNTRIES());
  const stepUpOpen = stepUpOutstanding(view);
  if (location !== 'inside') {
    const young = input.now.getTime() - view.created_at.getTime() < SEND_LOCATION_YOUNG_ACCOUNT_DAYS * DAY_MS;
    if (young || stepUpOpen) {
      return { ok: false, reason: 'personal_review_pending', location, flag_review: location === 'outside' ? 'send_location_outside' : 'send_location_unknown' };
    }
  }
  if (stepUpOpen) return { ok: false, reason: 'phone_verification_required', location };
  return { ok: true, location };
}

export type RiskTx = Pick<PrismaClient, 'tenantRiskState'>;

// SIGN-FREE-PARITY-1 S2 — the sender's own step-up code (Personal phone code rules).
export type PhoneStepUpCodeStart =
  | { ok: true; code: string; phone_e164: string }
  | { ok: false; reason: 'step_up_not_required' | 'personal_code_rate_limited' | 'phone_in_use' };

export type PhoneStepUpCodeCheck =
  | { outcome: 'ok'; view: TenantRiskStateView }
  | { outcome: 'mismatch'; attempts_remaining: number }
  | { outcome: 'expired' | 'exhausted' | 'none' | 'step_up_not_required' };

/** A step-up is outstanding: asked for, and no phone assurance yet. */
export function stepUpOutstanding(v: Pick<TenantRiskStateView, 'step_up_required' | 'phone_verified_at'>): boolean {
  return v.step_up_required && v.phone_verified_at === null;
}

/** The code's binding: this tenant and this number (a code for one never answers another). */
function stepUpCodeSubject(tenant_id: string, phone_e164: string): string {
  return `step-up:${tenant_id}:${phone_e164}`;
}

function toView(r: {
  tenant_id: string;
  state: string;
  step_up_required: boolean;
  review_pending: boolean;
  phone_e164: string | null;
  phone_verified_at: Date | null;
  restricted_until: Date | null;
  reason: string | null;
  decided_by: string | null;
  step_up_cleared_by: string | null;
  created_at: Date;
  updated_at: Date;
}): TenantRiskStateView {
  // Fields are picked, never spread: the step-up code columns (hash, attempts) never leave Sign.
  return {
    tenant_id: r.tenant_id,
    state: r.state as TenantRiskStateValue,
    step_up_required: r.step_up_required,
    review_pending: r.review_pending,
    phone_e164: r.phone_e164,
    phone_verified_at: r.phone_verified_at,
    restricted_until: r.restricted_until,
    reason: r.reason,
    decided_by: r.decided_by,
    step_up_cleared_by: r.step_up_cleared_by,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function notPersonal(tenant_id: string): AramoError {
  return new AramoError('NOT_FOUND', 'This tenant has no personal risk state', 404, {
    requestId: 'personal.risk',
    details: { tenant_id, reason: 'no_personal_risk_state' },
  });
}

function illegal(tenant_id: string, from: string, action: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `Cannot ${action} a personal account in state ${from}`, 400, {
    requestId: 'personal.risk',
    details: { tenant_id, reason: 'illegal_risk_transition', from, action },
  });
}

@Injectable()
export class PersonalRiskService {
  private readonly sms: SmsVerificationPort;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PERSONAL_RISK_AUDIT) private readonly audit: PersonalRiskAudit,
    @Optional() @Inject(SMS_VERIFICATION_PORT) sms?: SmsVerificationPort,
  ) {
    this.sms = sms ?? smsVerificationAdapterFromEnv();
  }

  /** Is phone verification available (an SMS provider is configured)? */
  phoneVerificationAvailable(): boolean {
    return this.sms.configured;
  }

  /**
   * Would clearing this account's review also lift its phone step? Only while SMS
   * is unavailable and the step is outstanding (PO 2026-10-21 "Review replaces
   * phone"); with SMS configured the step needs a real phone code.
   */
  reviewClearsStepUp(v: Pick<TenantRiskStateView, 'step_up_required' | 'phone_verified_at'>): boolean {
    return v.step_up_required && v.phone_verified_at === null && !this.phoneVerificationAvailable();
  }

  async riskStateOf(tenant_id: string): Promise<TenantRiskStateView | null> {
    const row = await this.prisma.tenantRiskState.findUnique({ where: { tenant_id } });
    return row === null ? null : toView(row);
  }

  /** Phone assurance (§6.3) — only a successful phone code check ever sets it. */
  async phoneVerified(tenant_id: string): Promise<boolean> {
    return (await this.riskStateOf(tenant_id))?.phone_verified_at != null;
  }

  /**
   * The send-time gate for a Personal sender. Fails closed with no state row.
   * A send from outside the allowed countries or from an UNKNOWN location is
   * audited with its geo evidence (identity.personal.risk.send_location_signal) —
   * allowed, or (young account / open risk signals) flagged for review and refused.
   */
  async assertPersonalSendAllowed(
    tenant_id: string,
    input: { ip_country: string | null; now: Date; geo?: GeoEvidence; allowed_countries?: readonly string[] },
  ): Promise<PersonalSendVerdict> {
    const view = await this.riskStateOf(tenant_id);
    const verdict = evaluatePersonalSend(view, input);
    if (view === null || verdict.location === undefined || verdict.location === 'inside') return verdict;
    const geo: GeoEvidence = input.geo ?? { country: input.ip_country, looked_up_at: input.now.toISOString(), db_version: null };
    if (!verdict.ok && verdict.flag_review !== undefined) {
      await this.flagForReview(tenant_id, verdict.flag_review, input.now, { geo, location: verdict.location });
    }
    await this.audit.record({
      event_type: 'identity.personal.risk.send_location_signal',
      tenant_id,
      subject_id: tenant_id,
      actor_id: null,
      payload: {
        location: verdict.location,
        outcome: verdict.ok ? 'allowed' : verdict.flag_review !== undefined ? 'flagged_for_review' : 'refused',
        ...(verdict.ok ? {} : { refusal: verdict.reason }),
        geo,
      },
    });
    return verdict;
  }

  /**
   * Restrict sending. `until` in the future = a temporary automatic pause (e.g.
   * weighted abuse reports, 72 h); `until` null = indefinite (operator-confirmed).
   * Never shortens a longer restriction already in force; a closed account stays closed.
   * actor_id null = the system.
   */
  async restrict(tenant_id: string, reason: string, until: Date | null, actor_id: string | null = null, now: Date = new Date()): Promise<TenantRiskStateView> {
    return this.prisma.$transaction(async (tx) => {
      const cur = await tx.tenantRiskState.findUnique({ where: { tenant_id } });
      if (cur !== null && cur.state === 'closed') return toView(cur);
      let effectiveUntil = until;
      if (cur !== null && restrictionInForce(toView(cur), now)) {
        if (cur.restricted_until === null) effectiveUntil = null;
        else if (until !== null && cur.restricted_until.getTime() > until.getTime()) effectiveUntil = cur.restricted_until;
      }
      // Keep any review that was owed: an automatic, temporary pause must not erase it.
      const review_pending = cur !== null && (cur.review_pending || cur.state === 'review');
      const data = { state: 'restricted', restricted_until: effectiveUntil, review_pending, reason, decided_by: actor_id, updated_at: now };
      const row =
        cur === null
          ? await tx.tenantRiskState.create({ data: { tenant_id, ...data, created_at: now } })
          : await tx.tenantRiskState.update({ where: { tenant_id }, data });
      await this.audit.record({
        event_type: 'identity.personal.risk.restricted',
        tenant_id,
        subject_id: tenant_id,
        actor_id,
        payload: { from: cur?.state ?? null, reason, until: effectiveUntil?.toISOString() ?? null },
      });
      return toView(row);
    });
  }

  /**
   * review → clear (an operator approval). NEVER sets phone_verified_at
   * (correction C). While SMS is unavailable, it also lifts an outstanding phone
   * step (step_up_required → false, step_up_cleared_by 'review', audited as such)
   * — PO 2026-10-21 "Review replaces phone". With SMS configured the phone step
   * stays until a real phone code is verified.
   */
  async clearReview(tenant_id: string, actor_id: string, reason: string | null = null, now: Date = new Date()): Promise<TenantRiskStateView> {
    const smsAvailable = this.phoneVerificationAvailable();
    return this.prisma.$transaction(async (tx) => {
      const cur = await tx.tenantRiskState.findUnique({ where: { tenant_id } });
      if (cur === null) throw notPersonal(tenant_id);
      // A review owed under a restriction is cleared without lifting the restriction.
      const owedUnderRestriction = cur.state === 'restricted' && cur.review_pending;
      if (!owedUnderRestriction && cur.state !== 'review') throw illegal(tenant_id, cur.state, 'clear review of');
      const liftStep = cur.step_up_required && cur.phone_verified_at === null && !smsAvailable;
      const row = await tx.tenantRiskState.update({
        where: { tenant_id },
        data: {
          ...(owedUnderRestriction ? {} : { state: 'clear', restricted_until: null }),
          review_pending: false,
          reason,
          decided_by: actor_id,
          updated_at: now,
          // phone_verified_at is deliberately NOT in this update.
          ...(liftStep ? { step_up_required: false, step_up_cleared_by: 'review' } : {}),
        },
      });
      await this.audit.record({
        event_type: 'identity.personal.risk.review_cleared',
        tenant_id,
        subject_id: tenant_id,
        actor_id,
        payload: {
          from: cur.state,
          to: row.state,
          reason,
          ...(owedUnderRestriction ? { restriction_kept: true } : {}),
          step_up_cleared: liftStep,
          ...(liftStep ? { step_up_cleared_by: 'review', phone_verified: false, sms_available: false } : {}),
        },
      });
      return toView(row);
    });
  }

  /** restricted / review → clear (operator reinstatement, audited with its reason). */
  async reinstate(tenant_id: string, actor_id: string, reason: string | null = null, now: Date = new Date()): Promise<TenantRiskStateView> {
    return this.transition(tenant_id, ['restricted', 'review'], 'clear', 'identity.personal.risk.reinstated', 'reinstate', actor_id, reason, now);
  }

  /**
   * Any open state → closed (sending stopped for good; existing envelopes unaffected).
   * The ONE close path: the operator (platform-admin) and the account owner (Sign
   * settings → Close account, sign-service) both call it; `evidence` lands in the
   * audit payload (e.g. { closed_by: 'owner' }).
   */
  async close(tenant_id: string, actor_id: string, reason: string | null = null, now: Date = new Date(), evidence: Record<string, unknown> = {}): Promise<TenantRiskStateView> {
    return this.transition(tenant_id, ['clear', 'review', 'restricted'], 'closed', 'identity.personal.risk.closed', 'close', actor_id, reason, now, evidence);
  }

  /**
   * Ask for phone assurance (a young-account send check). Idempotent. While SMS is
   * unavailable the step cannot be met by a phone code, so the account is also
   * routed to review (reason step_up_phone_unavailable) — an operator's review then
   * lifts it (clearReview), never recording phone assurance.
   *
   * SIGN-FREE-PARITY-1 S2 — `opts.sms_available` lets the caller that owns the real SMS
   * delivery (sign-service, behind SIGN_SENDER_PHONE_STEP_UP) say a code can be sent; the
   * account is then NOT routed to review and the sender clears the step with a code
   * (startPhoneStepUpCode / verifyPhoneStepUpCode). Omitted = this service's own port.
   */
  async requireStepUp(
    tenant_id: string,
    reason: string,
    now: Date = new Date(),
    evidence: Record<string, unknown> = {},
    opts: { sms_available?: boolean } = {},
  ): Promise<TenantRiskStateView> {
    const smsAvailable = opts.sms_available ?? this.phoneVerificationAvailable();
    const view = await this.prisma.$transaction(async (tx) => {
      const cur = await tx.tenantRiskState.findUnique({ where: { tenant_id } });
      if (cur === null) throw notPersonal(tenant_id);
      if (cur.step_up_required) return toView(cur);
      const row = await tx.tenantRiskState.update({ where: { tenant_id }, data: { step_up_required: true, step_up_cleared_by: null, reason, updated_at: now } });
      await this.audit.record({
        event_type: 'identity.personal.risk.step_up_required',
        tenant_id,
        subject_id: tenant_id,
        actor_id: null,
        payload: { reason, sms_available: smsAvailable, ...evidence },
      });
      return toView(row);
    });
    if (!smsAvailable && view.step_up_required && view.phone_verified_at === null) {
      return this.flagForReview(tenant_id, 'step_up_phone_unavailable', now, { step_up_reason: reason, ...evidence });
    }
    return view;
  }

  /**
   * PERSONAL-NO-SMS-1 (LOCKED) NS-3 — a phone step that was NOT asked because no SMS can reach the
   * sender: the findings are kept as evidence on the account's history (the step_up_required
   * event with sms_available false and waived 'no_sms'); the risk state is unchanged.
   */
  async recordStepUpWaived(tenant_id: string, reason: string, now: Date = new Date(), evidence: Record<string, unknown> = {}): Promise<void> {
    await this.audit.record({
      event_type: 'identity.personal.risk.step_up_required',
      tenant_id,
      subject_id: tenant_id,
      actor_id: null,
      payload: { reason, sms_available: false, waived: 'no_sms', at: now.toISOString(), ...evidence },
    });
  }

  /**
   * PHONE-AT-SIGNUP-1 (LOCKED) B3 — the sender entered a number no SMS can reach at the send-time
   * phone step: it becomes the account's number, UNVERIFIED (never phone assurance), and the
   * step is waived (step_up_required false, as PERSONAL-NO-SMS-1 NS-5 at signup), so the send
   * gate sees a number SMS can't reach and NS-1 / NS-2 apply. Never review. A verified account
   * is unchanged. The waiver is kept as evidence.
   */
  async recordUnreachablePhone(tenant_id: string, phone_e164: string, reason: string, now: Date = new Date()): Promise<TenantRiskStateView> {
    const view = await this.prisma.$transaction(async (tx) => {
      const cur = await tx.tenantRiskState.findUnique({ where: { tenant_id } });
      if (cur === null) throw notPersonal(tenant_id);
      if (cur.phone_verified_at !== null) return toView(cur);
      return toView(
        await tx.tenantRiskState.update({
          where: { tenant_id },
          data: { phone_e164, step_up_required: false, step_up_code_hash: null, step_up_code_expires_at: null, updated_at: now },
        }),
      );
    });
    await this.recordStepUpWaived(tenant_id, reason, now, { self_serve: true, phone_unreachable: true });
    return view;
  }

  /** clear → review (queue for a human). A restricted / closed / already-reviewed account is unchanged. */
  async flagForReview(tenant_id: string, reason: string, now: Date = new Date(), evidence: Record<string, unknown> = {}): Promise<TenantRiskStateView> {
    return this.prisma.$transaction(async (tx) => {
      const cur = await tx.tenantRiskState.findUnique({ where: { tenant_id } });
      if (cur === null) throw notPersonal(tenant_id);
      if (cur.state === 'review' || cur.state === 'closed' || (cur.state === 'restricted' && cur.review_pending)) return toView(cur);
      // Under a restriction the review is recorded as owed (it outlives the pause).
      const row =
        cur.state === 'restricted'
          ? await tx.tenantRiskState.update({ where: { tenant_id }, data: { review_pending: true, reason, updated_at: now } })
          : await tx.tenantRiskState.update({ where: { tenant_id }, data: { state: 'review', reason, decided_by: null, updated_at: now } });
      await this.audit.record({
        event_type: 'identity.personal.risk.review_flagged',
        tenant_id,
        subject_id: tenant_id,
        actor_id: null,
        payload: { from: cur.state, reason, ...evidence },
      });
      return toView(row);
    });
  }

  /**
   * Record phone assurance after a successful phone code check (the ONLY path that
   * sets phone_verified_at). Satisfies an outstanding step-up.
   */
  async markPhoneVerified(tenant_id: string, phone_e164: string, now: Date = new Date()): Promise<TenantRiskStateView> {
    return this.prisma.$transaction(async (tx) => {
      const cur = await tx.tenantRiskState.findUnique({ where: { tenant_id } });
      if (cur === null) throw notPersonal(tenant_id);
      const row = await tx.tenantRiskState.update({ where: { tenant_id }, data: { phone_e164, phone_verified_at: now, updated_at: now } });
      await this.audit.record({
        event_type: 'identity.personal.risk.phone_verified',
        tenant_id,
        subject_id: tenant_id,
        actor_id: null,
        payload: { step_up_satisfied: cur.step_up_required },
      });
      return toView(row);
    });
  }

  /**
   * SIGN-FREE-PARITY-1 S2 — issue the sender's step-up phone code. Identity generates and
   * stores it (SHA-256 only, bound to the tenant and the number); the caller delivers the
   * returned code by SMS and never stores it. Refused when no step is outstanding, inside
   * the 60 s resend gap or past 5 sends in 24 h, and when the number is already the verified
   * phone of another Personal account (a number assures one account).
   */
  async startPhoneStepUpCode(tenant_id: string, phone_e164: string, now: Date = new Date()): Promise<PhoneStepUpCodeStart> {
    return this.prisma.$transaction(async (tx) => {
      const cur = await tx.tenantRiskState.findUnique({ where: { tenant_id } });
      if (cur === null) throw notPersonal(tenant_id);
      if (!stepUpOutstanding(cur)) return { ok: false, reason: 'step_up_not_required' };
      const windowOpen = cur.step_up_code_window_start !== null && now.getTime() - cur.step_up_code_window_start.getTime() < DAY_MS;
      const sends = windowOpen ? cur.step_up_code_sends : 0;
      if (!mayResendPersonalOtp({ last_sent_at: cur.step_up_code_last_sent_at, sends_last_24h: sends, now })) {
        return { ok: false, reason: 'personal_code_rate_limited' };
      }
      if (phone_e164 !== cur.phone_e164) {
        const taken = await tx.tenantRiskState.count({ where: { phone_e164, phone_verified_at: { not: null }, tenant_id: { not: tenant_id } } });
        if (taken > 0) return { ok: false, reason: 'phone_in_use' };
      }
      const code = generatePersonalOtp();
      await tx.tenantRiskState.update({
        where: { tenant_id },
        data: {
          step_up_code_hash: hashPersonalOtp(stepUpCodeSubject(tenant_id, phone_e164), 'phone', code),
          step_up_code_phone_e164: phone_e164,
          step_up_code_expires_at: new Date(now.getTime() + PERSONAL_OTP_TTL_MS),
          step_up_code_attempts: 0,
          step_up_code_last_sent_at: now,
          step_up_code_window_start: windowOpen ? cur.step_up_code_window_start : now,
          step_up_code_sends: sends + 1,
        },
      });
      return { ok: true, code, phone_e164 };
    });
  }

  /**
   * SIGN-FREE-PARITY-1 S2 — check the sender's step-up code. A correct code records phone
   * assurance for the number it was sent to (the one path besides markPhoneVerified that
   * sets phone_verified_at, and it too only after a successful code check) and clears the
   * code. A wrong code counts an attempt (5 at most).
   */
  async verifyPhoneStepUpCode(tenant_id: string, code: unknown, now: Date = new Date()): Promise<PhoneStepUpCodeCheck> {
    return this.prisma.$transaction(async (tx) => {
      const cur = await tx.tenantRiskState.findUnique({ where: { tenant_id } });
      if (cur === null) throw notPersonal(tenant_id);
      if (!stepUpOutstanding(cur)) return { outcome: 'step_up_not_required' };
      const phone = cur.step_up_code_phone_e164;
      if (phone === null) return { outcome: 'none' };
      const outcome = checkPersonalOtp(
        { hash: cur.step_up_code_hash, expires_at: cur.step_up_code_expires_at, attempts: cur.step_up_code_attempts },
        stepUpCodeSubject(tenant_id, phone),
        'phone',
        code,
        now,
      );
      if (outcome === 'mismatch') {
        await tx.tenantRiskState.update({ where: { tenant_id }, data: { step_up_code_attempts: { increment: 1 } } });
        return { outcome, attempts_remaining: Math.max(0, PERSONAL_OTP_MAX_ATTEMPTS - cur.step_up_code_attempts - 1) };
      }
      if (outcome !== 'ok') return { outcome };
      const row = await tx.tenantRiskState.update({
        where: { tenant_id },
        data: {
          phone_e164: phone,
          phone_verified_at: now,
          updated_at: now,
          step_up_code_hash: null,
          step_up_code_expires_at: null,
          step_up_code_attempts: 0,
        },
      });
      await this.audit.record({
        event_type: 'identity.personal.risk.phone_verified',
        tenant_id,
        subject_id: tenant_id,
        actor_id: null,
        payload: { step_up_satisfied: true, via: 'sender_step_up_code', phone_changed: phone !== cur.phone_e164 },
      });
      return { outcome: 'ok', view: toView(row) };
    });
  }

  // ── D-7(b) S4b — the reads and the seed other services reach through /internal/sign/personal-risk/* ──

  /** The operator review queue's states: held for review or restricted, oldest change first. */
  async reviewStates(limit: number): Promise<TenantRiskStateView[]> {
    const rows = await this.prisma.tenantRiskState.findMany({
      where: { state: { in: ['review', 'restricted'] } },
      orderBy: { updated_at: 'asc' },
      take: limit,
    });
    return rows.map(toView);
  }

  /** Of the given tenants, those whose risk state is `closed` (owner- or operator-closed). */
  async closedTenantIds(tenant_ids: readonly string[]): Promise<string[]> {
    if (tenant_ids.length === 0) return [];
    const rows = await this.prisma.tenantRiskState.findMany({
      where: { tenant_id: { in: [...tenant_ids] }, state: 'closed' },
      select: { tenant_id: true },
    });
    return rows.map((r) => r.tenant_id);
  }

  /** §6.2 "Phone already used by another account": a tenant other than `except_tenant_id` holds the number. */
  async phoneHeldByTenant(phone_e164: string, except_tenant_id: string | null): Promise<boolean> {
    const held = await this.prisma.tenantRiskState.count({
      where: { phone_e164, ...(except_tenant_id === null ? {} : { tenant_id: { not: except_tenant_id } }) },
    });
    return held > 0;
  }

  /**
   * A provisioned Personal tenant's fresh risk state (org-service's signup completion): created, or reset
   * when one exists (a resumed lapsed tenant, or a retry after a failed provisioning). Idempotent for the
   * same input. Not an audited risk change (the signup's own provisioning event is org-service's).
   */
  async seed(input: {
    tenant_id: string;
    state: TenantRiskStateValue;
    step_up_required: boolean;
    phone_e164: string | null;
    phone_verified_at: Date | null;
    reason: string | null;
    now: Date;
  }): Promise<void> {
    const fresh = {
      state: input.state,
      step_up_required: input.step_up_required,
      phone_e164: input.phone_e164,
      phone_verified_at: input.phone_verified_at,
      restricted_until: null,
      reason: input.reason,
      decided_by: null,
      step_up_cleared_by: null,
      updated_at: input.now,
    };
    await this.prisma.tenantRiskState.upsert({
      where: { tenant_id: input.tenant_id },
      create: { tenant_id: input.tenant_id, ...fresh, created_at: input.now },
      update: fresh,
    });
  }

  /** The wire view (the phone number and the step-up code columns never leave Sign). */
  toWire(v: TenantRiskStateView): SignPersonalRiskStateV1 {
    return {
      tenant_id: v.tenant_id,
      state: v.state,
      step_up_required: v.step_up_required,
      review_pending: v.review_pending,
      phone_verified_at: v.phone_verified_at?.toISOString() ?? null,
      restricted_until: v.restricted_until?.toISOString() ?? null,
      reason: v.reason,
      decided_by: v.decided_by,
      step_up_cleared_by: v.step_up_cleared_by,
      review_clears_phone_step: this.reviewClearsStepUp(v),
      created_at: v.created_at.toISOString(),
      updated_at: v.updated_at.toISOString(),
    };
  }

  private async transition(
    tenant_id: string,
    from: readonly TenantRiskStateValue[],
    to: TenantRiskStateValue,
    event_type: PersonalRiskEventType,
    action: string,
    actor_id: string,
    reason: string | null,
    now: Date,
    evidence: Record<string, unknown> = {},
  ): Promise<TenantRiskStateView> {
    return this.prisma.$transaction(async (tx) => {
      const cur = await tx.tenantRiskState.findUnique({ where: { tenant_id } });
      if (cur === null) throw notPersonal(tenant_id);
      if (!(from as readonly string[]).includes(cur.state)) throw illegal(tenant_id, cur.state, action);
      // phone_verified_at / step_up_required are deliberately NOT in this update.
      const row = await tx.tenantRiskState.update({
        where: { tenant_id },
        data: { state: to, restricted_until: null, review_pending: false, reason, decided_by: actor_id, updated_at: now },
      });
      await this.audit.record({
        event_type,
        tenant_id,
        subject_id: tenant_id,
        actor_id,
        payload: { ...evidence, from: cur.state, to, reason },
      });
      return toView(row);
    });
  }
}
