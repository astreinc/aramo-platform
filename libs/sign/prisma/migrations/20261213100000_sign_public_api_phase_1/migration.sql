-- Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED (f0a5abf9) — public API and webhooks.
-- ADDITIVE ONLY: new tables, defaulted or nullable new columns, and widened CHECKs.
-- No column is renamed or dropped. splitDdl-safe: no semicolons in comment lines.
--
-- R-2  SignUserGrant, SignAuthorizationCode, SignRefreshToken: a user's authorization of an
--      application (Connected apps), single-use codes and rotating refresh tokens (digests only).
--      SignCredential.client_type: PUBLIC clients (native, CLI, MCP) use PKCE with no secret.
--      SignAccessToken.grant_id: revoking a grant revokes its access tokens.
-- R-10 SignApplication.redirect_uris, owner_tenant_id (an organization's private app),
--      publisher and description (shown on the consent screen).
-- R-5  SignApiRateWindow: one-minute request counters per installation and per client.
-- R-4  SignWebhookSubscription.payload_version (existing rows keep internal-v0),
--      consecutive_dead and disabled_reason (auto-disable after repeated dead deliveries).
-- R-6  SignatureEvent.application_id, installation_id, via, and actor_type APPLICATION.
--      The immutability trigger also freezes the three new columns.

-- ── R-10 applications ──
ALTER TABLE "sign"."SignApplication" ADD COLUMN "redirect_uris" TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE "sign"."SignApplication" ADD COLUMN "owner_tenant_id" UUID;
ALTER TABLE "sign"."SignApplication" ADD COLUMN "publisher" TEXT;
ALTER TABLE "sign"."SignApplication" ADD COLUMN "description" TEXT;
CREATE INDEX "SignApplication_owner_tenant_idx" ON "sign"."SignApplication"("owner_tenant_id");

-- ── R-2 public clients ──
ALTER TABLE "sign"."SignCredential" ADD COLUMN "client_type" TEXT NOT NULL DEFAULT 'CONFIDENTIAL';
ALTER TABLE "sign"."SignCredential" ADD CONSTRAINT "SignCredential_client_type_check" CHECK ("client_type" IN ('CONFIDENTIAL', 'PUBLIC'));

-- ── R-2 user grants (Connected apps) ──
CREATE TABLE "sign"."SignUserGrant" (
    "id"              UUID        NOT NULL,
    "tenant_id"       UUID        NOT NULL,
    "user_id"         UUID        NOT NULL,
    "application_id"  UUID        NOT NULL,
    "installation_id" UUID        NOT NULL,
    "scopes"          TEXT[]      NOT NULL DEFAULT '{}',
    "created_at"      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at"      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at"    TIMESTAMPTZ,
    "revoked_at"      TIMESTAMPTZ,
    CONSTRAINT "SignUserGrant_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignUserGrant_application_fkey" FOREIGN KEY ("application_id") REFERENCES "sign"."SignApplication"("id"),
    CONSTRAINT "SignUserGrant_installation_fkey" FOREIGN KEY ("installation_id") REFERENCES "sign"."SignInstallation"("id")
);
CREATE UNIQUE INDEX "SignUserGrant_installation_user_key" ON "sign"."SignUserGrant"("installation_id", "user_id");
CREATE INDEX "SignUserGrant_tenant_user_idx" ON "sign"."SignUserGrant"("tenant_id", "user_id");

CREATE TABLE "sign"."SignAuthorizationCode" (
    "id"             UUID        NOT NULL,
    "code_hash"      TEXT        NOT NULL,
    "grant_id"       UUID        NOT NULL,
    "credential_id"  UUID        NOT NULL,
    "redirect_uri"   TEXT        NOT NULL,
    "code_challenge" TEXT        NOT NULL,
    "scopes"         TEXT[]      NOT NULL DEFAULT '{}',
    "expires_at"     TIMESTAMPTZ NOT NULL,
    "used_at"        TIMESTAMPTZ,
    "created_at"     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SignAuthorizationCode_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignAuthorizationCode_grant_fkey" FOREIGN KEY ("grant_id") REFERENCES "sign"."SignUserGrant"("id") ON DELETE CASCADE,
    CONSTRAINT "SignAuthorizationCode_credential_fkey" FOREIGN KEY ("credential_id") REFERENCES "sign"."SignCredential"("id")
);
CREATE UNIQUE INDEX "SignAuthorizationCode_code_hash_key" ON "sign"."SignAuthorizationCode"("code_hash");
CREATE INDEX "SignAuthorizationCode_expires_idx" ON "sign"."SignAuthorizationCode"("expires_at");

CREATE TABLE "sign"."SignRefreshToken" (
    "id"            UUID        NOT NULL,
    "token_hash"    TEXT        NOT NULL,
    "grant_id"      UUID        NOT NULL,
    "credential_id" UUID        NOT NULL,
    "scopes"        TEXT[]      NOT NULL DEFAULT '{}',
    "expires_at"    TIMESTAMPTZ NOT NULL,
    "used_at"       TIMESTAMPTZ,
    "revoked_at"    TIMESTAMPTZ,
    "created_at"    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SignRefreshToken_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignRefreshToken_grant_fkey" FOREIGN KEY ("grant_id") REFERENCES "sign"."SignUserGrant"("id") ON DELETE CASCADE,
    CONSTRAINT "SignRefreshToken_credential_fkey" FOREIGN KEY ("credential_id") REFERENCES "sign"."SignCredential"("id")
);
CREATE UNIQUE INDEX "SignRefreshToken_token_hash_key" ON "sign"."SignRefreshToken"("token_hash");
CREATE INDEX "SignRefreshToken_grant_idx" ON "sign"."SignRefreshToken"("grant_id");

ALTER TABLE "sign"."SignAccessToken" ADD COLUMN "grant_id" UUID;
CREATE INDEX "SignAccessToken_grant_idx" ON "sign"."SignAccessToken"("grant_id");

-- ── R-5 rate limits ──
CREATE TABLE "sign"."SignApiRateWindow" (
    "bucket"       TEXT        NOT NULL,
    "window_start" TIMESTAMPTZ NOT NULL,
    "count"        INTEGER     NOT NULL DEFAULT 0,
    CONSTRAINT "SignApiRateWindow_pkey" PRIMARY KEY ("bucket", "window_start")
);
CREATE INDEX "SignApiRateWindow_window_idx" ON "sign"."SignApiRateWindow"("window_start");

-- ── R-4 webhooks ──
ALTER TABLE "sign"."SignWebhookSubscription" ADD COLUMN "payload_version" TEXT NOT NULL DEFAULT 'internal-v0';
ALTER TABLE "sign"."SignWebhookSubscription" ADD CONSTRAINT "SignWebhookSubscription_payload_version_check" CHECK ("payload_version" IN ('internal-v0', 'public-v1'));
ALTER TABLE "sign"."SignWebhookSubscription" ADD COLUMN "consecutive_dead" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "sign"."SignWebhookSubscription" ADD COLUMN "disabled_reason" TEXT;
ALTER TABLE "sign"."SignWebhookSubscription" ADD CONSTRAINT "SignWebhookSubscription_disabled_reason_check" CHECK ("disabled_reason" IS NULL OR "disabled_reason" IN ('ADMIN', 'DELIVERY_FAILURES'));
CREATE INDEX "SignWebhookDelivery_subscription_created_idx" ON "sign"."SignWebhookDelivery"("subscription_id", "created_at");

-- ── R-6 audit: who acted ──
ALTER TABLE "sign"."SignatureEvent" ADD COLUMN "application_id" UUID;
ALTER TABLE "sign"."SignatureEvent" ADD COLUMN "installation_id" UUID;
ALTER TABLE "sign"."SignatureEvent" ADD COLUMN "via" TEXT;
ALTER TABLE "sign"."SignatureEvent" ADD CONSTRAINT "SignatureEvent_via_check" CHECK ("via" IS NULL OR "via" IN ('API', 'AGENT'));
ALTER TABLE "sign"."SignatureEvent" DROP CONSTRAINT "SignatureEvent_actor_type_check";
ALTER TABLE "sign"."SignatureEvent" ADD CONSTRAINT "SignatureEvent_actor_type_check" CHECK ("actor_type" IN ('SIGNER', 'SYSTEM', 'SERVICE', 'APPLICATION'));

CREATE OR REPLACE FUNCTION "sign".reject_signature_event_mutation()
RETURNS TRIGGER AS $$
DECLARE
  r RECORD;
  k TEXT;
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'SignatureEvent is append-only (DOC-3): UPDATE and DELETE are rejected';
  END IF;
  SELECT * INTO r FROM "sign"."SignatureEventRedaction" WHERE event_id = OLD.id;
  IF NOT FOUND OR NOT "sign".envelope_purge_due(OLD.envelope_id, 'DOCUMENTS_AND_METADATA_AND_REDACT') THEN
    RAISE EXCEPTION 'SignatureEvent is append-only (DOC-3): UPDATE and DELETE are rejected';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.envelope_id IS DISTINCT FROM OLD.envelope_id OR NEW.signer_id IS DISTINCT FROM OLD.signer_id
     OR NEW.event_type IS DISTINCT FROM OLD.event_type OR NEW.actor_type IS DISTINCT FROM OLD.actor_type
     OR NEW.actor_ref IS DISTINCT FROM OLD.actor_ref OR NEW.previous_event_hash IS DISTINCT FROM OLD.previous_event_hash
     OR NEW.event_hash IS DISTINCT FROM OLD.event_hash OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
     OR NEW.application_id IS DISTINCT FROM OLD.application_id OR NEW.installation_id IS DISTINCT FROM OLD.installation_id
     OR NEW.via IS DISTINCT FROM OLD.via THEN
    RAISE EXCEPTION 'SignatureEvent redaction may change only ip_address, user_agent and listed payload keys';
  END IF;
  IF NEW.ip_address IS DISTINCT FROM OLD.ip_address AND NEW.ip_address IS NOT NULL THEN
    RAISE EXCEPTION 'SignatureEvent redaction may only clear ip_address';
  END IF;
  IF NEW.user_agent IS DISTINCT FROM OLD.user_agent AND NEW.user_agent IS NOT NULL THEN
    RAISE EXCEPTION 'SignatureEvent redaction may only clear user_agent';
  END IF;
  IF NEW.payload IS DISTINCT FROM OLD.payload THEN
    IF jsonb_typeof(OLD.payload::jsonb) <> 'object' OR jsonb_typeof(NEW.payload::jsonb) <> 'object' THEN
      RAISE EXCEPTION 'SignatureEvent redaction applies to object payloads only';
    END IF;
    IF (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(OLD.payload::jsonb) x)
       IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(NEW.payload::jsonb) x) THEN
      RAISE EXCEPTION 'SignatureEvent redaction may not add or remove payload keys';
    END IF;
    FOR k IN SELECT x FROM jsonb_object_keys(OLD.payload::jsonb) x LOOP
      IF (OLD.payload::jsonb -> k) IS DISTINCT FROM (NEW.payload::jsonb -> k) THEN
        IF NOT (k = ANY (r.redacted_fields)) OR (NEW.payload::jsonb -> k) IS DISTINCT FROM '"[REDACTED]"'::jsonb THEN
          RAISE EXCEPTION 'SignatureEvent redaction: payload key % may only become "[REDACTED]" when listed', k;
        END IF;
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
