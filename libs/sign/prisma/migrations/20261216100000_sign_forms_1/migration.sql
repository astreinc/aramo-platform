-- Aramo-Sign-Forms-1-Directive-v1_0-LOCKED (b4154667) R-1 — Sign Forms: a template published as a
-- PUBLIC signing link. ADDITIVE ONLY: three new tables in the sign schema and one widened CHECK
-- (SigningSession.origin gains FORM). No existing column is altered or renamed.
-- splitDdl-safe: no semicolons in comment lines.
--
-- SignForm                 the published form (template + pinned version, presets, limits, status).
--                          The link token is HMAC(server secret, id + link_nonce): only its hash is
--                          stored and used to find the form (the publisher can copy the link again).
-- SignFormResponse         one response per verified respondent (email HASH only, no PII)
-- SignFormEmailChallenge   the pre-envelope email code (code HASH and email HASH only)

-- CreateTable
CREATE TABLE "sign"."SignForm" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "owner_user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "template_ref" UUID NOT NULL,
    "template_version_ref" UUID NOT NULL,
    "respondent_role_key" TEXT NOT NULL,
    "preset_recipients" JSONB NOT NULL DEFAULT '[]',
    "preset_cc" JSONB NOT NULL DEFAULT '[]',
    "preset_values" JSONB NOT NULL DEFAULT '{}',
    "routing_mode" TEXT NOT NULL DEFAULT 'SEQUENTIAL',
    "max_responses" INTEGER NOT NULL DEFAULT 100,
    "responses_used" INTEGER NOT NULL DEFAULT 0,
    "valid_until" TIMESTAMPTZ,
    "duplicate_window_days" INTEGER NOT NULL DEFAULT 7,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "pause_reason" TEXT,
    "paused_notice_at" TIMESTAMPTZ,
    "link_nonce" TEXT NOT NULL,
    "link_token_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignForm_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignForm_name_check" CHECK (char_length("name") BETWEEN 1 AND 200),
    CONSTRAINT "SignForm_respondent_role_check" CHECK (char_length("respondent_role_key") BETWEEN 1 AND 40),
    CONSTRAINT "SignForm_routing_mode_check" CHECK ("routing_mode" IN ('PARALLEL', 'SEQUENTIAL')),
    CONSTRAINT "SignForm_max_responses_check" CHECK ("max_responses" BETWEEN 1 AND 10000),
    CONSTRAINT "SignForm_responses_used_check" CHECK ("responses_used" >= 0),
    CONSTRAINT "SignForm_duplicate_window_check" CHECK ("duplicate_window_days" BETWEEN 0 AND 90),
    CONSTRAINT "SignForm_status_check" CHECK ("status" IN ('ACTIVE', 'PAUSED', 'CLOSED')),
    CONSTRAINT "SignForm_pause_reason_check" CHECK (
      ("status" = 'PAUSED' AND "pause_reason" IN ('manual', 'owner_unavailable', 'template_changed', 'allowance_exhausted'))
      OR ("status" <> 'PAUSED' AND "pause_reason" IS NULL)
    ),
    CONSTRAINT "SignForm_link_nonce_check" CHECK ("link_nonce" ~ '^[A-Za-z0-9_-]{43}$'),
    CONSTRAINT "SignForm_link_token_hash_check" CHECK ("link_token_hash" ~ '^[0-9a-f]{64}$')
);

-- CreateTable
CREATE TABLE "sign"."SignFormResponse" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "form_id" UUID NOT NULL,
    "email_hash" TEXT NOT NULL,
    "envelope_id" UUID,
    "state" TEXT NOT NULL DEFAULT 'VERIFYING',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignFormResponse_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignFormResponse_state_check" CHECK ("state" IN ('VERIFYING', 'SIGNING', 'DONE', 'ABANDONED')),
    CONSTRAINT "SignFormResponse_email_hash_check" CHECK ("email_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "SignFormResponse_form_fkey" FOREIGN KEY ("form_id") REFERENCES "sign"."SignForm"("id") ON DELETE CASCADE
);

-- CreateTable
CREATE TABLE "sign"."SignFormEmailChallenge" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "form_id" UUID NOT NULL,
    "email_hash" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "verified_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignFormEmailChallenge_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignFormEmailChallenge_status_check" CHECK ("status" IN ('ACTIVE', 'VERIFIED', 'LOCKED', 'EXPIRED', 'WITHDRAWN')),
    CONSTRAINT "SignFormEmailChallenge_attempts_check" CHECK ("attempts" BETWEEN 0 AND 5),
    CONSTRAINT "SignFormEmailChallenge_form_fkey" FOREIGN KEY ("form_id") REFERENCES "sign"."SignForm"("id") ON DELETE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "SignForm_link_token_hash_key" ON "sign"."SignForm"("link_token_hash");
CREATE INDEX "SignForm_tenant_owner_idx" ON "sign"."SignForm"("tenant_id", "owner_user_id");
CREATE INDEX "SignFormResponse_form_email_idx" ON "sign"."SignFormResponse"("form_id", "email_hash", "created_at");
CREATE INDEX "SignFormResponse_envelope_idx" ON "sign"."SignFormResponse"("tenant_id", "envelope_id");
CREATE INDEX "SignFormEmailChallenge_form_email_idx" ON "sign"."SignFormEmailChallenge"("form_id", "email_hash", "created_at");

-- R-3 — a respondent's signing session comes from a form.
ALTER TABLE "sign"."SigningSession" DROP CONSTRAINT "SigningSession_origin_check";
ALTER TABLE "sign"."SigningSession"
  ADD CONSTRAINT "SigningSession_origin_check" CHECK ("origin" IS NULL OR "origin" IN ('LINK', 'INBOX', 'HOSTED', 'SELF', 'FORM'));
