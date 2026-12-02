-- SIGN-CORRECT-1 (LOCKED 6cb97ccd, 2026-12-01) — correct a sent envelope's recipients before
-- they act. ADDITIVE ONLY. No existing row changes.
-- splitDdl-safe: no semicolons in comment lines.
--
-- 1  Signer.status gains REMOVED: a recipient the sender removed after send keeps its row
--    (history, ledger and certificate) and is excluded from every signing, turn, invitation,
--    reminder and completion rule (@aramo/sign-client isSigningRecipient / isCopyRecipient).
-- 2  SignRecipientCorrection: append-only record of every correction (operation CHANGED |
--    REMOVED | ADDED, the previous and the new name and email, who and when). The certificate
--    and the sender history read it. UPDATE is rejected except the retention purge's
--    redaction (names and emails to [redacted], nothing else). DELETE is always rejected.
-- 3  ExecutedAccessGrant.revoked_at: a copy link of a corrected or removed copy recipient is
--    withdrawn (redemption refuses a revoked grant).
-- 4  NotificationDelivery kind RECIPIENT_REMOVED: the removed or replaced person is told they
--    no longer need to sign.

ALTER TABLE "sign"."Signer" DROP CONSTRAINT "Signer_status_check";
ALTER TABLE "sign"."Signer"
  ADD CONSTRAINT "Signer_status_check" CHECK ("status" IN ('PENDING', 'VIEWED', 'SIGNED', 'DECLINED', 'REMOVED'));

CREATE TABLE "sign"."SignRecipientCorrection" (
  "id"           UUID        NOT NULL,
  "tenant_id"    UUID        NOT NULL,
  "envelope_id"  UUID        NOT NULL,
  "signer_id"    UUID        NOT NULL,
  "operation"    TEXT        NOT NULL,
  "from_name"    TEXT,
  "from_email"   TEXT,
  "to_name"      TEXT,
  "to_email"     TEXT,
  "corrected_by" UUID        NOT NULL,
  "corrected_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SignRecipientCorrection_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SignRecipientCorrection_operation_check" CHECK ("operation" IN ('CHANGED', 'REMOVED', 'ADDED')),
  CONSTRAINT "SignRecipientCorrection_shape_check" CHECK (
    ("operation" = 'CHANGED' AND "from_name" IS NOT NULL AND "to_name" IS NOT NULL)
    OR ("operation" = 'REMOVED' AND "from_name" IS NOT NULL AND "to_name" IS NULL AND "to_email" IS NULL)
    OR ("operation" = 'ADDED' AND "to_name" IS NOT NULL AND "from_name" IS NULL AND "from_email" IS NULL)
  ),
  CONSTRAINT "SignRecipientCorrection_envelope_fkey" FOREIGN KEY ("envelope_id") REFERENCES "sign"."SignatureEnvelope" ("id") ON DELETE RESTRICT
);
CREATE INDEX "SignRecipientCorrection_envelope_idx" ON "sign"."SignRecipientCorrection" ("envelope_id", "corrected_at");
CREATE INDEX "SignRecipientCorrection_signer_idx" ON "sign"."SignRecipientCorrection" ("signer_id");
CREATE INDEX "SignRecipientCorrection_tenant_idx" ON "sign"."SignRecipientCorrection" ("tenant_id");

CREATE OR REPLACE FUNCTION sign.reject_recipient_correction_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.id = OLD.id AND NEW.tenant_id = OLD.tenant_id AND NEW.envelope_id = OLD.envelope_id
     AND NEW.signer_id = OLD.signer_id AND NEW.operation = OLD.operation
     AND NEW.corrected_by = OLD.corrected_by AND NEW.corrected_at = OLD.corrected_at
     AND (NEW.from_name IS NULL OR NEW.from_name = '[redacted]')
     AND (NEW.from_email IS NULL OR NEW.from_email = '[redacted]')
     AND (NEW.to_name IS NULL OR NEW.to_name = '[redacted]')
     AND (NEW.to_email IS NULL OR NEW.to_email = '[redacted]')
     AND (OLD.from_name IS NULL) = (NEW.from_name IS NULL)
     AND (OLD.from_email IS NULL) = (NEW.from_email IS NULL)
     AND (OLD.to_name IS NULL) = (NEW.to_name IS NULL)
     AND (OLD.to_email IS NULL) = (NEW.to_email IS NULL) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'SignRecipientCorrection is append-only (SIGN-CORRECT-1): only the retention redaction may update it, and nothing may delete it';
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER sign_recipient_correction_append_only
  BEFORE UPDATE OR DELETE ON "sign"."SignRecipientCorrection"
  FOR EACH ROW EXECUTE FUNCTION sign.reject_recipient_correction_mutation();

ALTER TABLE "sign"."ExecutedAccessGrant" ADD COLUMN "revoked_at" TIMESTAMPTZ;

ALTER TABLE "sign"."NotificationDelivery" DROP CONSTRAINT "NotificationDelivery_kind_check";
ALTER TABLE "sign"."NotificationDelivery"
  ADD CONSTRAINT "NotificationDelivery_kind_check"
  CHECK ("notification_kind" IN ('SIGNATURE_REQUEST', 'SIGNATURE_REMINDER', 'SIGNATURE_COMPLETED', 'SIGNATURE_DECLINED', 'SIGNATURE_EXPIRED', 'SIGNATURE_VOIDED', 'SIGNER_SIGNED', 'RECIPIENT_COPY', 'IDENTITY_VERIFICATION_FAILED', 'RECIPIENT_REMOVED'));
