// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of usage-ingest.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 (S5) — commerce's side of the product usage outboxes (served by
// commerce-service POST /internal/commerce/usage-events and GET /internal/commerce/usage/summary).
//
//   metering (caller ats only) → INSERT metering."UsageEvent" with source = 'ats', source_event_id = the outbox
//       event_id, occurred_at = the product's write time; ON CONFLICT (source, source_event_id) DO NOTHING →
//       recorded | duplicate. Exactly the row the ATS site wrote in-process before S5, plus its provenance.
//   ledger   (caller sign only) → the metered-usage ledger (USAGE_RECORDER = MeteredUsageService.record), exactly
//       as sign-service called it in-process before S5: idempotent on (tenant_id, idempotency_key) (replayed →
//       duplicate), priced at occurred_at; a refusal (UNIT_NOT_SOLD, PERIOD_CLOSED, IDEMPOTENCY_CONFLICT, …) is
//       answered `refused` with its stable reason — permanent, the relay logs it and does not retry.
//   a kind the caller may not send → refused `kind_not_allowed_for_caller`.
// Events are recorded one by one; a database error aborts the request (5xx) and the relay retries the whole batch
// — safe, every event is idempotent.

export type UsageIngestSource = 'ats' | 'sign';
