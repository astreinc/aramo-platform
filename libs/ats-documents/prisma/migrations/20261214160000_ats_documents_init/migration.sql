-- Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the ATS's own
-- document schema, ats_documents (greenfield, additive: no existing object is touched).
--
-- The tables are the FINAL shape of their `documents` counterparts after every libs/documents
-- migration (DOC-1a init, DOC-2, DOC-1b association CASCADE, the PROVIDER_COMPLETION_EVIDENCE role,
-- the DECLINED status): same columns, CHECKs, uniques, indexes and same-schema FKs. Ids are kept by
-- the copy job, so no default changes.
--   No FK into `documents`: document_type_id and template_version_id are plain uuid values.
--   ADD document_type_key (Document, DocumentRequirement) and document_type_name (Document): the
--   type is stored with the row, so the readiness check reads only ats_documents.
-- Recreated on the new tables: the artifact/document invariant trigger, the DocumentEvent
-- append-only rule in its CURRENT form (S2 erasure allowance through consent.s2_authorized_record_ids,
-- no Sign clause), and trg_s2_guard_talent_write on DocumentAssociation and DocumentRequirement.
-- The libs/documents migrations stay in place (the ledger needs no re-key).
-- splitDdl-safe: no semicolons inside comment lines, function bodies dollar-quoted.

CREATE SCHEMA IF NOT EXISTS "ats_documents";

-- CreateTable Document
CREATE TABLE "ats_documents"."Document" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "document_type_id" UUID NOT NULL,
  "document_type_key" TEXT NOT NULL,
  "document_type_name" TEXT NOT NULL,
  "template_version_id" UUID,
  "title" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "execution_mode" TEXT NOT NULL,
  "current_revision_id" UUID,
  "source_kind" TEXT NOT NULL,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "prepared_at" TIMESTAMPTZ,
  "execution_started_at" TIMESTAMPTZ,
  "executed_at" TIMESTAMPTZ,
  "voided_at" TIMESTAMPTZ,
  "superseded_at" TIMESTAMPTZ,
  CONSTRAINT "Document_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Document_status_check" CHECK ("status" IN ('DRAFT', 'PREPARED', 'EXECUTION_PENDING', 'EXECUTED', 'VOIDED', 'EXPIRED', 'DECLINED', 'ARCHIVED')),
  CONSTRAINT "Document_execmode_check" CHECK ("execution_mode" IN ('NO_SIGNATURE', 'ACKNOWLEDGEMENT', 'SINGLE_SIGNATURE', 'MULTI_SIGNATURE')),
  CONSTRAINT "Document_source_kind_check" CHECK ("source_kind" IN ('TEMPLATE_GENERATED', 'UPLOADED', 'EXTERNAL_IMPORT')),
  CONSTRAINT "Document_document_type_key_check" CHECK (length("document_type_key") > 0)
);
CREATE INDEX "Document_tenant_id_idx" ON "ats_documents"."Document" ("tenant_id");
CREATE INDEX "Document_tenant_id_document_type_id_idx" ON "ats_documents"."Document" ("tenant_id", "document_type_id");
CREATE INDEX "Document_tenant_id_document_type_key_idx" ON "ats_documents"."Document" ("tenant_id", "document_type_key");

-- CreateTable DocumentRevision
CREATE TABLE "ats_documents"."DocumentRevision" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "document_id" UUID NOT NULL,
  "revision_number" INTEGER NOT NULL,
  "template_version_id" UUID,
  "render_manifest" JSONB,
  "source_artifact_id" UUID,
  "prepared_artifact_id" UUID,
  "content_sha256" TEXT,
  "mime_type" TEXT,
  "byte_size" INTEGER,
  "status" TEXT NOT NULL,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "frozen_at" TIMESTAMPTZ,
  CONSTRAINT "DocumentRevision_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DocumentRevision_document_id_revision_number_key" ON "ats_documents"."DocumentRevision" ("document_id", "revision_number");
CREATE INDEX "DocumentRevision_tenant_id_idx" ON "ats_documents"."DocumentRevision" ("tenant_id");
CREATE INDEX "DocumentRevision_tenant_id_document_id_idx" ON "ats_documents"."DocumentRevision" ("tenant_id", "document_id");

-- CreateTable DocumentArtifact
CREATE TABLE "ats_documents"."DocumentArtifact" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "revision_id" UUID NOT NULL,
  "document_id" UUID NOT NULL,
  "artifact_role" TEXT NOT NULL,
  "storage_profile_id" UUID,
  "storage_provider" TEXT NOT NULL,
  "storage_locator" TEXT NOT NULL,
  "provider_version_id" TEXT,
  "mime_type" TEXT NOT NULL,
  "byte_size" INTEGER NOT NULL,
  "sha256" TEXT NOT NULL,
  "immutability_state" TEXT NOT NULL,
  "retention_class" TEXT NOT NULL,
  "retain_until" TIMESTAMPTZ,
  "legal_hold" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "created_by" UUID NOT NULL,
  CONSTRAINT "DocumentArtifact_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DocumentArtifact_role_check" CHECK ("artifact_role" IN ('TEMPLATE_SOURCE', 'SOURCE_UPLOAD', 'RENDERED_UNSIGNED', 'EXECUTED', 'EXECUTION_CERTIFICATE', 'PREVIEW', 'ATTACHMENT', 'PROVIDER_COMPLETION_EVIDENCE')),
  CONSTRAINT "DocumentArtifact_immutability_check" CHECK ("immutability_state" IN ('MUTABLE', 'FROZEN'))
);
CREATE INDEX "DocumentArtifact_tenant_id_idx" ON "ats_documents"."DocumentArtifact" ("tenant_id");
CREATE INDEX "DocumentArtifact_tenant_id_revision_id_idx" ON "ats_documents"."DocumentArtifact" ("tenant_id", "revision_id");
CREATE INDEX "DocumentArtifact_tenant_id_document_id_idx" ON "ats_documents"."DocumentArtifact" ("tenant_id", "document_id");

-- CreateTable DocumentAssociation — the ONLY polymorphic table.
CREATE TABLE "ats_documents"."DocumentAssociation" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "document_id" UUID NOT NULL,
  "resource_type" TEXT NOT NULL,
  "resource_id" UUID NOT NULL,
  "relationship" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "created_by" UUID NOT NULL,
  CONSTRAINT "DocumentAssociation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DocumentAssociation_resource_type_check" CHECK ("resource_type" IN ('TALENT', 'REQUISITION', 'COMPANY', 'SUBMITTAL', 'OFFER', 'PLACEMENT', 'PURCHASE_ORDER', 'TENANT_ORGANIZATION', 'CONTACT')),
  CONSTRAINT "DocumentAssociation_relationship_check" CHECK ("relationship" IN ('SUBJECT', 'REGARDING', 'CLIENT', 'SUPPORTS', 'OWNER', 'ISSUER', 'COUNTERPARTY'))
);
CREATE UNIQUE INDEX "DocumentAssociation_unique_tuple" ON "ats_documents"."DocumentAssociation" ("tenant_id", "document_id", "resource_type", "resource_id", "relationship");
CREATE INDEX "DocumentAssociation_tenant_id_idx" ON "ats_documents"."DocumentAssociation" ("tenant_id");
CREATE INDEX "DocumentAssociation_tenant_resource_idx" ON "ats_documents"."DocumentAssociation" ("tenant_id", "resource_type", "resource_id");

-- CreateTable DocumentEvent — append-only.
CREATE TABLE "ats_documents"."DocumentEvent" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "document_id" UUID NOT NULL,
  "revision_id" UUID,
  "event_type" TEXT NOT NULL,
  "actor_type" TEXT NOT NULL,
  "actor_id" UUID,
  "correlation_id" UUID,
  "request_id" TEXT,
  "payload" JSONB,
  "occurred_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "DocumentEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DocumentEvent_actor_type_check" CHECK ("actor_type" IN ('USER', 'SYSTEM'))
);
CREATE INDEX "DocumentEvent_tenant_document_occurred_idx" ON "ats_documents"."DocumentEvent" ("tenant_id", "document_id", "occurred_at");
CREATE INDEX "DocumentEvent_tenant_occurred_idx" ON "ats_documents"."DocumentEvent" ("tenant_id", "occurred_at");

-- CreateTable OutboxEvent
CREATE TABLE "ats_documents"."OutboxEvent" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "event_type" TEXT NOT NULL,
  "event_payload" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "published_at" TIMESTAMPTZ,
  CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "OutboxEvent_published_at_idx" ON "ats_documents"."OutboxEvent" ("published_at");

-- CreateTable IdempotencyKey
CREATE TABLE "ats_documents"."IdempotencyKey" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "key" TEXT NOT NULL,
  "request_hash" TEXT NOT NULL,
  "response_status" INTEGER,
  "response_body" JSONB,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "IdempotencyKey_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "IdempotencyKey_tenant_id_key_key" ON "ats_documents"."IdempotencyKey" ("tenant_id", "key");

-- CreateTable DocumentRequirement — the generic requirement bridge (R12).
CREATE TABLE "ats_documents"."DocumentRequirement" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "document_type_id" UUID NOT NULL,
  "document_type_key" TEXT NOT NULL,
  "resource_type" TEXT NOT NULL,
  "resource_id" UUID NOT NULL,
  "relationship" TEXT,
  "status" TEXT NOT NULL,
  "satisfied_by_document_id" UUID,
  "waived_by" UUID,
  "waived_reason" TEXT,
  "waived_at" TIMESTAMPTZ,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "DocumentRequirement_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DocumentRequirement_resource_type_check" CHECK ("resource_type" IN ('TALENT', 'REQUISITION', 'COMPANY', 'SUBMITTAL', 'OFFER', 'PLACEMENT', 'PURCHASE_ORDER', 'TENANT_ORGANIZATION', 'CONTACT')),
  CONSTRAINT "DocumentRequirement_relationship_check" CHECK ("relationship" IS NULL OR "relationship" IN ('SUBJECT', 'REGARDING', 'CLIENT', 'SUPPORTS', 'OWNER', 'ISSUER', 'COUNTERPARTY')),
  CONSTRAINT "DocumentRequirement_status_check" CHECK ("status" IN ('UNSATISFIED', 'SATISFIED', 'WAIVED')),
  CONSTRAINT "DocumentRequirement_document_type_key_check" CHECK (length("document_type_key") > 0)
);
CREATE INDEX "DocumentRequirement_tenant_id_idx" ON "ats_documents"."DocumentRequirement" ("tenant_id");
CREATE INDEX "DocumentRequirement_tenant_resource_idx" ON "ats_documents"."DocumentRequirement" ("tenant_id", "resource_type", "resource_id");
CREATE INDEX "DocumentRequirement_tenant_id_document_type_id_idx" ON "ats_documents"."DocumentRequirement" ("tenant_id", "document_type_id");

-- CreateTable DocumentPacket — generic grouping of Documents.
CREATE TABLE "ats_documents"."DocumentPacket" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "packet_type" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "completed_at" TIMESTAMPTZ,
  CONSTRAINT "DocumentPacket_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DocumentPacket_status_check" CHECK ("status" IN ('OPEN', 'COMPLETED', 'CANCELLED'))
);
CREATE INDEX "DocumentPacket_tenant_id_idx" ON "ats_documents"."DocumentPacket" ("tenant_id");
CREATE INDEX "DocumentPacket_tenant_id_packet_type_idx" ON "ats_documents"."DocumentPacket" ("tenant_id", "packet_type");

-- CreateTable DocumentPacketItem — a Document's membership in a packet.
CREATE TABLE "ats_documents"."DocumentPacketItem" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "packet_id" UUID NOT NULL,
  "document_id" UUID NOT NULL,
  "sequence" INTEGER NOT NULL,
  "required" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "DocumentPacketItem_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DocumentPacketItem_packet_document_key" ON "ats_documents"."DocumentPacketItem" ("packet_id", "document_id");
CREATE INDEX "DocumentPacketItem_tenant_id_idx" ON "ats_documents"."DocumentPacketItem" ("tenant_id");
CREATE INDEX "DocumentPacketItem_packet_id_idx" ON "ats_documents"."DocumentPacketItem" ("packet_id");

-- Same-schema foreign keys (the final form of the documents ones, minus every FK into documents).
ALTER TABLE "ats_documents"."DocumentRevision"
  ADD CONSTRAINT "DocumentRevision_document_id_fkey"
  FOREIGN KEY ("document_id") REFERENCES "ats_documents"."Document" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ats_documents"."Document"
  ADD CONSTRAINT "Document_current_revision_id_fkey"
  FOREIGN KEY ("current_revision_id") REFERENCES "ats_documents"."DocumentRevision" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ats_documents"."DocumentArtifact"
  ADD CONSTRAINT "DocumentArtifact_revision_id_fkey"
  FOREIGN KEY ("revision_id") REFERENCES "ats_documents"."DocumentRevision" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ats_documents"."DocumentAssociation"
  ADD CONSTRAINT "DocumentAssociation_document_id_fkey"
  FOREIGN KEY ("document_id") REFERENCES "ats_documents"."Document" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ats_documents"."DocumentEvent"
  ADD CONSTRAINT "DocumentEvent_document_id_fkey"
  FOREIGN KEY ("document_id") REFERENCES "ats_documents"."Document" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ats_documents"."DocumentRequirement"
  ADD CONSTRAINT "DocumentRequirement_satisfied_by_document_id_fkey"
  FOREIGN KEY ("satisfied_by_document_id") REFERENCES "ats_documents"."Document" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ats_documents"."DocumentPacketItem"
  ADD CONSTRAINT "DocumentPacketItem_packet_id_fkey"
  FOREIGN KEY ("packet_id") REFERENCES "ats_documents"."DocumentPacket" ("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ats_documents"."DocumentPacketItem"
  ADD CONSTRAINT "DocumentPacketItem_document_id_fkey"
  FOREIGN KEY ("document_id") REFERENCES "ats_documents"."Document" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- DocumentEvent append-only immutability — the CURRENT documents rule (20261030040000), pointed at
-- ats_documents: UPDATE is rejected for every caller, DELETE is admitted ONLY under the S2
-- subject-bound erasure authorization for a document associated with the erased talent and with NO
-- other talent, that is not under legal hold and not inside retain_until.
CREATE OR REPLACE FUNCTION ats_documents.reject_document_event_mutation()
RETURNS TRIGGER AS $$
DECLARE
  v_ids UUID[];
BEGIN
  IF TG_OP = 'DELETE' AND COALESCE(current_setting('app.talent_erasure_run', true), '') <> '' THEN
    v_ids := consent.s2_authorized_record_ids(OLD.tenant_id);
    IF v_ids IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM ats_documents."DocumentAssociation" da
          WHERE da.document_id = OLD.document_id AND da.tenant_id = OLD.tenant_id
            AND da.resource_type = 'TALENT' AND da.resource_id = ANY (v_ids))
       AND NOT EXISTS (
         SELECT 1 FROM ats_documents."DocumentAssociation" da
          WHERE da.document_id = OLD.document_id
            AND da.resource_type = 'TALENT' AND da.resource_id <> ALL (v_ids))
       AND NOT EXISTS (
         SELECT 1 FROM ats_documents."DocumentArtifact" a
          WHERE a.document_id = OLD.document_id
            AND (a.legal_hold = true OR (a.retain_until IS NOT NULL AND a.retain_until > now())))
    THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'DocumentEvent is append-only (DOC-1a): UPDATE and DELETE are rejected';
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER document_event_append_only
  BEFORE UPDATE OR DELETE ON "ats_documents"."DocumentEvent"
  FOR EACH ROW EXECUTE FUNCTION ats_documents.reject_document_event_mutation();

-- DocumentArtifact denormalized document_id MUST equal the revision parent's document_id.
CREATE OR REPLACE FUNCTION ats_documents.enforce_artifact_document_invariant()
RETURNS TRIGGER AS $$
DECLARE
  parent_document_id UUID;
BEGIN
  SELECT r."document_id" INTO parent_document_id
  FROM "ats_documents"."DocumentRevision" r
  WHERE r."id" = NEW."revision_id";
  IF parent_document_id IS DISTINCT FROM NEW."document_id" THEN
    RAISE EXCEPTION 'DocumentArtifact.document_id (%) must equal revision parent document_id (%) (DOC-1a D2.2)', NEW."document_id", parent_document_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER document_artifact_document_invariant
  BEFORE INSERT OR UPDATE ON "ats_documents"."DocumentArtifact"
  FOR EACH ROW EXECUTE FUNCTION ats_documents.enforce_artifact_document_invariant();

-- S2 erasure write serialization (consent 20261016190000) — the same talent-keyed writer guard the
-- documents tables carry, on the polymorphic TALENT rows of the new tables.
CREATE TRIGGER trg_s2_guard_talent_write
  BEFORE INSERT OR UPDATE OF "resource_id", "resource_type" ON "ats_documents"."DocumentAssociation"
  FOR EACH ROW EXECUTE FUNCTION "consent".s2_guard_talent_write('resource_id', 'resource_type', 'TALENT');
CREATE TRIGGER trg_s2_guard_talent_write
  BEFORE INSERT OR UPDATE OF "resource_id", "resource_type" ON "ats_documents"."DocumentRequirement"
  FOR EACH ROW EXECUTE FUNCTION "consent".s2_guard_talent_write('resource_id', 'resource_type', 'TALENT');
