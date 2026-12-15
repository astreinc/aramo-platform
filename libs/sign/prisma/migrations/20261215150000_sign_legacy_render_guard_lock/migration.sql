-- Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED (PO ruling 2026-12-15) — the archive guard
-- "sign".legacy_render_record_guard (sign migration 20261214190000_sign_a4_legacy_render_record) no longer
-- reads any schema but sign. Its DELETE path (2), account deletion of a PERSONAL tenant's never-sent rows,
-- was recognised by reading the organization's privacy-request ledger and tenant kind as the invoking role,
-- which kept a privilege of aramo_sign_rw outside sign. That check now runs in Sign's code: sign-service
-- re-reads the request and its subject from org-service (privacy-requests find + subject, caller sign),
-- decideLegacyRenderErasure (libs/sign) admits only an EXECUTING Aramo Sign DELETION request whose subject
-- tenant is PERSONAL, and SignLegacyRenderArchiveRepository.eraseUnenveloped then takes the tenant's
-- account-deletion lock in the same transaction as the DELETE
--   pg_advisory_xact_lock(hashtextextended('sign.legacy-render-erasure:' || tenant_id, 0))
-- This migration replaces the guard function only: path (2) admits a row with NO envelope while the
-- transaction holds that lock (the same pg_locks test as path 3). Paths (1) and (3), UPDATE / TRUNCATE
-- rejection, the triggers, the table and its grants are unchanged.
-- splitDdl-safe: no semicolons in comment lines, plain double-dollar quotes only.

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
  -- DELETE (2): account deletion of a PERSONAL tenant (never-sent rows only), under its lock (Sign decided).
  IF OLD.envelope_document_id IS NULL THEN
    v_key := hashtextextended('sign.legacy-render-erasure:' || OLD.tenant_id::text, 0);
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
  RAISE EXCEPTION 'LegacyRenderRecord is append-only: DELETE only through Sign erasure or retention purge' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
