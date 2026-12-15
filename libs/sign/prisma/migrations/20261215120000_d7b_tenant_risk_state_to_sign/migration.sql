-- Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED §2 / R-5 (S4b) — the Personal risk state
-- moves from identity."TenantRiskState" to sign."TenantRiskState" (Sign owns it, D-3).
-- splitDdl-safe: no semicolons in comment lines, plain double-dollar quotes only.
--
-- R-5 migration rules, in ONE migration (the runner applies the file in one transaction):
--   1. create the Sign table (same columns, defaults, CHECKs and index, with NO cross-schema FK to
--      identity."Tenant": tenant_id is a UUID reference only)
--   2. copy every row, ids and timestamps preserved
--   3. verify: row count AND an md5 checksum over every column of every row, source vs copy
--   4. refuse (RAISE, the whole file rolls back, nothing moved) when the verification fails
--   5. drop the source (its FK to identity."Tenant" goes with it)
-- A database with no identity."TenantRiskState" (a fresh test database that applies the Sign set
-- alone) gets the empty Sign table and nothing else.
-- Returned shape: unchanged (the same columns, now in `sign`). Registered with the Sign provider
-- verifier (pact/provider/src/verify-sign.ts) through the personal-risk consumer states.

CREATE TABLE IF NOT EXISTS "sign"."TenantRiskState" (
    "tenant_id" UUID NOT NULL,
    "state" TEXT NOT NULL,
    "step_up_required" BOOLEAN NOT NULL DEFAULT false,
    "review_pending" BOOLEAN NOT NULL DEFAULT false,
    "phone_e164" TEXT,
    "phone_verified_at" TIMESTAMPTZ(6),
    "restricted_until" TIMESTAMPTZ(6),
    "reason" TEXT,
    "decided_by" UUID,
    "step_up_cleared_by" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "step_up_code_hash" TEXT,
    "step_up_code_phone_e164" TEXT,
    "step_up_code_expires_at" TIMESTAMPTZ(6),
    "step_up_code_attempts" INTEGER NOT NULL DEFAULT 0,
    "step_up_code_last_sent_at" TIMESTAMPTZ(6),
    "step_up_code_window_start" TIMESTAMPTZ(6),
    "step_up_code_sends" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "TenantRiskState_pkey" PRIMARY KEY ("tenant_id"),
    CONSTRAINT "TenantRiskState_state_check" CHECK ("state" IN ('clear', 'review', 'restricted', 'closed')),
    CONSTRAINT "TenantRiskState_step_up_cleared_by_check" CHECK ("step_up_cleared_by" IS NULL OR "step_up_cleared_by" IN ('review'))
);
CREATE INDEX IF NOT EXISTS "TenantRiskState_state_idx" ON "sign"."TenantRiskState"("state");

DO $$
DECLARE
  src_n BIGINT;
  dst_n BIGINT;
  src_md5 TEXT;
  dst_md5 TEXT;
BEGIN
  IF to_regclass('identity."TenantRiskState"') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM "sign"."TenantRiskState") THEN
    RAISE EXCEPTION 'D-7(b) S4b: sign."TenantRiskState" already holds rows while identity."TenantRiskState" still exists (refused, nothing moved)';
  END IF;

  INSERT INTO "sign"."TenantRiskState" (
    "tenant_id", "state", "step_up_required", "review_pending", "phone_e164", "phone_verified_at",
    "restricted_until", "reason", "decided_by", "step_up_cleared_by", "created_at", "updated_at",
    "step_up_code_hash", "step_up_code_phone_e164", "step_up_code_expires_at", "step_up_code_attempts",
    "step_up_code_last_sent_at", "step_up_code_window_start", "step_up_code_sends")
  SELECT
    "tenant_id", "state", "step_up_required", "review_pending", "phone_e164", "phone_verified_at",
    "restricted_until", "reason", "decided_by", "step_up_cleared_by", "created_at", "updated_at",
    "step_up_code_hash", "step_up_code_phone_e164", "step_up_code_expires_at", "step_up_code_attempts",
    "step_up_code_last_sent_at", "step_up_code_window_start", "step_up_code_sends"
  FROM "identity"."TenantRiskState";

  SELECT count(*) INTO src_n FROM "identity"."TenantRiskState";
  SELECT count(*) INTO dst_n FROM "sign"."TenantRiskState";
  SELECT coalesce(md5(string_agg(md5(row(
      "tenant_id", "state", "step_up_required", "review_pending", "phone_e164", "phone_verified_at",
      "restricted_until", "reason", "decided_by", "step_up_cleared_by", "created_at", "updated_at",
      "step_up_code_hash", "step_up_code_phone_e164", "step_up_code_expires_at", "step_up_code_attempts",
      "step_up_code_last_sent_at", "step_up_code_window_start", "step_up_code_sends")::text), '' ORDER BY "tenant_id")), '')
    INTO src_md5 FROM "identity"."TenantRiskState";
  SELECT coalesce(md5(string_agg(md5(row(
      "tenant_id", "state", "step_up_required", "review_pending", "phone_e164", "phone_verified_at",
      "restricted_until", "reason", "decided_by", "step_up_cleared_by", "created_at", "updated_at",
      "step_up_code_hash", "step_up_code_phone_e164", "step_up_code_expires_at", "step_up_code_attempts",
      "step_up_code_last_sent_at", "step_up_code_window_start", "step_up_code_sends")::text), '' ORDER BY "tenant_id")), '')
    INTO dst_md5 FROM "sign"."TenantRiskState";
  IF src_n <> dst_n OR src_md5 <> dst_md5 THEN
    RAISE EXCEPTION 'D-7(b) S4b: TenantRiskState copy verification failed (rows % vs %, checksum % vs %), nothing moved', src_n, dst_n, src_md5, dst_md5;
  END IF;

  DROP TABLE "identity"."TenantRiskState";
END
$$;

-- Sign's own login (CP-10) reaches the table. Every other group role is revoked by the role script
-- (deploy/db-roles/aramo-domain-roles.sql $sign_risk_state$), run last in the release (R-10 step 5).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aramo_sign_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "sign"."TenantRiskState" TO aramo_sign_rw;
  END IF;
END
$$;
