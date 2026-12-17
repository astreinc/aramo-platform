import { type RosterEntry } from './commercial-approval-eligibility.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-operator.repository.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export interface CommercialOperatorAttestationRow {
  id: string;
  user_id: string;
  human_ref_hash: string;
  statement_version: string;
  method: string;
  attested_by: string;
  attested_at: Date;
  revoked_at: Date | null;
  revoked_by: string | null;
  revoke_reason: string | null;
}

/** A roster entry plus the id of the active attestation backing it. */
export interface LiveOperator extends RosterEntry {
  attestation_id: string | null;
}

export const D9_STATEMENT_VERSION = 'D9-v1';
