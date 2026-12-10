-- PHONE-AT-SIGNUP-1 (LOCKED) A3 — split from 20261210120000_phone_at_signup so harnesses that apply
-- only the User migrations (no SignupRequest table) stay valid.
-- A3 — the Business owner's number and its code, held on the signup request until the
-- organization is created. Only the SHA-256 of the code is stored (personal-otp.ts limits:
-- 6 digits, 10 minutes, 5 attempts, 60 s resend gap, 5 sends a day).
ALTER TABLE "identity"."SignupRequest" ADD COLUMN "owner_phone_e164" TEXT;
ALTER TABLE "identity"."SignupRequest" ADD COLUMN "phone_verified_at" TIMESTAMPTZ(6);
ALTER TABLE "identity"."SignupRequest" ADD COLUMN "phone_otp_hash" TEXT;
ALTER TABLE "identity"."SignupRequest" ADD COLUMN "phone_otp_expires_at" TIMESTAMPTZ(6);
ALTER TABLE "identity"."SignupRequest" ADD COLUMN "phone_otp_attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "identity"."SignupRequest" ADD COLUMN "phone_otp_last_sent_at" TIMESTAMPTZ(6);
-- The 24-hour send window: when it started and how many codes were sent in it.
ALTER TABLE "identity"."SignupRequest" ADD COLUMN "phone_otp_window_start" TIMESTAMPTZ(6);
ALTER TABLE "identity"."SignupRequest" ADD COLUMN "phone_otp_sends" INTEGER NOT NULL DEFAULT 0;
