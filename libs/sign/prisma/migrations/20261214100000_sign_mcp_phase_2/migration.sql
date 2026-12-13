-- Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED (fa38165f) — the MCP server for AI assistants.
-- ADDITIVE ONLY: defaulted columns and two new tables. splitDdl-safe: no semicolons in comment lines.
--
-- R-2  SignCredential.redirect_uris / label: each assistant platform's client has its own redirect
--      URIs (added to the application's) and a name for operators.
-- R-3  SignAuthorizationCode.audience, SignRefreshToken.audience: a grant for the MCP resource
--      issues tokens for the aramo-sign-mcp audience only (RFC 8707). Existing rows keep the API.
-- R-10 SignInstallation.auto_installed: a Personal user's consent installs the MCP app in their
--      own tenant (recorded, revocable).
-- R-7  SignAgentConfirmation: a single-use confirmation for send / void (digest only, 10 minutes),
--      bound to the user, the envelope, its revision and the action.
-- R-8  SignAgentDownloadLink: a 10-minute link to one envelope's signed copy (digest only).

ALTER TABLE "sign"."SignCredential" ADD COLUMN "redirect_uris" TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE "sign"."SignCredential" ADD COLUMN "label" TEXT;

ALTER TABLE "sign"."SignAuthorizationCode" ADD COLUMN "audience" TEXT NOT NULL DEFAULT 'aramo-sign-api';
ALTER TABLE "sign"."SignAuthorizationCode" ADD CONSTRAINT "SignAuthorizationCode_audience_check" CHECK ("audience" IN ('aramo-sign-api', 'aramo-sign-mcp'));
ALTER TABLE "sign"."SignRefreshToken" ADD COLUMN "audience" TEXT NOT NULL DEFAULT 'aramo-sign-api';
ALTER TABLE "sign"."SignRefreshToken" ADD CONSTRAINT "SignRefreshToken_audience_check" CHECK ("audience" IN ('aramo-sign-api', 'aramo-sign-mcp'));

ALTER TABLE "sign"."SignInstallation" ADD COLUMN "auto_installed" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "sign"."SignAgentConfirmation" (
    "id"          UUID        NOT NULL,
    "token_hash"  TEXT        NOT NULL,
    "tenant_id"   UUID        NOT NULL,
    "user_id"     UUID        NOT NULL,
    "envelope_id" UUID        NOT NULL,
    "action"      TEXT        NOT NULL,
    "revision"    INTEGER     NOT NULL,
    "reason"      TEXT,
    "expires_at"  TIMESTAMPTZ NOT NULL,
    "used_at"     TIMESTAMPTZ,
    "created_at"  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SignAgentConfirmation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignAgentConfirmation_action_check" CHECK ("action" IN ('SEND', 'VOID'))
);
CREATE UNIQUE INDEX "SignAgentConfirmation_token_hash_key" ON "sign"."SignAgentConfirmation"("token_hash");
CREATE INDEX "SignAgentConfirmation_expires_idx" ON "sign"."SignAgentConfirmation"("expires_at");

CREATE TABLE "sign"."SignAgentDownloadLink" (
    "id"          UUID        NOT NULL,
    "token_hash"  TEXT        NOT NULL,
    "tenant_id"   UUID        NOT NULL,
    "user_id"     UUID        NOT NULL,
    "envelope_id" UUID        NOT NULL,
    "expires_at"  TIMESTAMPTZ NOT NULL,
    "created_at"  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SignAgentDownloadLink_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SignAgentDownloadLink_token_hash_key" ON "sign"."SignAgentDownloadLink"("token_hash");
CREATE INDEX "SignAgentDownloadLink_expires_idx" ON "sign"."SignAgentDownloadLink"("expires_at");
