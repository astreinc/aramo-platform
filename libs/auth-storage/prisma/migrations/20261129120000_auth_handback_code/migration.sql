-- AUTH-SIGNIN-1 Amendment A1 (Central Sign-in Return, LOCKED 2026-11-29) A1-3.4.
-- ADDITIVE ONLY: one new auth_storage table. No existing table or column is altered.
-- AuthHandbackCode — the single-use hand-back from the central sign-in relay to an
-- organization host (one-way hashes, 60-second TTL, consumed once).
-- splitDdl-safe: no semicolons in comment lines.

-- CreateTable
CREATE TABLE "auth_storage"."AuthHandbackCode" (
    "code_hash" TEXT NOT NULL,
    "nonce_hash" TEXT NOT NULL,
    "target_host" TEXT NOT NULL,
    "context_id" UUID NOT NULL,
    "consumer_type" TEXT NOT NULL,
    "principal_id" UUID NOT NULL,
    "return_to" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "consumed_at" TIMESTAMPTZ,

    CONSTRAINT "AuthHandbackCode_pkey" PRIMARY KEY ("code_hash")
);

-- CreateIndex
CREATE INDEX "AuthHandbackCode_expires_at_idx" ON "auth_storage"."AuthHandbackCode"("expires_at");
