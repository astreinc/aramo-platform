-- Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED, A3-2 — documents-service
-- holds templates only.
--
-- 1. TemplateVersion.source_artifact_id no longer points into the ATS's DocumentArtifact: the FK is
--    dropped. The column stays (ADD-not-rename) as the legacy pointer the A3-6 copy job converts.
-- 2. ADD TemplateVersion.source_template_asset_id: the UPLOADED_PDF source as a TemplateAsset of
--    kind SOURCE_PDF in the documents bucket (FK RESTRICT).
-- 3. TemplateAsset.asset_kind accepts SOURCE_PDF.
-- 4. The immutability function also freezes source_template_asset_id once the version leaves
--    DRAFT. The ONE exception is the copy job's conversion: NULL to a value while the row still
--    carries a legacy source_artifact_id.
-- 5. "Ever-activated versions are never deleted": the DOC-2 trigger fires BEFORE UPDATE only, and
--    the RESTRICT FKs from the ATS tables (which used to block deleting a used version) are gone
--    from the ATS's new home. A BEFORE DELETE trigger now refuses deleting a version that is ACTIVE
--    or RETIRED or was ever activated (activated_at set). A template whose version was ever
--    activated therefore cannot be deleted either (TemplateVersion.template_id RESTRICT), and a
--    document type with any template cannot be deleted (DocumentTemplate.document_type_id RESTRICT).
--
-- Rows are not changed. Re-runnable (IF [NOT] EXISTS guards). splitDdl-safe: no semicolons in comment lines.

ALTER TABLE "documents"."TemplateVersion" DROP CONSTRAINT IF EXISTS "TemplateVersion_source_artifact_id_fkey";

ALTER TABLE "documents"."TemplateVersion" ADD COLUMN IF NOT EXISTS "source_template_asset_id" UUID;

ALTER TABLE "documents"."TemplateVersion" DROP CONSTRAINT IF EXISTS "TemplateVersion_source_template_asset_id_fkey";
ALTER TABLE "documents"."TemplateVersion"
  ADD CONSTRAINT "TemplateVersion_source_template_asset_id_fkey"
  FOREIGN KEY ("source_template_asset_id") REFERENCES "documents"."TemplateAsset" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS "TemplateVersion_source_template_asset_id_idx" ON "documents"."TemplateVersion" ("source_template_asset_id");

ALTER TABLE "documents"."TemplateAsset" DROP CONSTRAINT "TemplateAsset_kind_check";
ALTER TABLE "documents"."TemplateAsset"
  ADD CONSTRAINT "TemplateAsset_kind_check" CHECK ("asset_kind" IN ('FONT', 'IMAGE', 'LOGO', 'SOURCE_PDF'));

CREATE OR REPLACE FUNCTION documents.enforce_template_version_immutability()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."tenant_id" IS DISTINCT FROM OLD."tenant_id"
     OR NEW."template_id" IS DISTINCT FROM OLD."template_id" THEN
    RAISE EXCEPTION 'TemplateVersion tenant_id and template_id are immutable (DOC-TEMPLATE-LIB-1 T-1)';
  END IF;
  IF OLD."status" IN ('ACTIVE', 'RETIRED') THEN
    IF NEW."field_schema" IS DISTINCT FROM OLD."field_schema"
       OR NEW."binding_schema" IS DISTINCT FROM OLD."binding_schema"
       OR NEW."render_schema_version" IS DISTINCT FROM OLD."render_schema_version"
       OR NEW."source_artifact_id" IS DISTINCT FROM OLD."source_artifact_id"
       OR NEW."version_number" IS DISTINCT FROM OLD."version_number" THEN
      RAISE EXCEPTION 'TemplateVersion is immutable after activation (DOC-2 R-2-3): content fields cannot change once ACTIVE or RETIRED';
    END IF;
    IF NEW."source_template_asset_id" IS DISTINCT FROM OLD."source_template_asset_id"
       AND NOT (OLD."source_template_asset_id" IS NULL AND OLD."source_artifact_id" IS NOT NULL) THEN
      RAISE EXCEPTION 'TemplateVersion is immutable after activation (A3-2): source_template_asset_id is set once, only to convert a legacy source_artifact_id';
    END IF;
  END IF;
  IF OLD."status" = 'ACTIVE' AND NEW."status" NOT IN ('ACTIVE', 'RETIRED') THEN
    RAISE EXCEPTION 'TemplateVersion ACTIVE may only transition to RETIRED (DOC-2 R-2-3), got %', NEW."status";
  END IF;
  IF OLD."status" = 'RETIRED' AND NEW."status" <> 'RETIRED' THEN
    RAISE EXCEPTION 'TemplateVersion RETIRED is terminal (DOC-TEMPLATE-LIB-1 T-1), got %', NEW."status";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION documents.refuse_activated_template_version_delete()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD."status" IN ('ACTIVE', 'RETIRED') OR OLD."activated_at" IS NOT NULL THEN
    RAISE EXCEPTION 'TemplateVersion % was activated and is never deleted (A3-2)', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS template_version_never_delete_activated ON "documents"."TemplateVersion";
CREATE TRIGGER template_version_never_delete_activated
  BEFORE DELETE ON "documents"."TemplateVersion"
  FOR EACH ROW EXECUTE FUNCTION documents.refuse_activated_template_version_delete();
