-- COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 (S5) — the usage ingest (ADD-only).
--
-- Usage from a product outbox arrives through commerce POST /internal/commerce/usage-events. Each ingested row
-- carries its provenance: source = the verified commerce caller ('ats'), source_event_id = the outbox event_id —
-- unique together, so a relay retry after a lost answer records nothing new. Rows written in-process by commerce
-- itself (AllowanceService.consume) and every row before S5 keep both NULL.
-- recorded_at = when commerce recorded the row (occurred_at stays the product's write time): the tenant-reset
-- usage summary (F-2) counts as of the reset's start on recorded_at, so usage delivered during a reset never moves
-- its PRESERVE count. Existing rows take their occurred_at.

ALTER TABLE metering."UsageEvent"
  ADD COLUMN source          TEXT,
  ADD COLUMN source_event_id UUID,
  ADD COLUMN recorded_at     TIMESTAMPTZ;

UPDATE metering."UsageEvent" SET recorded_at = occurred_at WHERE recorded_at IS NULL;

ALTER TABLE metering."UsageEvent"
  ALTER COLUMN recorded_at SET DEFAULT NOW(),
  ALTER COLUMN recorded_at SET NOT NULL,
  ADD CONSTRAINT "UsageEvent_source_pair_check" CHECK ((source IS NULL) = (source_event_id IS NULL)),
  ADD CONSTRAINT "UsageEvent_source_check" CHECK (source IS NULL OR source IN ('ats', 'sign'));

CREATE UNIQUE INDEX "UsageEvent_source_event_key" ON metering."UsageEvent" (source, source_event_id);
CREATE INDEX "UsageEvent_tenant_recorded_idx" ON metering."UsageEvent" (tenant_id, recorded_at);
