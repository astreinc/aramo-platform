// The neutral, versioned SubmittalEligibility PORT (base R-OQ5 / D3) — the pure
// decision contract both submit entry points reach through (never an
// inter-domain hard import). The atomic path (Approach A, §6) reads the
// FOR-UPDATE-locked policy row + consumed count + restriction state INSIDE the
// orchestrator's single interactive transaction, then calls `evaluateEligibility`
// (pure — no DB) for the authoritative decision. A non-transactional read face
// (the service) reuses the SAME pure function for UI pre-checks.
//
// TE-9: one decision authority, no duplicated logic. The port owns the semantic;
// callers pass typed inputs, not bare strings (the port-boundary coupling trap).

import type {
  SubmittalAuthorityValue,
  SubmittalWindowStatusValue,
} from './submittal-eligibility-vocab.js';

// DOC-5 (R-5-8, PL-2) — the version stays 'v1'. Adding `EligibilityContext.document`
// is an ADDITIVE OPTIONAL member, identical in shape/discipline to the COMM-C3
// `EligibilityContext.engagement?` addition, which was made at v1 WITHOUT a bump.
// That accepted additive-optional precedent governs here: v1 is retained.
/** Versioned contract tag — bump on any breaking change to the shapes below. */
export const SUBMITTAL_ELIGIBILITY_PORT_VERSION = 'v1' as const;

/** The typed refusal codes — 1:1 with the registered ErrorCodes (D6). */
export type EligibilityDenyCode =
  | 'SUBMITTALS_CLOSED'
  | 'SUBMITTAL_WINDOW_PASSED'
  | 'SUBMITTAL_LIMIT_REACHED'
  | 'TALENT_RESTRICTED_AT_CLIENT'
  // COMM-C3 — engagement-gate refusals (all 409, R15). The typed reason is
  // computed by the Engagement domain and pre-resolved by the apps/ats-service
  // orchestrator into the minimal `EngagementEligibilityInput` below; this pure
  // port never reads Communications/Policy — it only honours what it is passed.
  | 'CLIENT_SUBMITTAL_ENGAGEMENT_POLICY_MISSING'
  | 'CLIENT_SUBMITTAL_ENGAGEMENT_INCOMPLETE'
  | 'CLIENT_SUBMITTAL_ENGAGEMENT_EVIDENCE_UNAVAILABLE'
  // DOC-5 — document-readiness (RTR) refusal (409). The apps/ats-service orchestrator
  // pre-resolves the PL-1 same-document executed-RTR verdict; this pure port
  // never reads Documents — it only honours the passed verdict.
  | 'SUBMITTAL_RTR_NOT_EXECUTED'
  // Talent Lifecycle R1–R5 Impl Directive v1.2 §4.1/§4.6 (A1 AM-6 §7.3, D-5) — the
  // effective RTR requirement is UNRESOLVED (not configured); refuses new submittal (409).
  | 'SUBMITTAL_RTR_POLICY_UNRESOLVED';

/** DOC-5 document-readiness deny reasons (subset of EligibilityDenyCode). */
export type DocumentEligibilityDenyCode = 'SUBMITTAL_RTR_NOT_EXECUTED' | 'SUBMITTAL_RTR_POLICY_UNRESOLVED';

/** COMM-C3 engagement deny reasons (subset of EligibilityDenyCode). */
export type EngagementEligibilityDenyCode =
  | 'CLIENT_SUBMITTAL_ENGAGEMENT_POLICY_MISSING'
  | 'CLIENT_SUBMITTAL_ENGAGEMENT_INCOMPLETE'
  | 'CLIENT_SUBMITTAL_ENGAGEMENT_EVIDENCE_UNAVAILABLE';

/**
 * COMM-C3 — the minimal typed engagement-readiness input (R12). The orchestrator
 * gathers policy + provider-neutral evidence, runs the Engagement evaluator, and
 * passes ONLY this resolved verdict here. Absent ⇒ no engagement gating (the
 * fail-closed contract lives in the orchestrator, which passes satisfied=false +
 * a typed reason when a required policy is missing or evidence is unavailable).
 */
export interface EngagementEligibilityInput {
  readonly satisfied: boolean;
  /** Present iff !satisfied — the typed 409 engagement refusal. */
  readonly deny: EngagementEligibilityDenyCode | null;
  /** Bounded, non-sensitive channels blocking the gate (for the refusal body). */
  readonly missing?: readonly string[];
}

/**
 * DOC-5 (R-5-7) — the minimal typed document-readiness (RTR) verdict. The apps/ats-service
 * orchestrator resolves the PL-1 predicate (ONE EXECUTED RIGHT_TO_REPRESENT
 * Document jointly associated to the exact Talent SUBJECT + Requisition REGARDING)
 * and passes ONLY this verdict. Absent ⇒ no document gating. This pure port never
 * reads Documents.
 */
export interface DocumentEligibilityInput {
  readonly satisfied: boolean;
  /** Present iff !satisfied — the typed 409 document refusal. */
  readonly deny: DocumentEligibilityDenyCode | null;
  /** Bounded, non-sensitive requirement labels blocking the gate. */
  readonly missing?: readonly string[];
}

/** Persisted policy INPUTS (absent policy ⇒ all null/undefined ⇒ default OPEN). */
export interface SubmittalPolicyInputs {
  readonly submittal_deadline: Date | null;
  readonly submittal_limit: number | null;
  readonly manual_override: SubmittalWindowStatusValue | null;
  readonly submittal_authority: SubmittalAuthorityValue;
}

/** The read state the decision needs, gathered under the tx lock (atomic path). */
export interface EligibilityContext {
  /** The instant to check against (passed in — never read from a clock here). */
  readonly now: Date;
  /** Rows already in SubmittalConsumption for this (tenant, requisition). */
  readonly consumed_count: number;
  /** True iff an active ClientTalentRestriction exists for this (client, talent). */
  readonly restriction_active: boolean;
  /**
   * COMM-C3 — the pre-resolved engagement-readiness verdict (R12). Optional for
   * backward compatibility; when present and NOT satisfied, the decision denies
   * with the carried typed engagement reason. Checked AFTER the existing window +
   * restriction gates.
   */
  readonly engagement?: EngagementEligibilityInput;
  /**
   * DOC-5 — the pre-resolved document-readiness (RTR) verdict. Optional (additive,
   * v1-retained). Checked LAST — AFTER window + restriction + engagement — per the
   * locked order window → restriction → engagement → document → eligible.
   */
  readonly document?: DocumentEligibilityInput;
}

/** The derived effective window status + why (for provenance + refusal mapping). */
export interface WindowStatusDerivation {
  readonly status: SubmittalWindowStatusValue;
  /** Present only when status !== OPEN — the discriminator for the refusal code. */
  readonly closed_by: 'MANUAL' | 'DEADLINE' | 'QUOTA' | 'PAUSED' | null;
}

export interface SubmittalEligibilityDecision {
  readonly eligible: boolean;
  readonly status: SubmittalWindowStatusValue;
  /** Present iff !eligible — the typed 4xx refusal code. */
  readonly deny?: EligibilityDenyCode;
}

/**
 * Derive the effective OPEN/CLOSED/PAUSED window status from persisted inputs.
 * manual_override wins; else a passed deadline or exhausted quota closes it;
 * else OPEN. PAUSED is only ever an explicit override. (base R5 / R-OQ3)
 */
export function deriveWindowStatus(
  inputs: SubmittalPolicyInputs,
  ctx: EligibilityContext,
): WindowStatusDerivation {
  if (inputs.manual_override !== null) {
    if (inputs.manual_override === 'OPEN') return { status: 'OPEN', closed_by: null };
    return {
      status: inputs.manual_override,
      closed_by: inputs.manual_override === 'PAUSED' ? 'PAUSED' : 'MANUAL',
    };
  }
  if (
    inputs.submittal_deadline !== null &&
    ctx.now.getTime() >= inputs.submittal_deadline.getTime()
  ) {
    return { status: 'CLOSED', closed_by: 'DEADLINE' };
  }
  if (
    inputs.submittal_limit !== null &&
    ctx.consumed_count >= inputs.submittal_limit
  ) {
    return { status: 'CLOSED', closed_by: 'QUOTA' };
  }
  return { status: 'OPEN', closed_by: null };
}

/**
 * The authoritative eligibility decision (pure). Gate order (base R5), steps
 * 3–6: status OPEN → deadline → slot → not client-restricted. Steps 1–2
 * (visibility, RecruitingStatus==open) are the orchestrator's responsibility
 * and are asserted before this is called.
 */
export function evaluateEligibility(
  inputs: SubmittalPolicyInputs,
  ctx: EligibilityContext,
): SubmittalEligibilityDecision {
  const { status, closed_by } = deriveWindowStatus(inputs, ctx);
  if (status !== 'OPEN') {
    const deny: EligibilityDenyCode =
      closed_by === 'DEADLINE'
        ? 'SUBMITTAL_WINDOW_PASSED'
        : closed_by === 'QUOTA'
          ? 'SUBMITTAL_LIMIT_REACHED'
          : 'SUBMITTALS_CLOSED'; // MANUAL or PAUSED
    return { eligible: false, status, deny };
  }
  if (ctx.restriction_active) {
    return { eligible: false, status, deny: 'TALENT_RESTRICTED_AT_CLIENT' };
  }
  // COMM-C3 — engagement gate (after window + restriction). The orchestrator
  // passes a pre-resolved verdict; this pure function only honours it.
  if (ctx.engagement !== undefined && !ctx.engagement.satisfied && ctx.engagement.deny !== null) {
    return { eligible: false, status, deny: ctx.engagement.deny };
  }
  // DOC-5 — document-readiness (RTR) gate (LAST, after engagement). Locked order:
  // window → restriction → engagement → document → eligible.
  if (ctx.document !== undefined && !ctx.document.satisfied && ctx.document.deny !== null) {
    return { eligible: false, status, deny: ctx.document.deny };
  }
  return { eligible: true, status };
}
