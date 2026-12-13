-- Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 — SharePoint filing for an
-- organization. ADDITIVE ONLY: three new tables in the sign schema, organization level (keyed by
-- tenant, not by user). The per-user A6 tables are NOT reused (S-6). No existing column is altered.
-- splitDdl-safe: no semicolons in comment lines.
--
-- SignSharePointFiling      the ONE filing library a Sign admin chose (site, document library,
--                           optional folder path). One row per tenant. Agreements completed
--                           after configured_at are filed.
-- SignSharePointFilingJob   one filing job per (tenant, envelope): row lease, attempts (at most 8
--                           with backoff), status PENDING DONE SKIPPED FAILED (SKIPPED and FAILED
--                           are terminal and keep their reason).
-- SignSharePointFiledCopy   what was filed per (tenant, envelope, envelope document): the drive
--                           item id and web URL. Filing again replaces that item's content.
-- No document bytes and no PII: Microsoft ids, the file name and its URL only.

-- CreateTable
CREATE TABLE "sign"."SignSharePointFiling" (
    "tenant_id" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "site_id" TEXT NOT NULL,
    "site_name" TEXT NOT NULL,
    "drive_id" TEXT NOT NULL,
    "drive_name" TEXT NOT NULL,
    "folder_path" TEXT NOT NULL DEFAULT '',
    "configured_by" UUID NOT NULL,
    "configured_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignSharePointFiling_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateTable
CREATE TABLE "sign"."SignSharePointFilingJob" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "envelope_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leased_until" TIMESTAMPTZ,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignSharePointFilingJob_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignSharePointFilingJob_status_check" CHECK ("status" IN ('PENDING', 'DONE', 'SKIPPED', 'FAILED')),
    CONSTRAINT "SignSharePointFilingJob_attempts_check" CHECK ("attempts" >= 0 AND "attempts" <= 8)
);

-- CreateTable
CREATE TABLE "sign"."SignSharePointFiledCopy" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "envelope_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "site_id" TEXT NOT NULL,
    "drive_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "folder_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "web_url" TEXT,
    "filed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignSharePointFiledCopy_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SignSharePointFilingJob_envelope_key" ON "sign"."SignSharePointFilingJob"("tenant_id", "envelope_id");

-- CreateIndex
CREATE INDEX "SignSharePointFilingJob_due_idx" ON "sign"."SignSharePointFilingJob"("status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "SignSharePointFiledCopy_document_key" ON "sign"."SignSharePointFiledCopy"("tenant_id", "envelope_id", "document_id");

-- CreateIndex
CREATE INDEX "SignSharePointFiledCopy_envelope_idx" ON "sign"."SignSharePointFiledCopy"("tenant_id", "envelope_id");
