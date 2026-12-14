-- Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A1-v1_0-LOCKED A1-1 — proving the Microsoft tenant
-- at connect. The admin consent is followed by a one-time delegated sign-in (openid profile, PKCE)
-- whose ID token `tid` must equal the consent's tenant. That second round trip has its own
-- single-use state kind, CONSENT_PROOF, which carries what the proof needs:
--   pkce_verifier_enc      (existing column) the encrypted PKCE verifier
--   nonce_digest           SHA-256 (hex) of the nonce sent in the sign-in (the ID token must carry it)
--   consent_ms_tenant_id   the tenant the admin consent returned (the proof must match it)
-- Additive only; 20261214120000_org_integration_microsoft is not edited. No token is stored.

-- AlterTable: widen the kind CHECK.
ALTER TABLE "org_integration"."MicrosoftOAuthState" DROP CONSTRAINT IF EXISTS "MicrosoftOAuthState_kind_check";

-- AlterTable
ALTER TABLE "org_integration"."MicrosoftOAuthState" ADD CONSTRAINT "MicrosoftOAuthState_kind_check" CHECK ("kind" IN ('CONSENT', 'CONSENT_PROOF', 'SITE_GRANT', 'SITE_REMOVE'));

-- AlterTable
ALTER TABLE "org_integration"."MicrosoftOAuthState" ADD COLUMN "nonce_digest" TEXT;

-- AlterTable
ALTER TABLE "org_integration"."MicrosoftOAuthState" ADD COLUMN "consent_ms_tenant_id" TEXT;

-- AlterTable: a CONSENT_PROOF state always carries its nonce digest, consent tenant and verifier.
ALTER TABLE "org_integration"."MicrosoftOAuthState" ADD CONSTRAINT "MicrosoftOAuthState_consent_proof_check" CHECK ("kind" <> 'CONSENT_PROOF' OR ("nonce_digest" ~ '^[0-9a-f]{64}$' AND "consent_ms_tenant_id" IS NOT NULL AND "pkce_verifier_enc" IS NOT NULL));
