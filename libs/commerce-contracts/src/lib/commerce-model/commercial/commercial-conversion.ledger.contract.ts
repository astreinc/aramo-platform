import { type ConversionFailureCode, type ConversionPayload, asConversionPayload, conversionPayloadErrors } from './commercial-conversion.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-conversion.ledger.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

export interface ConversionReleaseRow {
  id: string;
  change_request_id: string;
  tenant_id: string;
  product_key: string;
  governed_subscription_id: string;
  plan_id: string;
  plan_version_id: string;
  held_subscription_ref: string | null;
  state: string;
  expires_at: Date;
  intent_id: string | null;
  consumed_at: Date | null;
  self_service_subscription_id: string | null;
  converted_at: Date | null;
  expired_at: Date | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

/** A conversion step failed a re-check (rolled back by the apply path; recorded by the webhook path). */
export class ConversionFailure extends Error {
  constructor(
    readonly code: ConversionFailureCode,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(`conversion failed (${code})`);
    this.name = 'ConversionFailure';
  }
}

export interface ActivationTarget {
  plan_id: string;
  plan_version_id: string | null;
}

export interface ActivationReleaseVerdict {
  release: ConversionReleaseRow | null;
  /** The release binds this activation and every C-12 condition holds. */
  valid: boolean;
  /** Why a release that exists does not apply (empty when valid or when there is none). */
  reason: string;
}

export function conversionPayloadOf(req: { payload: unknown }): ConversionPayload {
  const p = req.payload as Record<string, unknown> | null;
  const errors = p === null || typeof p !== 'object' || Array.isArray(p) ? ['payload must be a JSON object'] : conversionPayloadErrors(p);
  if (errors.length > 0) throw new ConversionFailure('INVALID_PAYLOAD', { errors });
  return asConversionPayload(p as Record<string, unknown>);
}
