-- COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 (S5) — the ATS usage outbox.
--
-- The 13 ATS metering sites (selection, submittal, pipeline, submit-talent, signature-routing) write ONE row here in
-- the same transaction as their domain write (where the site has one), instead of inserting into
-- metering."UsageEvent" (commerce-owned, R-1). ats-service's relay claims rows (FOR UPDATE SKIP LOCKED, DB-time
-- lease), delivers them to commerce POST /internal/commerce/usage-events and deletes each row commerce answered
-- (recorded / duplicate / refused), a failed delivery keeps the row with a backoff. Rows never quarantine.
--
-- ats_usage is an ATS-owned schema: aramo_ats_rw reaches it through its all_except plan, the roles script lists it
-- in the all_except exclusions of aramo_auth_rw and aramo_platform_rw (deploy/db-roles/aramo-domain-roles.sql).
-- tenant_id is a UUID reference only (no cross-schema FK, Architecture §7.3).

CREATE SCHEMA IF NOT EXISTS ats_usage;

CREATE TABLE ats_usage."UsageOutbox" (
  event_id        UUID        NOT NULL,
  kind            TEXT        NOT NULL,
  tenant_id       UUID        NOT NULL,
  event_type      TEXT        NOT NULL,
  quantity        INTEGER     NOT NULL DEFAULT 1,
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  idempotency_key TEXT,
  source_ref      TEXT,
  attempts        INTEGER     NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_until     TIMESTAMPTZ,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "UsageOutbox_pkey" PRIMARY KEY (event_id),
  CONSTRAINT "UsageOutbox_kind_check" CHECK (kind = 'metering'),
  CONSTRAINT "UsageOutbox_quantity_check" CHECK (quantity >= 1),
  CONSTRAINT "UsageOutbox_attempts_check" CHECK (attempts >= 0),
  CONSTRAINT "UsageOutbox_ledger_fields_check" CHECK (idempotency_key IS NULL AND source_ref IS NULL),
  CONSTRAINT "UsageOutbox_last_error_check" CHECK (last_error IS NULL OR char_length(last_error) <= 500)
);

CREATE INDEX "UsageOutbox_due_idx" ON ats_usage."UsageOutbox" (next_attempt_at, created_at);
CREATE INDEX "UsageOutbox_tenant_idx" ON ats_usage."UsageOutbox" (tenant_id);
