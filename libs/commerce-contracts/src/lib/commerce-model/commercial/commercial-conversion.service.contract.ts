import { type BillingCommandRow } from '../billing/billing-command.service.contract.js';

import { type CommercialChangeApplicationRow } from './commercial-apply.service.contract.js';
import { type CommercialChangeRequestRow } from './commercial-change-request.service.contract.js';
import { type ConversionDirection, type ConversionReleaseState } from './commercial-conversion.js';
import { type ConversionReleaseRow } from './commercial-conversion.ledger.contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of commercial-conversion.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

/** The conversion as an operator reads it (the console is B3's). */
export type ConversionStatus =
  | 'NOT_APPLIED' // DRAFT / PENDING_APPROVAL / APPROVED / REJECTED / EXPIRED / WITHDRAWN
  | 'APPLY_FAILED'
  | 'RELEASED' // TO_SELF_SERVICE: an unconsumed release
  | 'CHECKOUT_STARTED' // TO_SELF_SERVICE: consumed by its one checkout, awaiting the provider-confirmed activation
  | 'RELEASE_EXPIRED'
  | 'CONVERTED' // TO_SELF_SERVICE: the governed row ended and the SELF_SERVICE row opened (webhook)
  | 'PENDING_PROVIDER' // TO_GOVERNED: the provider command is not confirmed yet (C-23)
  | 'COMPLETED';

 // TO_GOVERNED: the provider end was confirmed and the governed row is open (or kept)

export interface ConversionView {
  request: CommercialChangeRequestRow;
  direction: ConversionDirection | null;
  status: ConversionStatus;
  /** C-23 / TD-C1-9: true while a Stripe-owned operation of this request is not provider-confirmed. */
  pending_provider: boolean;
  release: (ConversionReleaseRow & { effective_state: ConversionReleaseState }) | null;
  commands: BillingCommandRow[];
  application: CommercialChangeApplicationRow | null;
}

export interface ConversionApplyResult extends ConversionView {
  /** The request was already applied or already pending-provider: nothing was written by this call. */
  replayed: boolean;
}
