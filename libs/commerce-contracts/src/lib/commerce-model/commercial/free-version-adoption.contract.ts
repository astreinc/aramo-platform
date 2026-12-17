import { FREE_SUBSCRIPTION_SOURCE } from '../free-personal-subscription.contract.js';
import { type PlanVersionContent } from '../plan-version.js';

import { type TermChange, changedTerms, undefinedTermTreatment } from './commercial-apply.service.contract.js';
// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of free-version-adoption.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export interface FreeAdoptionMove {
  readonly subscription_id: string;
  readonly tenant_id: string;
  readonly product_key: string;
  readonly from_plan_version_id: string;
  readonly period_anchor: Date;
}

/** The terms the move would lower or leave undefined (empty = an improvement). Pure. */
export function freeAdoptionRefusals(from: PlanVersionContent, to: PlanVersionContent): { refused: TermChange[]; zeroUsageRequired: TermChange[] } {
  const changes = changedTerms(from, to);
  const lowered = changes.filter((c) => c.change === 'lowered');
  const { refused, zeroUsageRequired } = undefinedTermTreatment(changes, to, FREE_SUBSCRIPTION_SOURCE);
  return { refused: [...lowered, ...refused], zeroUsageRequired };
}
