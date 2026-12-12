-- SIGN-FREE-PARITY-1 A6 (LOCKED 380d2bd2) — save signed copies back to the cloud, one copy per
-- agreement. ADDITIVE ONLY: three new tables in the sign schema and one defaulted column on
-- SignUserSettings. No existing column is altered or renamed.
-- splitDdl-safe: no semicolons in comment lines.
--
-- SignCloudDocumentOrigin  R-1 — an envelope document was added from a cloud provider by this
--                          user. No file id and no file name (the source is never written to).
-- SignCloudAutoSave        R-2 — one auto-save job per (envelope, provider) with its outcome
--                          (PENDING DONE SKIPPED FAILED), attempts and the next try.
-- SignCloudSavedCopy       R-4 — the file a save made, per (envelope, user, provider, envelope
--                          document): saving again replaces that file's content.
-- SignUserSettings.cloud_save_back  R-3 — the user's switch (default on).
-- All three tables are convenience data: deleted on account close, privacy deletion and the
-- E-1 retention purge. Saved copies also go on disconnect.

-- CreateTable
CREATE TABLE "sign"."SignCloudDocumentOrigin" (
    "document_id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "envelope_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignCloudDocumentOrigin_pkey" PRIMARY KEY ("document_id"),
    CONSTRAINT "SignCloudDocumentOrigin_provider_check" CHECK ("provider" IN ('google_drive', 'onedrive', 'dropbox', 'box'))
);

-- CreateTable
CREATE TABLE "sign"."SignCloudAutoSave" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "envelope_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leased_until" TIMESTAMPTZ,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignCloudAutoSave_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignCloudAutoSave_provider_check" CHECK ("provider" IN ('google_drive', 'onedrive', 'dropbox', 'box')),
    CONSTRAINT "SignCloudAutoSave_status_check" CHECK ("status" IN ('PENDING', 'DONE', 'SKIPPED', 'FAILED'))
);

-- CreateTable
CREATE TABLE "sign"."SignCloudSavedCopy" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "envelope_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "document_id" UUID NOT NULL,
    "file_id" TEXT NOT NULL,
    "folder_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "web_url" TEXT,
    "saved_by" TEXT NOT NULL,
    "saved_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignCloudSavedCopy_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignCloudSavedCopy_provider_check" CHECK ("provider" IN ('google_drive', 'onedrive', 'dropbox', 'box')),
    CONSTRAINT "SignCloudSavedCopy_saved_by_check" CHECK ("saved_by" IN ('AUTO', 'MANUAL'))
);

-- CreateIndex
CREATE INDEX "SignCloudDocumentOrigin_envelope_idx" ON "sign"."SignCloudDocumentOrigin"("tenant_id", "envelope_id");

-- CreateIndex
CREATE INDEX "SignCloudDocumentOrigin_owner_idx" ON "sign"."SignCloudDocumentOrigin"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "SignCloudAutoSave_envelope_provider_key" ON "sign"."SignCloudAutoSave"("tenant_id", "envelope_id", "provider");

-- CreateIndex
CREATE INDEX "SignCloudAutoSave_due_idx" ON "sign"."SignCloudAutoSave"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "SignCloudAutoSave_owner_idx" ON "sign"."SignCloudAutoSave"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "SignCloudSavedCopy_document_key" ON "sign"."SignCloudSavedCopy"("tenant_id", "envelope_id", "user_id", "provider", "document_id");

-- CreateIndex
CREATE INDEX "SignCloudSavedCopy_owner_idx" ON "sign"."SignCloudSavedCopy"("tenant_id", "user_id", "provider");

-- AlterTable
ALTER TABLE "sign"."SignUserSettings" ADD COLUMN "cloud_save_back" BOOLEAN NOT NULL DEFAULT true;
