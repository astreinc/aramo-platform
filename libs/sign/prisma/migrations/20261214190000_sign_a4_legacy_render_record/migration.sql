-- Aramo-Documents-Service-Amendment-A4-Sign-Render-History-Moves-Into-Sign-v1_0-LOCKED A4-1 / A4-5
-- (D-1 to D-4 = a) — sign."LegacyRenderRecord", Sign's archive of the pre-A2 render records.
-- v1.1 (A4-3a) — every Sign-group file is copied into the Sign bucket, not only the never-enveloped
-- renders: sign_object_key is set on any DocumentArtifact row whose file was copied.
-- ADDITIVE ONLY: one new table, its guard function and triggers, and its grants. No existing
-- object is changed and no existing row is touched.
-- splitDdl-safe: no semicolons in comment lines, plain double-dollar quotes only.
--
-- What it holds (D-1, D-4): every Sign-group row of the 10 moving `documents` tables (the
-- documents the old ATS-side renderer made for Aramo Sign before A2, see
-- tools/documents-a3-cutover/cutover.lib.ts classify) WHOLE, as JSONB, written once by the A3-6
-- cut-over copy job (A4-2). Nothing else writes it and no UI or API reads it (D-3).
--   id                   the legacy row's own id (kept)
--   tenant_id            the legacy row's tenant
--   legacy_table         the moving table the row came from
--   legacy_document_id   the Sign-group document the row belongs to (NULL only for a row with no
--                        document link, e.g. a prefixed idempotency key whose response names none)
--   envelope_document_id the sign."EnvelopeDocument" that referenced the document or its revision
--                        (the classifier's refDocs rule), else NULL
--   sign_object_key      D-2 / A4-3a: for a DocumentArtifact, the Sign-bucket key its file was
--                        copied to (tenants/<tenant>/legacy-renders/<legacy_document_id>/<artifact_id>)
--                        NULL when the file was not copied because Sign's retention had already
--                        purged the envelope's documents (never re-introduced, A3 rule)
--   occurred_at          the legacy row's own time (occurred_at, else created_at)
--   row                  the full legacy row, every column, unchanged (to_jsonb)
--   row_md5              md5 of the row's canonical text (jsonb text output), proven by verify
--   archived_at          when the copy job wrote it
-- Unique key (legacy_table, id): the copy is resumable with ON CONFLICT DO NOTHING.
--
-- Protection (A4-1). UPDATE and TRUNCATE are rejected for every caller. DELETE is admitted ONLY
-- inside one of Sign's EXISTING erasure / purge paths, each recognised by the database state that
-- path already holds (no new authorization model):
--   (1) retention purge (Retention and Purge W4, SignPurgeRepository.execute) — the row's envelope
--       purge is QUEUED and DUE at a metadata level, the same "sign".envelope_purge_due window the
--       other Sign guards admit (the archive row carries the render's title and author, i.e.
--       metadata, so it goes with the envelope's metadata, never at a DOCUMENTS-only purge)
--   (2) account deletion (M-A7 / M-A8 privacy execution) — a row with NO envelope (never sent) of
--       a PERSONAL tenant whose Aramo Sign DELETION privacy request is EXECUTING (the state
--       SignPrivacyExecutionService requires before it deletes the tenant's never-sent drafts)
--   (3) the Sign-owned talent-erasure contract (Sign Domain Isolation V1 R-3) — an archived
--       IdempotencyKey / OutboxEvent row (the replay caches and outbox events that contract
--       erases) while the transaction holds that contract's tenant erasure lock
--       pg_advisory_xact_lock(hashtextextended('sign.talent-erasure:' || tenant_id, 0))
-- Every other DELETE is rejected.
--
-- Access (A4-1). The cut-over runs as the migration owner (RELEASE-box v2.8 A3-5), which owns the
-- table. Of the group roles only aramo_sign_rw reaches it: PUBLIC and every other group role
-- that exists are revoked here, and deploy/db-roles/aramo-domain-roles.sql re-revokes and proves
-- it on every run (aramo_platform_rw otherwise reaches every sign table by design).

CREATE TABLE "sign"."LegacyRenderRecord" (
    "id"                   UUID NOT NULL,
    "tenant_id"            UUID NOT NULL,
    "legacy_table"         TEXT NOT NULL,
    "legacy_document_id"   UUID,
    "envelope_document_id" UUID,
    "sign_object_key"      TEXT,
    "occurred_at"          TIMESTAMPTZ NOT NULL,
    "row"                  JSONB NOT NULL,
    "row_md5"              TEXT NOT NULL,
    "archived_at"          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LegacyRenderRecord_pkey" PRIMARY KEY ("legacy_table", "id"),
    CONSTRAINT "LegacyRenderRecord_legacy_table_check" CHECK ("legacy_table" IN (
      'Document', 'DocumentRevision', 'DocumentArtifact', 'DocumentEvent', 'DocumentAssociation',
      'DocumentRequirement', 'DocumentPacket', 'DocumentPacketItem', 'IdempotencyKey', 'OutboxEvent')),
    CONSTRAINT "LegacyRenderRecord_row_md5_check" CHECK ("row_md5" = md5("row"::text)),
    CONSTRAINT "LegacyRenderRecord_row_identity_check" CHECK (
      jsonb_typeof("row") = 'object' AND ("row" ->> 'id') = "id"::text AND ("row" ->> 'tenant_id') = "tenant_id"::text),
    CONSTRAINT "LegacyRenderRecord_object_key_check" CHECK (
      "sign_object_key" IS NULL
      OR ("legacy_table" = 'DocumentArtifact' AND "legacy_document_id" IS NOT NULL
          AND "sign_object_key" = 'tenants/' || "tenant_id"::text || '/legacy-renders/' || "legacy_document_id"::text || '/' || "id"::text))
);

CREATE INDEX "LegacyRenderRecord_tenant_document_idx" ON "sign"."LegacyRenderRecord" ("tenant_id", "legacy_document_id");
CREATE INDEX "LegacyRenderRecord_envelope_document_idx" ON "sign"."LegacyRenderRecord" ("envelope_document_id");

CREATE OR REPLACE FUNCTION "sign".legacy_render_record_guard()
RETURNS TRIGGER AS $$
DECLARE
  v_envelope UUID;
  v_key BIGINT;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'LegacyRenderRecord is append-only: TRUNCATE is rejected' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'LegacyRenderRecord is append-only: UPDATE is rejected' USING ERRCODE = 'check_violation';
  END IF;
  -- DELETE (1): the retention purge of the row's envelope, due at a metadata level.
  IF OLD.envelope_document_id IS NOT NULL THEN
    SELECT d.envelope_id INTO v_envelope
      FROM "sign"."EnvelopeDocument" d
     WHERE d.id = OLD.envelope_document_id AND d.tenant_id = OLD.tenant_id;
    IF v_envelope IS NOT NULL AND "sign".envelope_purge_due(v_envelope, 'DOCUMENTS_AND_METADATA') THEN
      RETURN OLD;
    END IF;
  END IF;
  -- DELETE (3): the talent-erasure contract (replay caches and outbox events), under its lock.
  IF OLD.legacy_table IN ('IdempotencyKey', 'OutboxEvent') THEN
    v_key := hashtextextended('sign.talent-erasure:' || OLD.tenant_id::text, 0);
    IF EXISTS (
      SELECT 1 FROM pg_locks l
       WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.granted
         AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
         AND l.classid = ((v_key >> 32) & 4294967295)::oid
         AND l.objid = (v_key & 4294967295)::oid
         AND l.objsubid = 1) THEN
      RETURN OLD;
    END IF;
  END IF;
  -- DELETE (2): account deletion of a PERSONAL tenant (never-sent rows only).
  IF OLD.envelope_document_id IS NULL THEN
    IF EXISTS (
      SELECT 1
        FROM identity."PrivacyRequest" p
        JOIN identity."Tenant" t ON t.id = p.subject_tenant_id
       WHERE p.subject_tenant_id = OLD.tenant_id
         AND p.product = 'SIGN' AND p.request_type = 'DELETION' AND p.status = 'EXECUTING'
         AND t.kind = 'PERSONAL') THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'LegacyRenderRecord is append-only: DELETE only through Sign erasure or retention purge' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER legacy_render_record_guard
  BEFORE UPDATE OR DELETE ON "sign"."LegacyRenderRecord"
  FOR EACH ROW EXECUTE FUNCTION "sign".legacy_render_record_guard();

CREATE TRIGGER legacy_render_record_no_truncate
  BEFORE TRUNCATE ON "sign"."LegacyRenderRecord"
  FOR EACH STATEMENT EXECUTE FUNCTION "sign".legacy_render_record_guard();

REVOKE ALL ON TABLE "sign"."LegacyRenderRecord" FROM PUBLIC;

DO $$
DECLARE
  r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['aramo_ats_rw', 'aramo_auth_rw', 'aramo_platform_rw', 'aramo_org_rw', 'aramo_documents_rw'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE "sign"."LegacyRenderRecord" FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aramo_sign_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "sign"."LegacyRenderRecord" TO aramo_sign_rw;
  END IF;
END
$$;
