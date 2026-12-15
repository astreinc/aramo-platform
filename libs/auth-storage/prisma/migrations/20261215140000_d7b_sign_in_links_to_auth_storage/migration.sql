-- Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED §2 / R-2 / R-5 (S4b part 2) — the sign-in link
-- tables move from identity to auth_storage (auth-service owns them, D-3): identity."ExternalIdentity",
-- identity."ExternalIdentityIdp" and identity."PendingIdentityLink".
-- splitDdl-safe (the shared AUTH_STORAGE_MIGRATIONS set is applied by naive splitters that cut at a semicolon
-- ending a line): no semicolons in comment lines, and inside the double-dollar blocks every statement separator
-- LEADS its line, so each DO block reaches the database whole.
--
-- R-5 migration rules, in ONE migration (the runner applies the file in one transaction):
--   1. create the auth_storage tables (same columns, defaults, CHECKs, unique keys and indexes). The link's
--      user_id and the pending link's matched_user_id / code_target_user_id are UUID references only: NO
--      cross-schema foreign key to identity."User". The provider record keeps its FK to its link
--      (ON DELETE CASCADE), now inside auth_storage.
--   2. copy every row of the three tables, ids and timestamps preserved
--   3. verify each table: row count AND an md5 checksum over every column of every row, source vs copy
--   4. refuse (RAISE, the whole file rolls back, nothing moved) when any verification fails, or when an
--      auth_storage table already holds rows while its identity source still exists
--   5. drop the sources (provider records first, then links, then pending links). Their FK to
--      identity."User" goes with them.
-- A database with no identity."ExternalIdentity" (a fresh test database that applies the auth_storage set
-- alone, or a re-run after the move) gets the empty auth_storage tables and nothing else.
-- Returned shape: unchanged. No route returns a raw row of these tables (the auth-service sign-in link
-- routes answer their own V1 shapes, registered with the auth-service provider verifier
-- (pact/provider/src/verify.ts) through the auth-sign-in-links consumer states).

CREATE TABLE IF NOT EXISTS "auth_storage"."ExternalIdentity" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_subject" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "email_snapshot" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,
    CONSTRAINT "ExternalIdentity_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ExternalIdentity_provider_provider_subject_key" ON "auth_storage"."ExternalIdentity"("provider", "provider_subject");
CREATE INDEX IF NOT EXISTS "ExternalIdentity_user_id_idx" ON "auth_storage"."ExternalIdentity"("user_id");

CREATE TABLE IF NOT EXISTS "auth_storage"."ExternalIdentityIdp" (
    "external_identity_id" UUID NOT NULL,
    "idp" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ExternalIdentityIdp_pkey" PRIMARY KEY ("external_identity_id"),
    CONSTRAINT "ExternalIdentityIdp_external_identity_id_fkey" FOREIGN KEY ("external_identity_id") REFERENCES "auth_storage"."ExternalIdentity"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ExternalIdentityIdp_idp_check" CHECK ("idp" IN ('google', 'microsoft', 'apple'))
);

CREATE TABLE IF NOT EXISTS "auth_storage"."PendingIdentityLink" (
    "id" UUID NOT NULL,
    "handle_hash" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_subject" TEXT NOT NULL,
    "idp" TEXT NOT NULL,
    "email_snapshot" TEXT,
    "reason" TEXT NOT NULL,
    "matched_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "consumed_at" TIMESTAMPTZ(6),
    "code_hash" TEXT,
    "code_expires_at" TIMESTAMPTZ(6),
    "code_attempts" INTEGER NOT NULL DEFAULT 0,
    "code_target_user_id" UUID,
    "code_last_sent_at" TIMESTAMPTZ(6),
    "code_send_count" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "PendingIdentityLink_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PendingIdentityLink_idp_check" CHECK ("idp" IN ('google', 'microsoft', 'apple')),
    CONSTRAINT "PendingIdentityLink_reason_check" CHECK ("reason" IN ('user_not_provisioned', 'idp_identity_conflict'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "PendingIdentityLink_handle_hash_key" ON "auth_storage"."PendingIdentityLink"("handle_hash");
CREATE INDEX IF NOT EXISTS "PendingIdentityLink_expires_at_idx" ON "auth_storage"."PendingIdentityLink"("expires_at");
CREATE INDEX IF NOT EXISTS "PendingIdentityLink_code_target_user_id_idx" ON "auth_storage"."PendingIdentityLink"("code_target_user_id");

DO $$
DECLARE
  src_n BIGINT
  ; dst_n BIGINT
  ; src_md5 TEXT
  ; dst_md5 TEXT
; BEGIN
  IF to_regclass('identity."ExternalIdentity"') IS NULL THEN
    RETURN
  ; END IF
  ; IF EXISTS (SELECT 1 FROM "auth_storage"."ExternalIdentity")
     OR EXISTS (SELECT 1 FROM "auth_storage"."ExternalIdentityIdp")
     OR EXISTS (SELECT 1 FROM "auth_storage"."PendingIdentityLink") THEN
    RAISE EXCEPTION 'D-7(b) S4b part 2: auth_storage already holds sign-in link rows while identity."ExternalIdentity" still exists (refused, nothing moved)'
  ; END IF

  -- ExternalIdentity
  ; INSERT INTO "auth_storage"."ExternalIdentity" ("id", "provider", "provider_subject", "user_id", "email_snapshot", "created_at", "updated_at")
  SELECT "id", "provider", "provider_subject", "user_id", "email_snapshot", "created_at", "updated_at"
  FROM "identity"."ExternalIdentity"
  ; SELECT count(*) INTO src_n FROM "identity"."ExternalIdentity"
  ; SELECT count(*) INTO dst_n FROM "auth_storage"."ExternalIdentity"
  ; SELECT coalesce(md5(string_agg(md5(row("id", "provider", "provider_subject", "user_id", "email_snapshot", "created_at", "updated_at")::text), '' ORDER BY "id")), '')
    INTO src_md5 FROM "identity"."ExternalIdentity"
  ; SELECT coalesce(md5(string_agg(md5(row("id", "provider", "provider_subject", "user_id", "email_snapshot", "created_at", "updated_at")::text), '' ORDER BY "id")), '')
    INTO dst_md5 FROM "auth_storage"."ExternalIdentity"
  ; IF src_n <> dst_n OR src_md5 <> dst_md5 THEN
    RAISE EXCEPTION 'D-7(b) S4b part 2: ExternalIdentity copy verification failed (rows % vs %, checksum % vs %), nothing moved', src_n, dst_n, src_md5, dst_md5
  ; END IF

  -- ExternalIdentityIdp
  ; INSERT INTO "auth_storage"."ExternalIdentityIdp" ("external_identity_id", "idp", "created_at")
  SELECT "external_identity_id", "idp", "created_at"
  FROM "identity"."ExternalIdentityIdp"
  ; SELECT count(*) INTO src_n FROM "identity"."ExternalIdentityIdp"
  ; SELECT count(*) INTO dst_n FROM "auth_storage"."ExternalIdentityIdp"
  ; SELECT coalesce(md5(string_agg(md5(row("external_identity_id", "idp", "created_at")::text), '' ORDER BY "external_identity_id")), '')
    INTO src_md5 FROM "identity"."ExternalIdentityIdp"
  ; SELECT coalesce(md5(string_agg(md5(row("external_identity_id", "idp", "created_at")::text), '' ORDER BY "external_identity_id")), '')
    INTO dst_md5 FROM "auth_storage"."ExternalIdentityIdp"
  ; IF src_n <> dst_n OR src_md5 <> dst_md5 THEN
    RAISE EXCEPTION 'D-7(b) S4b part 2: ExternalIdentityIdp copy verification failed (rows % vs %, checksum % vs %), nothing moved', src_n, dst_n, src_md5, dst_md5
  ; END IF

  -- PendingIdentityLink
  ; INSERT INTO "auth_storage"."PendingIdentityLink" ("id", "handle_hash", "provider", "provider_subject", "idp", "email_snapshot", "reason", "matched_user_id", "created_at", "expires_at", "consumed_at", "code_hash", "code_expires_at", "code_attempts", "code_target_user_id", "code_last_sent_at", "code_send_count")
  SELECT "id", "handle_hash", "provider", "provider_subject", "idp", "email_snapshot", "reason", "matched_user_id", "created_at", "expires_at", "consumed_at", "code_hash", "code_expires_at", "code_attempts", "code_target_user_id", "code_last_sent_at", "code_send_count"
  FROM "identity"."PendingIdentityLink"
  ; SELECT count(*) INTO src_n FROM "identity"."PendingIdentityLink"
  ; SELECT count(*) INTO dst_n FROM "auth_storage"."PendingIdentityLink"
  ; SELECT coalesce(md5(string_agg(md5(row("id", "handle_hash", "provider", "provider_subject", "idp", "email_snapshot", "reason", "matched_user_id", "created_at", "expires_at", "consumed_at", "code_hash", "code_expires_at", "code_attempts", "code_target_user_id", "code_last_sent_at", "code_send_count")::text), '' ORDER BY "id")), '')
    INTO src_md5 FROM "identity"."PendingIdentityLink"
  ; SELECT coalesce(md5(string_agg(md5(row("id", "handle_hash", "provider", "provider_subject", "idp", "email_snapshot", "reason", "matched_user_id", "created_at", "expires_at", "consumed_at", "code_hash", "code_expires_at", "code_attempts", "code_target_user_id", "code_last_sent_at", "code_send_count")::text), '' ORDER BY "id")), '')
    INTO dst_md5 FROM "auth_storage"."PendingIdentityLink"
  ; IF src_n <> dst_n OR src_md5 <> dst_md5 THEN
    RAISE EXCEPTION 'D-7(b) S4b part 2: PendingIdentityLink copy verification failed (rows % vs %, checksum % vs %), nothing moved', src_n, dst_n, src_md5, dst_md5
  ; END IF

  ; DROP TABLE "identity"."ExternalIdentityIdp"
  ; DROP TABLE "identity"."ExternalIdentity"
  ; DROP TABLE "identity"."PendingIdentityLink"
; END
$$;

-- auth-service's own login (CP-10) reaches the tables. Every other group role is revoked by the role script
-- (deploy/db-roles/aramo-domain-roles.sql $auth_sign_in_links$), run last in the release (R-10 step 5).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aramo_auth_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "auth_storage"."ExternalIdentity", "auth_storage"."ExternalIdentityIdp", "auth_storage"."PendingIdentityLink" TO aramo_auth_rw
  ; END IF
; END
$$;
