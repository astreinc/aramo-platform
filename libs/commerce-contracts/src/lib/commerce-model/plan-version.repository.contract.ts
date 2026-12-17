import { type PlanVersionStatus } from './plan-version.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of plan-version.repository.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export interface PlanVersionRow {
  id: string;
  plan_id: string;
  version_number: number;
  status: PlanVersionStatus;
  content: unknown;
  content_checksum: string;
  note: string | null;
  created_by: string;
  created_at: Date;
  published_at: Date | null;
  retired_at: Date | null;
}

export class PlanVersionStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanVersionStateError';
  }
}

/** CCP-B2: an exclusive draft was asked for while the plan already holds a DRAFT. */
export class PlanVersionDraftExistsError extends PlanVersionStateError {
  constructor(
    readonly plan_id: string,
    readonly draft_id: string,
  ) {
    super(`plan ${plan_id} already has a DRAFT version (${draft_id})`);
    this.name = 'PlanVersionDraftExistsError';
  }
}
