import { type BillableProductKey } from '../../billing/billable-products.js';

import { METERED_UNIT_KEYS, isMeteredUnitKey } from './metered-units.js';
import { type UsageRecordInput, type UsageRefusal, type UsageRefusalReason } from './usage-recorder.port.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of metered-usage.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

/** The provider accepts usage up to 35 days old; Aramo records within the same window. */
export const USAGE_MAX_AGE_MS = 35 * 24 * 60 * 60 * 1000;

/** Clock skew tolerated for an occurred_at in the future. */
export const USAGE_MAX_FUTURE_MS = 5 * 60 * 1000;

export const USAGE_MAX_QUANTITY = 100_000;

/** A billing period closes this long after its end (the provider's invoice finalization grace). */
export const USAGE_PERIOD_CLOSE_GRACE_MS = 60 * 60 * 1000;

export interface UsageSummaryUnit {
  readonly unit_key: string;
  readonly name: string;
  readonly quantity_label: string;
  readonly quantity: number;
  /** The unit price on the pinned version; null = not sold on it (usage may still show if it was sold earlier). */
  readonly unit_price_minor: number | null;
  /** The accumulated charge of the period (sum of the recorded event amounts, each at its own approved price). */
  readonly amount_minor: number;
}

export interface UsageSummary {
  readonly product_key: BillableProductKey;
  readonly period_start: Date;
  readonly period_end: Date;
  readonly plan_version_id: string;
  readonly currency: 'USD';
  readonly units: readonly UsageSummaryUnit[];
  readonly total_amount_minor: number;
}

export function refusal(reason: UsageRefusalReason, message: string): UsageRefusal {
  return { ok: false, reason, message };
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Input validation shared by check and record; returns a refusal or null. */
export function validateUsageInput(input: { tenant_id: unknown; unit: unknown }): UsageRefusal | null {
  if (typeof input.tenant_id !== 'string' || !UUID_RE.test(input.tenant_id)) return refusal('INVALID_INPUT', 'tenant_id must be a UUID');
  if (!isMeteredUnitKey(input.unit)) return refusal('UNKNOWN_UNIT', `unit must be one of ${METERED_UNIT_KEYS.join(', ')}`);
  return null;
}

export function validateRecordInput(input: UsageRecordInput, now: Date): UsageRefusal | null {
  const base = validateUsageInput(input);
  if (base !== null) return base;
  if (!Number.isSafeInteger(input.quantity) || input.quantity < 1 || input.quantity > USAGE_MAX_QUANTITY) {
    return refusal('INVALID_INPUT', `quantity must be an integer 1..${USAGE_MAX_QUANTITY}`);
  }
  if (typeof input.idempotency_key !== 'string' || input.idempotency_key.length < 1 || input.idempotency_key.length > 200) {
    return refusal('INVALID_INPUT', 'idempotency_key must be 1..200 characters');
  }
  if (typeof input.source_ref !== 'string' || input.source_ref.length < 1 || input.source_ref.length > 300) {
    return refusal('INVALID_INPUT', 'source_ref must be 1..300 characters');
  }
  if (input.occurred_at !== undefined) {
    const t = input.occurred_at instanceof Date ? input.occurred_at.getTime() : Number.NaN;
    if (!Number.isFinite(t)) return refusal('INVALID_INPUT', 'occurred_at must be a valid date');
    if (t > now.getTime() + USAGE_MAX_FUTURE_MS) return refusal('INVALID_INPUT', 'occurred_at is in the future');
    if (t < now.getTime() - USAGE_MAX_AGE_MS) return refusal('INVALID_INPUT', 'occurred_at is older than 35 days');
  }
  return null;
}

/** Test seam: the env the flag is read from and the clock (production binds neither). */
export const METERED_USAGE_OPTIONS = 'METERED_USAGE_OPTIONS';

export interface MeteredUsageOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly clock?: () => Date;
}
