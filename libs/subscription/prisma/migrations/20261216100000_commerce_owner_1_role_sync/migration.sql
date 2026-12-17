-- COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + ruling RQ-1 (PO 2026-12-16), S4d — the identity side of an APPLIED governed
-- ROLE_GRANT / ROLE_REVOKE. commerce-service commits the change request APPLIED, then org-service applies the platform
-- role (roles/replace, governed platform mode, idempotent on change_request_id). This table records that second step:
-- one row per such request, written in the transaction that makes the request APPLIED.
--
--   role_sync_state       PENDING (written with the request) -> DONE | REFUSED (both terminal). PENDING -> PENDING
--                         counts a transient failure (the retry worker, with backoff).
--   role_sync_attempts    calls made to org-service (never decreases).
--   role_sync_last_error  the last transient failure, or the permanent refusal (REFUSED), bounded. Null once DONE.
--   role_sync_at          the last attempt.
--
-- ADD-only: a new table. It is a sibling of "CommercialChangeRequest", not 4 columns on it, because an APPLIED request
-- is immutable (guard_commercial_change_request: terminal states refuse every UPDATE), so a column there could not
-- record the later sync. Nothing existing changes. Append-only (DELETE refused). The guard below:
--   INSERT   PENDING, 0 attempts, no error, for a ROLE_GRANT / ROLE_REVOKE request that is APPLIED
--   UPDATE   change_request_id and created_at immutable, DONE / REFUSED immutable, attempts never decrease
--   DELETE   refused
-- Compensation: src/tests/fixtures/commerce-role-sync-compensating.sql. Design approval is not production migration
-- authority (ruling A0-C15).

CREATE TABLE "subscription"."CommercialRoleSync" (
    "change_request_id" UUID NOT NULL,
    "role_sync_state" TEXT NOT NULL,
    "role_sync_attempts" INTEGER NOT NULL DEFAULT 0,
    "role_sync_last_error" TEXT,
    "role_sync_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CommercialRoleSync_pkey" PRIMARY KEY ("change_request_id"),
    CONSTRAINT "CommercialRoleSync_state_check" CHECK ("role_sync_state" IN ('PENDING', 'DONE', 'REFUSED')),
    CONSTRAINT "CommercialRoleSync_attempts_check" CHECK ("role_sync_attempts" >= 0),
    CONSTRAINT "CommercialRoleSync_last_error_check" CHECK ("role_sync_last_error" IS NULL OR length("role_sync_last_error") <= 500),
    CONSTRAINT "CommercialRoleSync_done_check" CHECK ("role_sync_state" <> 'DONE' OR "role_sync_last_error" IS NULL),
    CONSTRAINT "CommercialRoleSync_change_request_id_fkey" FOREIGN KEY ("change_request_id")
        REFERENCES "subscription"."CommercialChangeRequest"("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "CommercialRoleSync_role_sync_state_updated_at_idx" ON "subscription"."CommercialRoleSync"("role_sync_state", "updated_at");

CREATE OR REPLACE FUNCTION "subscription"."guard_commercial_role_sync"()
RETURNS TRIGGER AS $$
DECLARE
    req RECORD;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'CommercialRoleSync is append-only (DELETE rejected)';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW."role_sync_state" <> 'PENDING' OR NEW."role_sync_attempts" <> 0 OR NEW."role_sync_last_error" IS NOT NULL THEN
            RAISE EXCEPTION 'CommercialRoleSync is created PENDING with no attempt (got %)', NEW."role_sync_state";
        END IF;
        SELECT "action_type", "state" INTO req FROM "subscription"."CommercialChangeRequest" WHERE "id" = NEW."change_request_id";
        IF NOT FOUND OR req."action_type" NOT IN ('ROLE_GRANT', 'ROLE_REVOKE') OR req."state" <> 'APPLIED' THEN
            RAISE EXCEPTION 'CommercialRoleSync needs an APPLIED ROLE_GRANT / ROLE_REVOKE change request';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW."change_request_id" IS DISTINCT FROM OLD."change_request_id" OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
        RAISE EXCEPTION 'CommercialRoleSync change_request_id and created_at are immutable';
    END IF;
    IF OLD."role_sync_state" IN ('DONE', 'REFUSED') THEN
        RAISE EXCEPTION 'CommercialRoleSync in terminal state % is immutable', OLD."role_sync_state";
    END IF;
    IF NEW."role_sync_attempts" < OLD."role_sync_attempts" THEN
        RAISE EXCEPTION 'CommercialRoleSync role_sync_attempts never decreases';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "commercial_role_sync_guard_insert"
    BEFORE INSERT ON "subscription"."CommercialRoleSync"
    FOR EACH ROW EXECUTE FUNCTION "subscription"."guard_commercial_role_sync"();

CREATE TRIGGER "commercial_role_sync_guard_update"
    BEFORE UPDATE ON "subscription"."CommercialRoleSync"
    FOR EACH ROW EXECUTE FUNCTION "subscription"."guard_commercial_role_sync"();

CREATE TRIGGER "commercial_role_sync_guard_delete"
    BEFORE DELETE ON "subscription"."CommercialRoleSync"
    FOR EACH ROW EXECUTE FUNCTION "subscription"."guard_commercial_role_sync"();
