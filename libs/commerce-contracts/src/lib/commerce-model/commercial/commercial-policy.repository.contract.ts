// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-policy.repository.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-A2 — the store for subscription."CommercialPolicyVersion", cloned from
// MatchingPolicyRepository (libs/skills-taxonomy, scope:cip — the pattern is reused, never
// imported).
//
// A2 surface: read the ACTIVE policy through the fail-closed parser, list versions, and
// append a DRAFT under a transaction-scoped advisory lock (race-free version numbering,
// with its policy audit row in the same transaction). There is deliberately NO activation
// method: v1 is ACTIVE by migration seed, and activating any later version is a CCP-A3
// change request (Charter §7; Recon Report §1 C1).

export type CommercialPolicyStatus = 'DRAFT' | 'ACTIVE' | 'RETIRED';

export interface CommercialPolicyVersionRow {
  id: string;
  version_number: number;
  status: CommercialPolicyStatus;
  content: unknown;
  content_checksum: string;
  note: string | null;
  created_by: string | null;
  created_at: Date;
  activated_by: string | null;
  activated_at: Date | null;
  retired_at: Date | null;
}

export interface CommercialPolicyActor {
  id: string | null;
  type: 'user' | 'system';
}
