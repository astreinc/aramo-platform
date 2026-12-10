-- PHONE-AT-SIGNUP-1 (LOCKED) A4 / A3 — the account holder's (Personal) or owner's (Business)
-- mobile number, recorded per PERSON at signup. Additive and nullable: existing users are not
-- backfilled or prompted (A7). phone_verified_at is set ONLY after a correct texted code;
-- a number SMS cannot reach is recorded with phone_verified_at NULL (A5).
ALTER TABLE "identity"."User" ADD COLUMN "phone_e164" TEXT;
ALTER TABLE "identity"."User" ADD COLUMN "phone_verified_at" TIMESTAMPTZ(6);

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
