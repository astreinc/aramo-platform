-- Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-3 — Sign owns every
-- one of its envelope files. CORE_REF (a document Sign pulled from the ATS by reference) is
-- retired from the sign schema. ADDITIVE ONLY: no column is dropped or renamed and no existing
-- row is changed by this migration.
-- splitDdl-safe: no semicolons in comment lines.
--
-- 1. source_mode defaults to OWNED (every new document is a PDF Sign stores in its own bucket).
-- 2. EnvelopeDocument_owned_only_check rejects every new CORE_REF row. It is added NOT VALID:
--    Postgres then checks every INSERT and every UPDATE from now on but does not scan the rows
--    that already exist, so the old CORE_REF rows may exist until the A3-6 copy job converts
--    them (its single conversion UPDATE sets source_mode = OWNED and the Sign-bucket
--    source_object_key, which passes both this check and EnvelopeDocument_source_shape_check).
--    No other write touches a CORE_REF row during the cut-over: document writes are frozen
--    (A3-6 step 2) and the new sign-service refuses to read a CORE_REF row (fail closed).
--
-- Cut-over order (A3-6): write freeze -> this migration -> copy job dry run -> copy (every
-- CORE_REF row becomes OWNED) -> verify (zero CORE_REF rows) -> then the operator runs
--   ALTER TABLE "sign"."EnvelopeDocument" VALIDATE CONSTRAINT "EnvelopeDocument_owned_only_check"
-- which proves, inside Postgres, that no CORE_REF row is left -> new services start.
-- On an empty database (CI, a new environment) the constraint holds for every row from the start.
-- The older EnvelopeDocument_source_mode_check (OWNED or CORE_REF) stays as it is.

ALTER TABLE "sign"."EnvelopeDocument" ALTER COLUMN "source_mode" SET DEFAULT 'OWNED';

ALTER TABLE "sign"."EnvelopeDocument"
  ADD CONSTRAINT "EnvelopeDocument_owned_only_check"
  CHECK ("source_mode" = 'OWNED') NOT VALID;
