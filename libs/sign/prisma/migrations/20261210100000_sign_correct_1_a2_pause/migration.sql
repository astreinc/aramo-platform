-- SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — pause signing while the sender corrects. ADDITIVE ONLY.
-- No existing row changes.
-- splitDdl-safe: no semicolons in comment lines.
--
-- SignEnvelopeCorrectionPause: at most one live pause per envelope (envelope_id is the key). The
-- correction editor starts it (under the envelope row lock, so it serializes with every signer
-- action), keeps it alive with a heartbeat, and Save / Cancel / an admin end it (the row is
-- deleted). A row whose expires_at has passed is not a pause (the editor went away). Kept in its
-- own table, not on SignatureEnvelope, so that heartbeats never bump the envelope revision (the
-- revision trigger fires on any envelope row update and the editor's Save carries If-Match).

CREATE TABLE "sign"."SignEnvelopeCorrectionPause" (
  "envelope_id" UUID        NOT NULL,
  "tenant_id"   UUID        NOT NULL,
  "paused_by"   UUID        NOT NULL,
  "paused_at"   TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at"  TIMESTAMPTZ NOT NULL,
  CONSTRAINT "SignEnvelopeCorrectionPause_pkey" PRIMARY KEY ("envelope_id"),
  CONSTRAINT "SignEnvelopeCorrectionPause_window_check" CHECK ("expires_at" > "paused_at"),
  CONSTRAINT "SignEnvelopeCorrectionPause_envelope_fkey" FOREIGN KEY ("envelope_id") REFERENCES "sign"."SignatureEnvelope" ("id") ON DELETE CASCADE
);
CREATE INDEX "SignEnvelopeCorrectionPause_tenant_idx" ON "sign"."SignEnvelopeCorrectionPause" ("tenant_id");
CREATE INDEX "SignEnvelopeCorrectionPause_expires_idx" ON "sign"."SignEnvelopeCorrectionPause" ("expires_at");
