import { type WebhookResult } from './subscription-lifecycle.service.contract.js';
// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of billing-webhook-inbox.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-C1 (PBD §5.2 row C1 "webhook inbox"; Conversion Rule C-22) — the durable receipt of every
// VERIFIED provider event, before it is processed.
//
//   receive  the signature is already verified by the caller (the provider adapter). The verified
//            ENVELOPE (event id, type, created, subscription / session ref) is stored — never the
//            raw payload: processing always re-fetches provider state. The row is claimed with a
//            lease (one autocommit statement) and processed through SubscriptionLifecycleService
//            .handleEvent, unchanged: the A6 hold, the BillingEvent dedupe and outcome evidence,
//            and (C1) the command confirmation all run there. A failure is recorded FAILED and
//            rethrown (the route answers 5xx so the provider redelivers); nothing is dropped.
//   duplicate / concurrent delivery  the second delivery finds the row PROCESSED, or PROCESSING
//            under a live lease, and answers DUPLICATE without processing.
//   drain    the worker re-processes RECEIVED rows left by a crash, FAILED rows whose backoff has
//            elapsed (up to INBOX_MAX_AUTOMATIC_ATTEMPTS; a provider redelivery may always retry),
//            and PROCESSING rows whose lease expired.

/** Automatic drain attempts before a FAILED row waits for a provider redelivery or an operator. */
export const INBOX_MAX_AUTOMATIC_ATTEMPTS = 10;

export interface BillingWebhookInboxRow {
  id: string;
  provider: string;
  provider_event_id: string;
  event_type: string;
  event_created_at: Date;
  subscription_ref: string | null;
  checkout_session_ref: string | null;
  /** CCP-C4 — the provider object the event concerns (a billing adjustment's), or null. */
  object_ref: string | null;
  product_key: string;
  status: string;
  attempts: number;
  lease_until: Date | null;
  next_attempt_at: Date | null;
  outcome: string | null;
  detail: string | null;
  last_error: string | null;
  received_at: Date;
  processed_at: Date | null;
  updated_at: Date;
}

export const BILLING_WEBHOOK_INBOX_STATUSES = ['RECEIVED', 'PROCESSING', 'PROCESSED', 'FAILED'] as const;

export type BillingWebhookInboxStatus = (typeof BILLING_WEBHOOK_INBOX_STATUSES)[number];

export class BillingWebhookInboxQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BillingWebhookInboxQueryError';
  }
}

export interface DrainTally {
  claimed: number;
  processed: number;
  failed: number;
  results: WebhookResult[];
}
