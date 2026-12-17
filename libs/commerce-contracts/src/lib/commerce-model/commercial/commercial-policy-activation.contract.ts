// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-policy-activation.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export type PolicyActivationRefusalReason =
  | 'TARGET_SNAPSHOT_MISSING'
  | 'TARGET_NOT_FOUND'
  | 'TARGET_NOT_ACTIVATABLE'
  | 'TARGET_CHANGED'
  | 'TARGET_MALFORMED'
  | 'POLICY_ACTIVE_CHANGED';

export class PolicyActivationRefusedError extends Error {
  constructor(
    readonly reason: PolicyActivationRefusalReason,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(`policy activation not applied (${reason})`);
    this.name = 'PolicyActivationRefusedError';
  }
}

/** One lock for every policy write (the CCP-A2 repository's key). */
export const POLICY_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('subscription.commercial_policy'))`;

export interface PolicyActivationSnapshot {
  /** The ACTIVE version the request was created under, and its checksum. */
  policy_version_id: string;
  policy_checksum: string;
  payload: unknown;
}

export interface PolicyActivationResult {
  from_version_id: string;
  from_version_number: number;
  to_version_id: string;
  to_version_number: number;
  to_content_checksum: string;
  /** DRAFT (an activation) or RETIRED (a rollback). */
  to_previous_status: 'DRAFT' | 'RETIRED';
}
