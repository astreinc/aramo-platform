import { type CommercialChangeRequestRow } from './commercial-change-request.service.contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-policy-apply.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export interface CommercialPolicyApplyResult {
  request: CommercialChangeRequestRow;
  replayed: boolean;
}

/** Test seam (fault injection) for the policy activation apply. */
export const COMMERCIAL_POLICY_APPLY_FAULT_HOOK = Symbol('COMMERCIAL_POLICY_APPLY_FAULT_HOOK');

export type CommercialPolicyApplyFaultHook = (point: 'after_policy_write' | 'before_applied' | 'before_failure_record', ctx: { change_request_id: string }) => void | Promise<void>;

/** The stable APPLY_FAILED code of each NC-5 snapshot refusal (distinct from the subscription TARGET_* codes). */
export const POLICY_APPLY_FAILURE_CODES: Readonly<Record<string, string>> = {
  TARGET_SNAPSHOT_MISSING: 'POLICY_TARGET_SNAPSHOT_MISSING',
  TARGET_NOT_FOUND: 'POLICY_TARGET_NOT_FOUND',
  TARGET_NOT_ACTIVATABLE: 'POLICY_TARGET_NOT_ACTIVATABLE',
  TARGET_CHANGED: 'POLICY_TARGET_CHANGED',
  TARGET_MALFORMED: 'POLICY_TARGET_MALFORMED',
  POLICY_ACTIVE_CHANGED: 'POLICY_ACTIVE_CHANGED',
};
