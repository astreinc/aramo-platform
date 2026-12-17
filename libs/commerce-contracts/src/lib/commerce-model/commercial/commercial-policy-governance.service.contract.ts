import { COMMERCIAL_POLICY_OPTIONAL_KEYS, type CommercialPolicyContent } from './commercial-policy.js';
import { type CommercialPolicyVersionRow } from './commercial-policy.repository.contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-policy-governance.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export const POLICY_AUTHOR_ROLES = ['platform_owner', 'finance_admin'] as const;

/**
 * Handoff §5.6 "Allowed range" per setting, in the policy document's units (basis points,
 * USD minor units, days, hours). The strict A2 parser still applies on top (it refuses 0 for
 * the two thresholds).
 */
export const POLICY_EDIT_RANGES: Readonly<Partial<Record<keyof CommercialPolicyContent, readonly [number, number]>>> = {
  discount_escalation_threshold_bps: [0, 10_000],
  credit_escalation_threshold_minor: [0, 10_000_000],
  support_extension_max_days: [1, 60],
  support_extension_frequency_window_days: [30, 365],
  support_extension_cumulative_max_days: [1, 120],
  approval_expiry_hours: [12, 168],
  past_due_grace_days: [0, 30],
};

/**
 * The keys a draft edit may change (format_version and currency are fixed in format 1).
 *
 * CCP-FIX1 (D5-DEF-2; Charter Amendment A1 AD-1): `apply_expiry_hours`, the OPTIONAL apply-deadline
 * key, is editable so the v2 that AD-1 requires ("v1 plus the key") can be authored as a DRAFT and
 * activated through POLICY_ACTIVATE — the governed, no-SQL path. It carries no handoff §5.6 range:
 * it is validated exactly as the strict A2 / A6-R parser validates it (an integer, 1 … 87,600 h;
 * anything else, `null` included, is malformed and refused `policy_value_invalid`). It is never
 * seeded and never defaulted; a draft that does not set it stays without it (AD-2).
 *
 * CCP-DG (Charter Amendment A2 RX-1, RX-11): the three refund keys (`refund_execution_enabled`,
 * `refund_policy_ref`, `refund_policy_sha256`) are editable the same way — validated only by the strict
 * parser (all present or all absent, the RX-D3 formats). A patch must therefore set all three at once
 * on a draft without them; a partial or malformed patch is refused `policy_value_invalid` and changes
 * nothing. Revocation is `refund_execution_enabled: false` (RX-9); like `apply_expiry_hours`, a key
 * once set is not removed by a draft edit (a new draft copied from a version without the keys is).
 */
export const POLICY_EDITABLE_KEYS = [...Object.keys(POLICY_EDIT_RANGES), 'support_extension_cumulative_window_days', ...COMMERCIAL_POLICY_OPTIONAL_KEYS] as const;

/** Pure: range errors of a proposed content against POLICY_EDIT_RANGES. */
export function policyRangeErrors(content: Record<string, unknown>): string[] {
  const errors: string[] = [];
  for (const [k, [min, max]] of Object.entries(POLICY_EDIT_RANGES) as Array<[string, readonly [number, number]]>) {
    const v = content[k];
    if (typeof v === 'number' && (v < min || v > max)) errors.push(`${k} must be between ${min} and ${max}`);
  }
  return errors;
}

export interface PolicyVersionView {
  row: CommercialPolicyVersionRow;
  /** The parsed content, or null when the stored document fails the strict parser. */
  content: CommercialPolicyContent | null;
  /**
   * The open POLICY_ACTIVATE request targeting this version (COMMERCIAL_OPEN_STATES), with the
   * caller's apply hint (CCP-B5-R: requester-only, APPROVED / APPLY_FAILED).
   */
  open_request: { id: string; state: string; apply_actionable: boolean; withdraw_actionable: boolean } | null;
  /** CCP-B5-R — the most recent POLICY_ACTIVATE request targeting this version, in any state. */
  latest_request: { id: string; state: string; applied_at: Date | null } | null;
}

export interface PolicyListView {
  versions: PolicyVersionView[];
  active_version_id: string | null;
  /** The one open policy request (COMMERCIAL_OPEN_STATES), whatever it targets. */
  open_request: { id: string; state: string; policy_version_id: string } | null;
  caller: { can_author: boolean; can_request_activation: boolean };
}
