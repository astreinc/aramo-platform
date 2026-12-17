-- COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 + PO ruling F-3 (S5) — the Sign usage outbox.
--
-- sign-service no longer writes commerce's subscription."UsageLedgerEntry" in-process (R-1): the Sign metered
-- units (SMS / WhatsApp signing links, SMS one-time passcodes, ID verification — SIGN_USAGE_RECORDER_PORT) are
-- written here, and sign-service's relay delivers them to commerce POST /internal/commerce/usage-events (kind
-- ledger), which records them in the ledger, idempotent on the ledger's (tenant_id, idempotency_key) and priced at
-- occurred_at. Same shape as ats_usage."UsageOutbox" (libs/usage-outbox), rows never quarantine.

CREATE TABLE sign."UsageOutbox" (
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
  CONSTRAINT "UsageOutbox_kind_check" CHECK (kind = 'ledger'),
  CONSTRAINT "UsageOutbox_quantity_check" CHECK (quantity >= 1),
  CONSTRAINT "UsageOutbox_attempts_check" CHECK (attempts >= 0),
  CONSTRAINT "UsageOutbox_ledger_fields_check" CHECK (
    idempotency_key IS NOT NULL AND char_length(idempotency_key) BETWEEN 1 AND 200
    AND source_ref IS NOT NULL AND char_length(source_ref) BETWEEN 1 AND 200
  ),
  CONSTRAINT "UsageOutbox_last_error_check" CHECK (last_error IS NULL OR char_length(last_error) <= 500)
);

CREATE INDEX "UsageOutbox_due_idx" ON sign."UsageOutbox" (next_attempt_at, created_at);
CREATE INDEX "UsageOutbox_tenant_idx" ON sign."UsageOutbox" (tenant_id);
