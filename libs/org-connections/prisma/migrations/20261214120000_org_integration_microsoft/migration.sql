-- Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-1, R-2, R-3 (Phase 3b).
-- One greenfield schema, org_integration, OWNED by org-service (aramo_org_rw read-write;
-- aramo_sign_rw SELECT only, deploy/db-roles/aramo-domain-roles.sql). Additive only: no
-- existing object is touched.
--
--   MicrosoftConnection   one per Aramo organization (tenant_id UNIQUE); ms_tenant_id UNIQUE
--                         (one Microsoft tenant per Aramo organization), null until consent.
--   SharePointSite        a per-site Sites.Selected grant (write), unique per (connection, site).
--   MicrosoftOAuthState   the single-use, 10-minute OAuth state (digest only; the PKCE verifier
--                         encrypted), bound to the tenant and the admin.
--
-- Cross-schema references (identity.Tenant, identity.User) are UUID-only, no FK. No secret
-- per organization is stored (R-2, R-5); the delegated grant token is never stored (R-3).

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "org_integration";

-- CreateTable
CREATE TABLE "org_integration"."MicrosoftConnection" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "ms_tenant_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "app" TEXT NOT NULL DEFAULT 'aramo',
    "consented_by" UUID,
    "consented_at" TIMESTAMPTZ,
    "sign_enabled" BOOLEAN NOT NULL DEFAULT false,
    "ats_enabled" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "MicrosoftConnection_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MicrosoftConnection_status_check" CHECK ("status" IN ('PENDING', 'CONNECTED', 'REVOKED')),
    CONSTRAINT "MicrosoftConnection_app_check" CHECK ("app" = 'aramo'),
    CONSTRAINT "MicrosoftConnection_connected_has_ms_tenant_check" CHECK ("status" <> 'CONNECTED' OR "ms_tenant_id" IS NOT NULL)
);

-- CreateTable
CREATE TABLE "org_integration"."SharePointSite" (
    "id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "site_id" TEXT NOT NULL,
    "site_url" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "granted_role" TEXT NOT NULL DEFAULT 'write',
    "permission_id" TEXT,
    "granted_by" UUID NOT NULL,
    "granted_at" TIMESTAMPTZ NOT NULL,
    "revoked_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "SharePointSite_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SharePointSite_granted_role_check" CHECK ("granted_role" = 'write')
);

-- CreateTable
CREATE TABLE "org_integration"."MicrosoftOAuthState" (
    "id" UUID NOT NULL,
    "state_digest" TEXT NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "return_to" TEXT NOT NULL,
    "site_url" TEXT,
    "site_id" TEXT,
    "site_display_name" TEXT,
    "pkce_verifier_enc" TEXT,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "used_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MicrosoftOAuthState_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MicrosoftOAuthState_kind_check" CHECK ("kind" IN ('CONSENT', 'SITE_GRANT', 'SITE_REMOVE')),
    CONSTRAINT "MicrosoftOAuthState_return_to_check" CHECK ("return_to" IN ('org', 'sign')),
    CONSTRAINT "MicrosoftOAuthState_digest_check" CHECK ("state_digest" ~ '^[0-9a-f]{64}$')
);

-- CreateIndex
CREATE UNIQUE INDEX "MicrosoftConnection_tenant_id_key" ON "org_integration"."MicrosoftConnection"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "MicrosoftConnection_ms_tenant_id_key" ON "org_integration"."MicrosoftConnection"("ms_tenant_id");

-- CreateIndex
CREATE INDEX "SharePointSite_connection_id_idx" ON "org_integration"."SharePointSite"("connection_id");

-- CreateIndex
CREATE UNIQUE INDEX "SharePointSite_connection_id_site_id_key" ON "org_integration"."SharePointSite"("connection_id", "site_id");

-- CreateIndex
CREATE UNIQUE INDEX "MicrosoftOAuthState_state_digest_key" ON "org_integration"."MicrosoftOAuthState"("state_digest");

-- CreateIndex
CREATE INDEX "MicrosoftOAuthState_tenant_id_idx" ON "org_integration"."MicrosoftOAuthState"("tenant_id");

-- CreateIndex
CREATE INDEX "MicrosoftOAuthState_expires_at_idx" ON "org_integration"."MicrosoftOAuthState"("expires_at");

-- AddForeignKey
ALTER TABLE "org_integration"."SharePointSite" ADD CONSTRAINT "SharePointSite_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "org_integration"."MicrosoftConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
