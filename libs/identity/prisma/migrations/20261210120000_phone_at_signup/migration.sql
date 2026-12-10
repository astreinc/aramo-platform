-- PHONE-AT-SIGNUP-1 (LOCKED) A4 / A3 — the account holder's (Personal) or owner's (Business)
-- mobile number, recorded per PERSON at signup. Additive and nullable: existing users are not
-- backfilled or prompted (A7). phone_verified_at is set ONLY after a correct texted code;
-- a number SMS cannot reach is recorded with phone_verified_at NULL (A5).
ALTER TABLE "identity"."User" ADD COLUMN "phone_e164" TEXT;
ALTER TABLE "identity"."User" ADD COLUMN "phone_verified_at" TIMESTAMPTZ(6);
