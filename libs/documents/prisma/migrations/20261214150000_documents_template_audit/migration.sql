-- Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a) — documents-service's OWN template
-- audit table. Template audit stops writing the identity ledger for events no organization sees
-- (Aramo default withdrawal, import, publish, delete and the Platform Admin document type changes).
-- Every template audit event lands here with its unchanged event name. Organization-visible events
-- (draft discarded, adopt, create, approve, select, clear, sync, fixed form hide or show) ALSO keep
-- their identity ledger row until org-service exposes an audit write contract (a listed Phase 4a
-- exception), so Org Home's audit log is unchanged.
-- Append-only: UPDATE and DELETE are rejected by trigger, as for DocumentEvent.
-- Additive and idempotent (IF NOT EXISTS). splitDdl-safe: no semicolons in comment lines.

CREATE TABLE IF NOT EXISTS "documents"."TemplateAuditEvent" (
  "id"            UUID         NOT NULL,
  "tenant_id"     UUID,
  "actor_id"      UUID,
  "actor_type"    TEXT         NOT NULL,
  "event_type"    TEXT         NOT NULL,
  "subject_id"    UUID         NOT NULL,
  "event_payload" JSONB        NOT NULL,
  "request_id"    TEXT,
  "created_at"    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT "TemplateAuditEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TemplateAuditEvent_event_type_check"
    CHECK ("event_type" LIKE 'identity.document_template.%' OR "event_type" LIKE 'identity.document_type.%')
);

CREATE INDEX IF NOT EXISTS "TemplateAuditEvent_tenant_created_idx"
  ON "documents"."TemplateAuditEvent" ("tenant_id", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "TemplateAuditEvent_created_idx"
  ON "documents"."TemplateAuditEvent" ("created_at" DESC, "id" DESC);

CREATE OR REPLACE FUNCTION documents.reject_template_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'TemplateAuditEvent is append-only (documents-service R-2): UPDATE and DELETE are rejected';
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_template_audit_append_only ON "documents"."TemplateAuditEvent";
CREATE TRIGGER trg_template_audit_append_only
  BEFORE UPDATE OR DELETE ON "documents"."TemplateAuditEvent"
  FOR EACH ROW EXECUTE FUNCTION documents.reject_template_audit_mutation();
