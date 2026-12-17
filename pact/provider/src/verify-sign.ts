import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { Client } from 'pg';
import { Verifier } from '@pact-foundation/pact';
import { SignJWT, exportSPKI, generateKeyPair } from 'jose';
import { PDFDocument } from 'pdf-lib';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { AppModule, SIGN_CURRENT_AUTHORIZATION } from '@aramo/sign-service';
import {
  DOCUMENT_STORAGE_PORT,
  type DocumentStoragePort,
  INBOX_HANDLE_KEY_ENV,
  formEmailHash,
  formLinkToken,
  hashFormLinkToken,
  mintInboxHandle,
  type PutOwnedSourceInput,
  SIGN_VERIFIED_EMAIL_PORT,
  type SignVerifiedEmailPort,
} from '@aramo/sign';
import {
  ROBOT_CHECK_PORT,
  SIGN_S2S_CALLER_PARAM,
  SIGN_S2S_KEY_ENV,
  SIGN_S2S_SIGNATURE_HEADER,
  SIGN_S2S_TIMESTAMP_HEADER,
  filterScopesForConsumer,
  hashPersonalOtp,
  isSignS2sCaller,
  signSignServiceRequest,
  type SignS2sCaller,
} from '@aramo/identity-contracts';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import { FakePrivacyStore, InMemoryOrgService, fakeOrgPrivacyRequests } from '@aramo/common';
import { ORG_IDENTITY_COMMANDS, ORG_IDENTITY_DIRECTORY, ORG_PRIVACY_REQUESTS, ORG_SIGN_RETENTION_DIRECTORY, ORG_TENANT_CAPABILITIES, ORG_VERIFIED_EMAIL_DIRECTORY } from '@aramo/org-connections';
import { ORG_BRANDING_READER, ORG_USER_DISPLAY_NAME_READER, type OrgUserDisplayNameReader } from '@aramo/template-fill';
import { FEATURE_AVAILABILITY, effectiveLegalDocument } from '@aramo/subscription';

// DOC-3 — Pact provider verifier for apps/sign-service.
//
// Consumer:  aramo-core     (apps/ats-service's SignatureProviderPort HTTP adapter)
// Provider:  sign-service  (apps/sign-service)
//
// A SEPARATE provider (mirrors pact/provider/src/verify.ts for auth-service):
// boots the sign-service NestJS app against a Postgres 17 testcontainer with
// the esign schema, then verifies the recorded aramo-core → sign-service pact.
// The esign migration is applied WHOLE-FILE (its append-only trigger body is
// dollar-quoted; the naive splitDdl used elsewhere is comment/`$$`-blind).
//
// Gated on ARAMO_RUN_PACT_PROVIDER=1 (same as verify.ts / verify-api.ts).

const ROOT = resolve(__dirname, '../../..');
// Apply ALL esign migrations whole-file, in order — the append-only trigger is
// $$-quoted (the shared splitDdl is comment/$$-blind), and DOC-4 added the
// ExecutedDocument migration (never hardcode a single-migration list). FIELD-PARITY-1 P3
// (20261122200000_field_parity_1_p3_field_types_settings: new field types + setting columns;
// additive response members on the sender detail and the signer view) is applied by this scan.
// SIGN-FREE-PARITY-1 S4 (20261127110000_sign_free_parity_1_auto_reminders: automatic reminder
// columns; the additive `auto_reminders` member on the sender detail) is applied by this scan too.
// Documents Amendment A3-3 (20261214180000_sign_a3_owned_only: EnvelopeDocument.source_mode
// defaults to OWNED + the NOT VALID owned-only CHECK) is applied by this scan; every seeded
// EnvelopeDocument row below therefore carries a source_object_key.
// Documents Amendment A4-1 (20261214190000_sign_a4_legacy_render_record: the append-only archive
// sign."LegacyRenderRecord", its guard trigger and grants) is applied by this scan too. No returned
// shape changes (no UI or API reads the archive, A4 D-3), so no interaction changes.
// D-7(b) (PO ruling 2026-12-15: 20261215150000_sign_legacy_render_guard_lock replaces that archive's guard
// function only, its account-deletion DELETE now admitted under a Sign advisory lock) is applied by this scan
// too. No returned shape changes, so no interaction changes.
function esignMigrations(): string[] {
  const dir = resolve(ROOT, 'libs/sign/prisma/migrations');
  return readdirSync(dir)
    .filter((n) => /^\d/.test(n))
    .sort()
    .map((n) => resolve(dir, n, 'migration.sql'));
}
// PX-1 (PX-V1 §12) — the authenticated sender surface needs the entitlement schema:
// EntitlementGuard reads entitlement."TenantEntitlement". ALL migrations of each schema
// applied here, whole-file, in order (the Prisma clients SELECT every column).
//
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 / R-3 / R-4 / R-6 / R-8 (S7) — sign-service
// reads no identity table: JwtAuthGuard resolves effective scopes through org-service's authorization
// endpoint (RBAC → scopes, the `sign` consumer filter over the tenant's live `sign` capability), and the
// sender context, roster, seats, branding, display names, retention facts, verified emails, identity
// commands, privacy requests and the Personal risk audit events go through org-service's contracts. Every
// one is bound to ONE in-memory org contract fake (InMemoryOrgService, below); the states seed the same
// tenants, users, memberships, roles and scopes the identity rows carried. No identity migration is applied.
function migrationsOf(lib: string): string[] {
  const dir = resolve(ROOT, `libs/${lib}/prisma/migrations`);
  return readdirSync(dir)
    .filter((n) => /^\d/.test(n))
    .sort()
    .map((n) => resolve(dir, n, 'migration.sql'));
}
const PACT_FILE = resolve(ROOT, 'pact/pacts/aramo-core-sign-service.json');

// D-7(b) S4b part 2 — SignVerifiedEmailPort answered with the owners' statements (org-service: the active
// account and its email — the org contract fake's users read, S7; auth-service: the earliest federated link
// proving it — the auth_storage link rows of the harness database).
function pactVerifiedEmail(db: Client, org: InMemoryOrgService): SignVerifiedEmailPort {
  return {
    async verifiedUserByEmail() {
      return null;
    },
    async verifiedEmailProof(user_id: string, user_tenant_id: string) {
      const u = await org.directory.user({ tenant_id: user_tenant_id, user_id });
      const email = u !== null && u.is_active && u.deactivated_at === null ? u.email.trim().toLowerCase() : undefined;
      if (email === undefined || email.length === 0) return null;
      const p = await db.query<{ proven_at: Date | null }>(
        `SELECT min(e.created_at) AS proven_at FROM auth_storage."ExternalIdentity" e
           JOIN auth_storage."ExternalIdentityIdp" p ON p.external_identity_id = e.id
          WHERE e.user_id = $1::uuid AND p.idp IN ('google', 'microsoft', 'apple') AND e.email_snapshot IS NOT NULL
            AND lower(btrim(e.email_snapshot)) = $2`,
        [user_id, email],
      );
      const at = p.rows[0]?.proven_at ?? null;
      return at === null ? null : { email, proven_at: at };
    },
  };
}
// DOC-4C (R1 seam A) — the sign-web → sign-service signer-session pact.
// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-10 — it also carries the public form steps (GET
// /v1/sign/forms/public/{token}, start, verify: states 'a published form is accepting responses' and 'a form
// code was sent to the respondent'); migration 20261216100000_sign_forms_1 is applied by the sign scan.
const SIGN_WEB_PACT_FILE = resolve(ROOT, 'pact/pacts/sign-web-sign-service.json');
// PX-1 (PX-V1 §12) — the esign-web → sign-service sender-console pact.
// Org Phase 3 Amendment A2-5 (D-3 (a)) — POST …/envelopes/{id}/documents no longer takes the
// FIELD-PARITY-1 P2-5 / P2-6 / FIELD-PARITY-2 A-5 / A-6 options: import_fields or apply_text_tags (any
// value) is refused 400 upload_option_templates_only, and the optional `field_import` response
// member is gone. No migration; the recorded upload interaction never sent a flag nor received
// `field_import`, so its request and response are unchanged and nothing is re-seeded here.
// FIELD-PARITY-1 P2-4 — GET …/documents/{documentId}/field-suggestions gains the opt-in query
// `detect=all` (more types, reason / confidence, skipped_pages; openapi/sign.yaml
// DocumentFieldSuggestions). No migration; without the query the answer is the M-A14 one, so no
// recorded interaction changes.
// SIGN-FREE-PARITY-1 S7 — migration 20261127120000_sign_free_parity_1_user_folders (applied with
// every Sign migration above) adds SignUserFolder / SignUserFolderItem. The sender list and
// detail and every inbox item gain `folder_id` (null when the user has no folders, as in every
// recorded interaction): an added member only, so no interaction changes and nothing is seeded.
// SMS-CONSENT-1 — migration 20261128100000_sign_sms_consent_1 (applied with every Sign migration
// above) adds SignSmsCertification / SignUserSmsConsent / SignUserSmsCode. The sender context gains
// `sms_certification` ({ required: false, certified: false } while the SMS launch keys are
// NOT_AVAILABLE, as in every recorded interaction; the table is not read then): an added member
// only, so no interaction changes and nothing is seeded. The new routes have no recorded interaction.
// SIGN-CORRECT-1 — migration 20261201100000_sign_correct_1 (applied with every Sign migration above)
// adds SignRecipientCorrection, Signer status REMOVED, ExecutedAccessGrant.revoked_at and the
// RECIPIENT_REMOVED notification kind. The sender detail gains `corrections` ([] in every recorded
// interaction) and each recipient `can_correct`; every `actions` object gains `correct`: added members
// only, so no interaction changes and nothing is seeded. POST .../correct is recorded by sign-workspace and
// sign-mobile (a name/email change, 200) on 'a sent sender envelope exists'; the seeded OPERATOR plan counts as paid.
// FORMS-1 R-10 — the sender's form list ('a published form is accepting responses') and create ('a form
// template is available to the sender'); sign.forms is switched on for those states only.
const ESIGN_WEB_PACT_FILE = resolve(ROOT, 'pact/pacts/sign-workspace-sign-service.json');
// Aramo Sign Mobile — the native app → sign-service pact (directive §4 B-12). Its
// consumer `sign-mobile` also has a separate pact with aramo-auth-service (verify.ts).
const SIGN_MOBILE_PACT_FILE = resolve(ROOT, 'pact/pacts/sign-mobile-sign-service.json');
// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-8 — the public API consumer.
const SIGN_PUBLIC_API_PACT_FILE = resolve(ROOT, 'pact/pacts/sign-public-api-sign-service.json');
// Documents Amendment A3-4 — the ATS as a client of the PUBLIC Sign API (consumer ats-service,
// pact/consumers/ats-sign-public-api): token exchange, upload create, send, get, the event grant
// and the executed pull. Kept apart from aramo-core (which now holds only the talent-erasure contract).
const ATS_SIGN_PUBLIC_API_PACT_FILE = resolve(ROOT, 'pact/pacts/ats-service-sign-service.json');
// D-7(b) (LOCKED) R-5 (S4b) — the Personal risk state is Sign's (sign."TenantRiskState", migration
// 20261215120000_d7b_tenant_risk_state_to_sign, applied by the esign scan below). Its private
// aramo-sign-s2s-v1 routes are verified against the `sign-personal-risk` consumers (org-service,
// platform-admin): pact/consumers/sign-personal-risk. Ids MUST match that consumer.
const ORG_SIGN_PERSONAL_RISK_PACT_FILE = resolve(ROOT, 'pact/pacts/org-service-sign-service.json');
const PLATFORM_SIGN_PERSONAL_RISK_PACT_FILE = resolve(ROOT, 'pact/pacts/platform-admin-sign-service.json');
const RISK_REVIEW_TENANT = '00000000-0000-7000-8000-05a100000001';
const RISK_CLOSED_TENANT = '00000000-0000-7000-8000-05a100000002';
const RISK_SEED_TENANT = '00000000-0000-7000-8000-05a100000003';
const RISK_PHONE = '+15555550123';
// TEST-ONLY keys; the request filter re-signs each replayed request with the declared caller's key.
const PACT_SIGN_S2S_KEYS: Readonly<Record<SignS2sCaller, string>> = {
  org: 'pact-provider-sign-s2s-key-org',
  platform: 'pact-provider-sign-s2s-key-platform',
};

// Fixed ids — MUST match pact/consumers/sign-consumer/src/esign.consumer.test.ts.
const TENANT_ID = '11111111-1111-7111-8111-111111111111';
const ENVELOPE_ID = '22222222-2222-7222-8222-222222222222';
const SIGNER_ID = '33333333-3333-7333-8333-333333333333';
const CREATED_BY = '44444444-4444-7444-8444-444444444444';
const DOC_REF = '55555555-5555-7555-8555-555555555555';
const REV_REF = '66666666-6666-7666-8666-666666666666';
const SHA256 = 'a'.repeat(64);
// COMM-RECRUITER-W1 (W1-C) — DEDICATED ids for the reverse-lookup/reminder
// fixtures so they never collide with DOC_REF/REV_REF/ENVELOPE_ID used by the
// other states (shared refs would make the reverse lookup ambiguous → 409).
const RTR_ENVELOPE_ID = '77777777-7777-7777-8777-777777777777';
const RTR_DOC_REF = '88888888-8888-7888-8888-888888888888';
const RTR_REV_REF = '99999999-9999-7999-8999-999999999999';
const RTR_SIGNER_ID = '77777777-7777-7777-8777-7777777777aa';
// DOC-4C (R1 seam B) — a DISTINCT COMPLETED envelope for the executed-pull state
// (the DRAFT 'a signature envelope exists' fixture cannot be re-seeded — events
// are append-only). MUST match pact/consumers/sign-consumer/src/esign.consumer.test.ts.
const EXEC_ENVELOPE_ID = '88888888-8888-7888-8888-888888888888';
const EXEC_ENV_DOC_ID = '99999999-9999-7999-8999-999999999999';

// DOC-4C (R1 seam A) — sign-web signer-session fixtures. Each op has a DISTINCT
// token + envelope + signer + session (SignatureEvent is append-only ⇒ no delete/
// re-seed; unique token_hash ⇒ no cross-op collision). MUST match
// pact/consumers/sign-web-consumer/src/signer-session.consumer.test.ts.
const hashToken = (t: string): string => createHash('sha256').update(t).digest('base64url');
// exchange (the only op that echoes ids).
const EX_ENVELOPE_ID = '7a000000-0000-7000-8000-0000000000a1';
const EX_SIGNER_ID = '7a000000-0000-7000-8000-0000000000a2';
const EX_SESSION_ID = '7a000000-0000-7000-8000-0000000000a3';
const EX_ENV_DOC_ID = '7a000000-0000-7000-8000-0000000000a6';
const TOKEN_EXCHANGE = 'sign-web-pact-token-exchange';
// disclosure.
const D_ENVELOPE_ID = '7a000000-0000-7000-8000-0000000000b1';
const D_SIGNER_ID = '7a000000-0000-7000-8000-0000000000b2';
const D_SESSION_ID = '7a000000-0000-7000-8000-0000000000b3';
const D_ENV_DOC_ID = '7a000000-0000-7000-8000-0000000000b6';
const TOKEN_DISCLOSURE = 'sign-web-pact-token-disclosure';
// fill.
const F_ENVELOPE_ID = '7a000000-0000-7000-8000-0000000000c1';
const F_SIGNER_ID = '7a000000-0000-7000-8000-0000000000c2';
const F_SESSION_ID = '7a000000-0000-7000-8000-0000000000c3';
const F_ENV_DOC_ID = '7a000000-0000-7000-8000-0000000000c6';
const FILL_FIELD_ID = '7a000000-0000-7000-8000-0000000000c4';
const TOKEN_FILL = 'sign-web-pact-token-fill';
// complete (2nd pending signer ⇒ IN_PROGRESS, no executed-bytes side effect).
const C_ENVELOPE_ID = '7a000000-0000-7000-8000-0000000000d1';
const C_SIGNER_ID = '7a000000-0000-7000-8000-0000000000d2';
const C_SESSION_ID = '7a000000-0000-7000-8000-0000000000d3';
const C_ENV_DOC_ID = '7a000000-0000-7000-8000-0000000000d6';
const C_SIGNER2_ID = '7a000000-0000-7000-8000-0000000000d5';
const TOKEN_COMPLETE = 'sign-web-pact-token-complete';
// Aramo Sign launch — disclosure-text (A-7) and the signer's signed-copy link.
const T_ENVELOPE_ID = '7a000000-0000-7000-8000-0000000000e1';
const T_SIGNER_ID = '7a000000-0000-7000-8000-0000000000e2';
const T_SESSION_ID = '7a000000-0000-7000-8000-0000000000e3';
const T_ENV_DOC_ID = '7a000000-0000-7000-8000-0000000000e6';
const TOKEN_DISCLOSURE_TEXT = 'sign-web-pact-token-disclosure-text';
const X_ENVELOPE_ID = '7a000000-0000-7000-8000-0000000000f1';
const X_SIGNER_ID = '7a000000-0000-7000-8000-0000000000f2';
const X_ENV_DOC_ID = '7a000000-0000-7000-8000-0000000000f6';
const X_GRANT_ID = '7a000000-0000-7000-8000-0000000000f7';
const TOKEN_EXECUTED = 'sign-web-pact-token-executed';
// Aramo-Sign-Unified-Product-Amendment-M-A5 — the ON_SEND copy link (COPY_VIEW grant)
// and a hosted session's disclosure with the attested name. MUST match
// pact/consumers/sign-web-consumer/src/signer-session.consumer.test.ts.
const CP_ENVELOPE_ID = '7a000000-0000-7000-8000-000000000101';
const CP_SIGNER_ID = '7a000000-0000-7000-8000-000000000102';
const CP_ENV_DOC_ID = '7a000000-0000-7000-8000-000000000106';
const TOKEN_COPY = 'sign-web-pact-token-copy';
const H_ENVELOPE_ID = '7a000000-0000-7000-8000-000000000111';
const H_SIGNER_ID = '7a000000-0000-7000-8000-000000000112';
const H_SESSION_ID = '7a000000-0000-7000-8000-000000000113';
const H_ENV_DOC_ID = '7a000000-0000-7000-8000-000000000116';
const TOKEN_HOSTED_DISCLOSURE = 'sign-web-pact-token-hosted-disclosure';
// M-A6 §2 — a check box to uncheck, and a document view with a profile name and a
// check box. MUST match the sign-web consumer.
const U_ENVELOPE_ID = '7a000000-0000-7000-8000-000000000a01';
const U_SIGNER_ID = '7a000000-0000-7000-8000-000000000a02';
const U_SESSION_ID = '7a000000-0000-7000-8000-000000000a03';
const U_FIELD_ID = '7a000000-0000-7000-8000-000000000a04';
const U_ENV_DOC_ID = '7a000000-0000-7000-8000-000000000a06';
const TOKEN_UNCHECK = 'sign-web-pact-token-uncheck';
const V_ENVELOPE_ID = '7a000000-0000-7000-8000-000000000b01';
const V_SIGNER_ID = '7a000000-0000-7000-8000-000000000b02';
const V_SESSION_ID = '7a000000-0000-7000-8000-000000000b03';
const V_NAME_FIELD_ID = '7a000000-0000-7000-8000-000000000b04';
const V_ENV_DOC_ID = '7a000000-0000-7000-8000-000000000b06';
const V_BOX_FIELD_ID = '7a000000-0000-7000-8000-000000000b07';
const TOKEN_VIEW = 'sign-web-pact-token-view';

// PX-1 — esign-web sender-console fixtures. MUST match
// pact/consumers/sign-workspace-consumer/src/sender-console.consumer.test.ts. The
// sender tenant is DISTINCT from TENANT_ID (the internal-surface fixtures) so the
// sender list reads only sender fixtures. Every mutating op names its OWN envelope
// via the provider-state `envelope_id` param (SignatureEvent is append-only).
const SENDER_TENANT_ID = 'e5000000-0000-7000-8000-000000000001';
const SENDER_USER_ID = 'e5000000-0000-7000-8000-000000000002';
const SENDER_MEMBERSHIP_ID = 'e5000000-0000-7000-8000-000000000003';
// The `sign_sender` role's scopes (org contract fake role catalog, D-7(b) S7).
const SENDER_SCOPES: readonly string[] = [
  'sign:envelope:read',
  'sign:envelope:create',
  'sign:envelope:send',
  // Aramo Sign Mobile M-A12 W1-F — template favorites need the template read scope.
  'document_template:read',
];
// The consumer's placeholder session cookie; the requestFilter swaps in a real token.
const SENDER_COOKIE_NAME = 'aramo_access_token_sign';

// CCP-A6 (Conversion Rule C-1, C-4) — the billing owner of a BUSINESS tenant holding an open
// governed (MANUAL) Sign subscription. MUST match the placeholder in
// pact/consumers/sign-workspace-consumer/src/sender-console.consumer.test.ts.
const BILLING_OWNER_PLACEHOLDER = 'sign-workspace-pact-billing-owner';
const GOV_TENANT_ID = 'e6a60000-0000-7000-8000-000000000001';
const GOV_USER_ID = 'e6a60000-0000-7000-8000-000000000002';
const GOV_MEMBERSHIP_ID = 'e6a60000-0000-7000-8000-000000000003';
const GOV_INTENT_ID = 'e6a60000-0000-7000-8000-000000000021';
// CCP-PERSONAL-ARRANGED-1 P-7 — the same billing owner on the native app (sign-mobile): a PLACEHOLDER bearer the
// requestFilter swaps for a native token of the governed tenant's billing owner. MUST match
// pact/consumers/sign-mobile/src/sign-service.consumer.test.ts.
const GOV_NATIVE_BEARER = 'Bearer pact-native-sign-access-token-billing-owner';
const AUTH_ISSUER = 'Aramo Core Auth'; // the issuer JwtAuthGuard pins
const AUTH_AUDIENCE = 'aramo-pact-provider-esign-audience';
// Per-fixture child ids derive from the envelope id's last two hex chars:
// …X1 envelope, …X2 document, …X3 signer, …X4 field (consumer uses …d2/…d3).
const childId = (envelopeId: string, n: number): string => `${envelopeId.slice(0, -1)}${String(n)}`;

// Aramo Sign Mobile — sign-mobile fixtures. MUST match
// pact/consumers/sign-mobile/src/sign-service.consumer.test.ts. The consumer sends a
// PLACEHOLDER bearer; the requestFilter swaps in a native access token (the `sign`
// token above plus client 'native' and a device session id, M-A1 §3.6) for the
// seeded sender. No auth_storage device-session table here (only the sign-in link tables, S4b part 2), so
// the device session reads as 'unknown' and push registration relies on the sign-side checks alone.
const SIGN_MOBILE_BEARER = 'Bearer pact-native-sign-access-token';
const SIGN_MOBILE_DSID = 'e6000000-0000-7000-8000-0000000000f0';
const SIGN_MOBILE_NOTIFICATION_ID = 'e6000000-0000-7000-8000-000000000011';
const SIGN_MOBILE_NOTIFIED_ENVELOPE_ID = 'e6000000-0000-7000-8000-0000000000a1';
const SIGN_MOBILE_INBOX_ENVELOPE_ID = 'e6000000-0000-7000-8000-0000000000e1';
const SIGN_MOBILE_INBOX_BINDING_ID = 'e6000000-0000-7000-8000-0000000000e9';

// Aramo Sign W2 — inbox discovery (Aramo-Sign-W2-Inbox-Discovery-Gate5-Plan-and-Amendment-v1_0-LOCKED).
// Each recipient-side state has its OWN user (so each list is homogeneous) in its own
// organization, holding a federated (google) link whose verified email is the account email
// (W-1), recorded long before the envelopes were sent (W-2). MUST match the sign-mobile and
// sign-workspace consumers. Placeholders → real tokens in the requestFilter.
const W2_HANDLE_KEY = Buffer.alloc(32, 9);
const W2_DISCOVERED = {
  tenant: 'e6b20000-0000-7000-8000-000000000001', user: 'e6b20000-0000-7000-8000-000000000002', membership: 'e6b20000-0000-7000-8000-000000000003',
  link: 'e6b20000-0000-7000-8000-000000000004', email: 'dana.discovered@example.com', envelope: 'e6b20000-0000-7000-8000-0000000000b1',
  bearer: 'Bearer pact-native-sign-access-token-discovered', cookie: 'sign-workspace-pact-discovered',
};
const W2_UPCOMING = {
  tenant: 'e6b20000-0000-7000-8000-000000000011', user: 'e6b20000-0000-7000-8000-000000000012', membership: 'e6b20000-0000-7000-8000-000000000013',
  link: 'e6b20000-0000-7000-8000-000000000014', email: 'uma.upcoming@example.com', envelope: 'e6b20000-0000-7000-8000-0000000000c1',
  bearer: 'Bearer pact-native-sign-access-token-upcoming', cookie: 'sign-workspace-pact-upcoming',
};
// The sender's own envelope awaiting the sender (bound_user_id = Sam).
const W2_AWAITING_ENVELOPE_ID = 'e6b20000-0000-7000-8000-0000000000a1';
// A second sender (Ava, own organization, sign_sender role, a qualifying federated link) whose
// own envelope awaits her through her PROVEN email ⇒ awaiting_you + my_inbox_item_id (a handle).
const W2_AWAITING_SENDER = {
  tenant: 'e6b20000-0000-7000-8000-000000000021', user: 'e6b20000-0000-7000-8000-000000000022', membership: 'e6b20000-0000-7000-8000-000000000023',
  link: 'e6b20000-0000-7000-8000-000000000024', email: 'ava.awaiting@example.com', envelope: 'e6b20000-0000-7000-8000-0000000000d1',
  bearer: 'Bearer pact-native-sign-access-token-awaiting', cookie: 'sign-workspace-pact-awaiting',
};
// Aramo Sign Mobile M-A12 — MUST match pact/consumers/sign-mobile/src/sign-service.consumer.test.ts.
const SIGN_MOBILE_SELF_TOKEN = 'sign-mobile-pact-token-self';
const SIGN_MOBILE_TEMPLATE_ID = 'e6c10000-0000-7000-8000-000000000001';
// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-10 — the published form the public interactions
// (sign-web: GET /v1/sign/forms/public/{token}, start, verify) and the sender list read. The link
// token is HMAC-SHA256(secret, "sign-form-link:" + id + ":" + nonce) (FORMS-1-DV-3): MUST match
// pact/consumers/sign-web-consumer/src/signer-session.consumer.test.ts, which derives it the same way.
// The form template is the second item of the Documents fake (one signing role, one signature field).
const FORM_ID = 'e5f00000-0000-7000-8000-000000000001';
const FORM_TEMPLATE_ID = 'e5f00000-0000-7000-8000-000000000011';
const FORM_TEMPLATE_VERSION_ID = 'e5f00000-0000-7000-8000-000000000012';
const FORM_CHALLENGE_ID = 'e5f00000-0000-7000-8000-000000000021';
const FORM_LINK_SECRET = 'pact-sign-forms-1-link-secret';
const FORM_LINK_NONCE = 'pactSignForms1LinkNonce'.padEnd(43, '0');
const FORM_RESPONDENT_EMAIL = 'riley.respondent@example.com';
// The code the seeded challenge holds; the consumer sends another one (the wrong-code refusal).
const FORM_SEEDED_CODE = '123456';
const SIGN_MOBILE_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe.skipIf(process.env['ARAMO_RUN_PACT_PROVIDER'] !== '1')(
  'pact provider verification — sign-service (apps/sign-service)',
  () => {
    let container: StartedPostgreSqlContainer;
    let db: Client;
    let app: NestExpressApplication;
    let module: TestingModule;
    let port = 0;
    let savedEnv: Partial<Record<string, string | undefined>> = {};
    let senderJwt = '';
    let billingOwnerJwt = '';
    // Documents Amendment A3-4 — the ATS recruiter's own access token (consumer `recruiter`),
    // swapped in for the ats-sign-public-api token-exchange placeholder subject_token.
    let atsRecruiterJwt = '';
    let billingOwnerNativeJwt = '';
    let nativeJwt = '';
    // Aramo Sign W2 — per-user tokens: [native bearer, browser cookie].
    const w2Tokens = new Map<string, string>();
    let letterPdf: Uint8Array = new Uint8Array();

    // PX-1 — in-memory OWNED source storage (DOCUMENT_STORAGE_PORT) so uploads and
    // the server-side field-geometry validation (which re-reads the source PDF)
    // run without S3. Same key/sha256 contract as EsignObjectStorageDocumentAdapter.
    const ownedSources = new Map<string, Uint8Array>();
    const inMemoryStorage: DocumentStoragePort = {
      async putOwnedSource(input: PutOwnedSourceInput) {
        const source_object_key = `tenants/${input.tenant_id}/envelopes/${input.envelope_id}/source/${randomUUID()}`;
        ownedSources.set(source_object_key, new Uint8Array(input.bytes));
        return {
          source_object_key,
          byte_size: input.bytes.byteLength,
          source_sha256: createHash('sha256').update(input.bytes).digest('hex'),
        };
      },
      async getOwnedSource(source_object_key: string) {
        const bytes = ownedSources.get(source_object_key);
        if (bytes === undefined) throw new Error(`owned source ${source_object_key} not found`);
        return bytes;
      },
    };

    // D-7(b) S7 (R-8) — the ONE org contract fake of this verifier: org-service's authorization endpoint
    // (with its consumer scope policy) and every org-service read / command sign-service consumes. The
    // states below seed the organization facts here (ON CONFLICT DO NOTHING semantics, as the identity rows
    // were seeded); the tenant capabilities mirror the entitlement rows (the `sign` consumer filter reads
    // the live `sign` capability at org-service). Every principal stays at authorization version 1 (the
    // fake's default, the tokens' authz_version).
    const org = new InMemoryOrgService({ consumerScopes: filterScopesForConsumer });
    org.defineRoles({
      sign_sender: [...SENDER_SCOPES],
      pact_sign_billing_owner: ['sign:billing:manage'],
      pact_ats_recruiter: ['document:execute'],
    });
    /** A BUSINESS ACTIVE tenant (kept when already seeded) holding `capabilities`. */
    function orgTenant(t: { tenant_id: string; name: string; slug: string; capabilities: readonly string[] }): void {
      if (!org.tenants.has(t.tenant_id)) org.seedTenant({ tenant_id: t.tenant_id, name: t.name, slug: t.slug, kind: 'BUSINESS', status: 'ACTIVE', is_active: true });
      org.grantCapability(t.tenant_id, ...t.capabilities);
    }
    /** A user of the tenant with one active tenant-wide membership (both kept when already seeded), plus `role_key`. */
    function orgMember(m: { tenant_id: string; user_id: string; membership_id: string; email: string; display_name: string; role_key?: string }): void {
      if (!org.users.has(m.user_id)) org.seedUser({ user_id: m.user_id, tenant_id: m.tenant_id, email: m.email, display_name: m.display_name });
      const membership = org.memberships.find((x) => x.membership_id === m.membership_id) ?? org.seedMembership({ tenant_id: m.tenant_id, user_id: m.user_id, membership_id: m.membership_id });
      if (m.role_key !== undefined && !membership.role_keys.includes(m.role_key)) membership.role_keys.push(m.role_key);
    }

    // PX-1 — the sender principal, seeded through the REAL authorization path (org-service's, the fake):
    // a BUSINESS ACTIVE tenant entitled core + sign, a user owned by it with one active membership, and the
    // `sign_sender` role granting sign:envelope:read/create/send (+ document_template:read); authorization
    // version 1 (the token's authz_version). Idempotent — every sender state calls it.
    async function seedSender(): Promise<void> {
      orgTenant({ tenant_id: SENDER_TENANT_ID, name: 'Pact Sign Co', slug: 'pact-sign', capabilities: ['core', 'sign'] });
      orgMember({ tenant_id: SENDER_TENANT_ID, user_id: SENDER_USER_ID, membership_id: SENDER_MEMBERSHIP_ID, email: 'sam.sender@example.com', display_name: 'Sam Sender', role_key: 'sign_sender' });
      for (const capability of ['core', 'sign']) {
        await db.query(
          `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source)
           VALUES ($1, $2::entitlement."Capability", 'PROVISIONING')
           ON CONFLICT (tenant_id, capability) DO NOTHING`,
          [SENDER_TENANT_ID, capability],
        );
      }
      // The governed DEVELOPMENT subscription on the seeded Aramo Sign included plan
      // (100 envelopes / month), so a console send passes the allowance gate.
      // CCP-A4 (MP-A2 N-9, N-11) — explicit product context (no DB default exists) and the
      // arbiter of the one-open-BASE-per-(tenant, product) index. CCP-A5 (N-18) — pinned to the
      // plan's current (PUBLISHED) version, named explicitly (no DB default).
      await db.query(
        `INSERT INTO subscription."TenantSubscription" (id, tenant_id, plan_id, plan_version_id, product_key, composition_role, period_anchor, source, created_by)
         SELECT gen_random_uuid(), $1::uuid, p.id,
                (SELECT v.id FROM subscription."PlanVersion" v WHERE v.plan_id = p.id AND v.status = 'PUBLISHED'),
                p.product_key, 'BASE', now(), 'DEVELOPMENT', 'pact-verify-sign'
           FROM subscription."Plan" p WHERE p.key = 'aramo-sign-included-v1' AND p.product_key = 'sign'
         ON CONFLICT (tenant_id, product_key) WHERE ended_at IS NULL AND composition_role = 'BASE' DO NOTHING`,
        [SENDER_TENANT_ID],
      );
      // ToS v2.0 (effective 2026-11-02 12:00 EST): a Business sender who has not accepted the Sign
      // Terms of Service in force is refused (legal_acceptance_required). Record the sender's
      // acceptance of whatever version is in force, so console sends do not depend on the clock
      // (before the instant nothing is owed and no row is written).
      const tos = effectiveLegalDocument('sign.terms_of_service');
      if (tos !== null) {
        await db.query(
          `INSERT INTO subscription."LegalAcceptance" (id, tenant_id, user_id, subject_email, document_key, version, sha256, context, context_ref)
           SELECT gen_random_uuid(), $1::uuid, $2, 'sam.sender@example.com', $3, $4, $5, 'IN_APP', $6
           WHERE NOT EXISTS (SELECT 1 FROM subscription."LegalAcceptance" WHERE tenant_id = $1::uuid AND user_id = $2 AND document_key = $3 AND version = $4)`,
          [SENDER_TENANT_ID, SENDER_USER_ID, tos.key, tos.version, tos.sha256, `in_app:${SENDER_TENANT_ID}:${SENDER_USER_ID}`],
        );
      }
    }

    // FORMS-1 R-10 — the sender's published form (ACTIVE, no presets), re-created on every state (its
    // responses and codes cascade), and optionally a code sent to the respondent (FORM_SEEDED_CODE).
    async function seedForm(withChallenge = false): Promise<void> {
      await seedSender();
      await db.query(`DELETE FROM sign."SignForm" WHERE id = $1`, [FORM_ID]);
      await db.query(
        `INSERT INTO sign."SignForm" (id, tenant_id, owner_user_id, name, template_ref, template_version_ref, respondent_role_key, link_nonce, link_token_hash)
         VALUES ($1, $2, $3, 'Volunteer waiver', $4, $5, 'participant', $6, $7)`,
        [FORM_ID, SENDER_TENANT_ID, SENDER_USER_ID, FORM_TEMPLATE_ID, FORM_TEMPLATE_VERSION_ID, FORM_LINK_NONCE, hashFormLinkToken(formLinkToken(FORM_LINK_SECRET, FORM_ID, FORM_LINK_NONCE))],
      );
      if (withChallenge) {
        await db.query(
          `INSERT INTO sign."SignFormEmailChallenge" (id, tenant_id, form_id, email_hash, code_hash, expires_at)
           VALUES ($1, $2, $3, $4, $5, now() + interval '10 minutes')`,
          [FORM_CHALLENGE_ID, SENDER_TENANT_ID, FORM_ID, formEmailHash(FORM_ID, FORM_RESPONDENT_EMAIL), hashPersonalOtp(FORM_CHALLENGE_ID, 'email', FORM_SEEDED_CODE)],
        );
      }
    }
    // FORMS-1 R-10 — sign.forms may be dark (it shipped NOT_AVAILABLE; AVAILABLE since F-D7 2026-12-17). The
    // forms states switch it on for their
    // own interaction only (the gate reads the registry at every call) and set the link secret
    // (SIGN_WEBHOOK_SIGNING_SECRET); every other interaction runs with the deployment's values.
    let formsEnvSaved: { secret: string | undefined; availability: string | undefined } | null = null;
    const formsOn = async (): Promise<void> => {
      const registry = FEATURE_AVAILABILITY as Record<string, string>;
      formsEnvSaved = { secret: process.env['SIGN_WEBHOOK_SIGNING_SECRET'], availability: registry['sign.forms'] };
      registry['sign.forms'] = 'AVAILABLE';
      process.env['SIGN_WEBHOOK_SIGNING_SECRET'] = FORM_LINK_SECRET;
    };
    const formsOff = async (): Promise<void> => {
      if (formsEnvSaved === null) return;
      const registry = FEATURE_AVAILABILITY as Record<string, string>;
      if (formsEnvSaved.availability === undefined) delete registry['sign.forms'];
      else registry['sign.forms'] = formsEnvSaved.availability;
      if (formsEnvSaved.secret === undefined) delete process.env['SIGN_WEBHOOK_SIGNING_SECRET'];
      else process.env['SIGN_WEBHOOK_SIGNING_SECRET'] = formsEnvSaved.secret;
      formsEnvSaved = null;
    };
    const formsState = (seed: () => Promise<void>) =>
      ({
        setup: async () => {
          await formsOn();
          await seed();
          return undefined;
        },
        teardown: async () => {
          await formsOff();
          return undefined;
        },
      }) as never;

    // CCP-A6 — the governed-subscription billing owner (real RBAC at org-service, the fake: a role granting
    // sign:billing:manage; the tenant entitled core + sign) and an open MANUAL Sign subscription.
    /** `arrangement` (CCP-PERSONAL-ARRANGED-1): set on the governed row by EVERY call, so each state is deterministic. */
    async function seedGovernedBillingOwner(arrangement: 'COMP' | 'AGREED' | null = null): Promise<void> {
      orgTenant({ tenant_id: GOV_TENANT_ID, name: 'Pact Governed Co', slug: 'pact-governed', capabilities: ['core', 'sign'] });
      orgMember({ tenant_id: GOV_TENANT_ID, user_id: GOV_USER_ID, membership_id: GOV_MEMBERSHIP_ID, email: 'bo.owner@example.com', display_name: 'Bo Owner', role_key: 'pact_sign_billing_owner' });
      for (const capability of ['core', 'sign']) {
        await db.query(
          `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source) VALUES ($1, $2::entitlement."Capability", 'PROVISIONING') ON CONFLICT (tenant_id, capability) DO NOTHING`,
          [GOV_TENANT_ID, capability],
        );
      }
      // The governed (MANUAL, Aramo-managed) subscription; explicit product, composition and pin.
      await db.query(
        `INSERT INTO subscription."TenantSubscription" (id, tenant_id, plan_id, plan_version_id, product_key, composition_role, period_anchor, source, created_by)
         SELECT gen_random_uuid(), $1::uuid, p.id,
                (SELECT v.id FROM subscription."PlanVersion" v WHERE v.plan_id = p.id AND v.status = 'PUBLISHED'),
                p.product_key, 'BASE', now(), 'MANUAL', 'pact-verify-sign'
           FROM subscription."Plan" p WHERE p.key = 'aramo-sign-included-v1' AND p.product_key = 'sign'
         ON CONFLICT (tenant_id, product_key) WHERE ended_at IS NULL AND composition_role = 'BASE' DO NOTHING`,
        [GOV_TENANT_ID],
      );
      await db.query(
        `UPDATE subscription."TenantSubscription" SET arrangement = $2 WHERE tenant_id = $1::uuid AND product_key = 'sign' AND composition_role = 'BASE' AND ended_at IS NULL`,
        [GOV_TENANT_ID, arrangement],
      );
    }
    // Billing must be configured for checkout to reach the governed-subscription decision (no
    // provider call is made: the refusal precedes every side effect). Scoped to the one state.
    // STRIPE_API_BASE points at a closed local port: should any provider call ever be reached, it
    // fails (503) instead of leaving the harness.
    const BILLING_ENV = {
      STRIPE_SECRET_KEY: 'sk_test_pact_verify_sign',
      STRIPE_WEBHOOK_SECRET: 'whsec_pact_verify_sign',
      STRIPE_API_BASE: 'http://127.0.0.1:9',
      STRIPE_PLAN_PRICES: 'aramo-sign-standard-business-v1=price_pact_business',
    } as const;
    const billingEnvSaved: Partial<Record<string, string | undefined>> = {};
    let appIssueEnvSaved: string | undefined;

    // PX-1 — one sender-authored (OWNED-source) envelope fixture. NO deletes:
    // SignatureEvent is append-only; each interaction names its own envelope id.
    // The OWNED document's source bytes are a real one-page 612x792 PDF placed in
    // the in-memory store under the row's source_object_key, so field geometry is
    // validated against a real page.
    async function seedSenderEnvelope(f: {
      envelopeId: string;
      status: 'DRAFT' | 'SENT';
      document?: boolean;
      recipient?: boolean;
      signatureField?: boolean;
    }): Promise<void> {
      await seedSender();
      const sent = f.status === 'SENT';
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by, sent_at)
         VALUES ($1,$2,'Offer letter',$3,'SINGLE_SIGNATURE',$4, ${sent ? 'now()' : 'NULL'})
         ON CONFLICT (id) DO NOTHING`,
        [f.envelopeId, SENDER_TENANT_ID, f.status, SENDER_USER_ID],
      );
      const docId = childId(f.envelopeId, 2);
      const signerId = childId(f.envelopeId, 3);
      if (f.document === true) {
        const key = `tenants/${SENDER_TENANT_ID}/envelopes/${f.envelopeId}/source/pact-seed`;
        ownedSources.set(key, letterPdf);
        await db.query(
          `INSERT INTO "sign"."EnvelopeDocument"
             (id, tenant_id, envelope_id, source_mode, source_object_key, content_type, byte_size, title, source_sha256, ordinal)
           VALUES ($1,$2,$3,'OWNED',$4,'application/pdf',$5,'Offer letter',$6,1)
           ON CONFLICT (id) DO NOTHING`,
          [docId, SENDER_TENANT_ID, f.envelopeId, key, letterPdf.byteLength, createHash('sha256').update(letterPdf).digest('hex')],
        );
      }
      if (f.recipient === true) {
        await db.query(
          `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status)
           VALUES ($1,$2,$3,'jane@example.com','Jane Doe',1,'PENDING')
           ON CONFLICT (id) DO NOTHING`,
          [signerId, SENDER_TENANT_ID, f.envelopeId],
        );
      }
      if (f.signatureField === true) {
        await db.query(
          `INSERT INTO "sign"."SignatureField" (id, tenant_id, envelope_document_id, signer_id, field_type, page_number, x, y, width, height, required)
           VALUES ($1,$2,$3,$4,'SIGNATURE',0,72,100,180,40,true)
           ON CONFLICT (id) DO NOTHING`,
          [childId(f.envelopeId, 4), SENDER_TENANT_ID, docId, signerId],
        );
      }
      await db.query(
        `INSERT INTO "sign"."SignatureEvent" (id, tenant_id, envelope_id, event_type, actor_type, actor_ref, previous_event_hash, event_hash)
         VALUES ($1,$2,$3,$4,'SERVICE',$5,NULL,$6)
         ON CONFLICT (id) DO NOTHING`,
        [childId(f.envelopeId, 9), SENDER_TENANT_ID, f.envelopeId, sent ? 'ENVELOPE_SENT' : 'ENVELOPE_CREATED', SENDER_USER_ID, `ew-seed-${f.envelopeId}`],
      );
    }
    // Aramo Sign Mobile — the sign-mobile states (fresh ids; idempotent).
    async function seedMobileNotification(): Promise<void> {
      await seedSender();
      await db.query(
        `INSERT INTO "sign"."SignUserNotification" (id, tenant_id, user_id, type, audience, envelope_id, envelope_subject, actor_name, dedupe_key)
         VALUES ($1,$2,$3,'SIGNED','SENDER',$4,'Offer letter','Jane Doe','pact-sign-mobile-1')
         ON CONFLICT (id) DO NOTHING`,
        [SIGN_MOBILE_NOTIFICATION_ID, SENDER_TENANT_ID, SENDER_USER_ID, SIGN_MOBILE_NOTIFIED_ENVELOPE_ID],
      );
    }
    async function seedMobileSavedSignature(): Promise<void> {
      await seedSender();
      await db.query(
        `INSERT INTO "sign"."SignSavedSignature" (id, tenant_id, user_id, slot, kind, typed_name, font_key, image_data_url)
         VALUES (gen_random_uuid(),$1,$2,'signature','TYPED','Sam Sender','caveat',$3)
         ON CONFLICT (tenant_id, user_id, slot) DO NOTHING`,
        [SENDER_TENANT_ID, SENDER_USER_ID, SIGN_MOBILE_PNG],
      );
    }
    // Aramo Sign Mobile M-A12 W1-E — the sender's Sign profile and settings.
    async function seedMobileProfile(): Promise<void> {
      await seedSender();
      await db.query(
        `INSERT INTO "sign"."SignUserProfile" (tenant_id, user_id, display_name, title, company, country, phone)
         VALUES ($1,$2,'Sam Sender','Account Manager','Pact Sign Co','US','+14155550123')
         ON CONFLICT (tenant_id, user_id) DO NOTHING`,
        [SENDER_TENANT_ID, SENDER_USER_ID],
      );
      await db.query(
        `INSERT INTO "sign"."SignUserSettings" (tenant_id, user_id, date_format, default_field_size)
         VALUES ($1,$2,'DD/MM/YYYY','M')
         ON CONFLICT (tenant_id, user_id) DO NOTHING`,
        [SENDER_TENANT_ID, SENDER_USER_ID],
      );
    }
    // Aramo Sign Mobile M-A12 W1-A — a SENT self-sign envelope: its one recipient is the
    // signed-in sender (bound to them, their verified email), so "Sign now" is offered.
    async function seedMobileSelfSignEnvelope(envelopeId: string): Promise<void> {
      await seedSenderEnvelope({ envelopeId, status: 'SENT', document: true });
      await db.query(`UPDATE "sign"."SignatureEnvelope" SET envelope_mode = 'SELF', signer_date_format = 'MM/DD/YYYY' WHERE id = $1`, [envelopeId]);
      const docId = childId(envelopeId, 2);
      const signerId = childId(envelopeId, 3);
      await db.query(
        `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status, bound_user_id)
         VALUES ($1,$2,$3,'sam.sender@example.com','Sam Sender',1,'PENDING',$4)
         ON CONFLICT (id) DO NOTHING`,
        [signerId, SENDER_TENANT_ID, envelopeId, SENDER_USER_ID],
      );
      await db.query(
        `INSERT INTO "sign"."SignatureField" (id, tenant_id, envelope_document_id, signer_id, field_type, page_number, x, y, width, height, required)
         VALUES ($1,$2,$3,$4,'SIGNATURE',0,72,100,180,40,true), ($5,$2,$3,$4,'FIRST_NAME',0,72,160,150,22,true)
         ON CONFLICT (id) DO NOTHING`,
        [childId(envelopeId, 4), SENDER_TENANT_ID, docId, signerId, childId(envelopeId, 5)],
      );
    }
    // M-A12 W1-C.2 — the self-sign envelope with a live SELF session that accepted the disclosure.
    // SIG-11 — `token` names the session's own capability token (default: the mobile text-layer one).
    async function seedMobileSelfSession(envelopeId: string, token: string = SIGN_MOBILE_SELF_TOKEN): Promise<void> {
      await seedMobileSelfSignEnvelope(envelopeId);
      const signerId = childId(envelopeId, 3);
      const sessionId = childId(envelopeId, 6);
      await db.query(
        `INSERT INTO "sign"."SigningSession" (id, tenant_id, envelope_id, signer_id, token_hash, status, expires_at, origin, authenticated_user_id)
         VALUES ($1,$2,$3,$4,$5,'ISSUED', now() + interval '30 minutes','SELF',$6)
         ON CONFLICT (id) DO NOTHING`,
        [sessionId, SENDER_TENANT_ID, envelopeId, signerId, createHash('sha256').update(token).digest('base64url'), SENDER_USER_ID],
      );
      await db.query(
        `INSERT INTO "sign"."SignerDisclosureAcceptance" (id, tenant_id, signer_id, disclosure_version, disclosure_text_hash, session_id)
         SELECT gen_random_uuid(),$1,$2,'v1',$3,$4
          WHERE NOT EXISTS (SELECT 1 FROM "sign"."SignerDisclosureAcceptance" WHERE signer_id = $2)`,
        [SENDER_TENANT_ID, signerId, 'a'.repeat(64), sessionId],
      );
    }
    // A SENT sender envelope whose signer was reminded a moment ago (the 60-minute
    // cooldown applies; M-A3 §7).
    async function seedMobileRemindedEnvelope(envelopeId: string): Promise<void> {
      await seedSenderEnvelope({ envelopeId, status: 'SENT', document: true, recipient: true, signatureField: true });
      await db.query(
        `INSERT INTO "sign"."SignatureEvent" (id, tenant_id, envelope_id, signer_id, event_type, actor_type, actor_ref, payload, previous_event_hash, event_hash, occurred_at)
         VALUES ($1,$2,$3,$4,'SIGNATURE_REMINDER_SENT','SERVICE',$5,$6::jsonb,$7,$8, now())
         ON CONFLICT (id) DO NOTHING`,
        [childId(envelopeId, 8), SENDER_TENANT_ID, envelopeId, childId(envelopeId, 3), SENDER_USER_ID, JSON.stringify({ signer_ids: [childId(envelopeId, 3)] }), `ew-seed-${envelopeId}`, `ew-remind-${envelopeId}`],
      );
    }
    // A document another organization sent to the sender's email, claimed into
    // their inbox (a live recipient binding; Sign Unified Product S-7).
    async function seedMobileInbox(): Promise<void> {
      await seedSender();
      const signer = childId(SIGN_MOBILE_INBOX_ENVELOPE_ID, 3);
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by, sent_at, expires_at)
         VALUES ($1,$2,'Contractor agreement','SENT','SINGLE_SIGNATURE',$3, now(), now() + interval '30 days')
         ON CONFLICT (id) DO NOTHING`,
        [SIGN_MOBILE_INBOX_ENVELOPE_ID, TENANT_ID, CREATED_BY],
      );
      await db.query(
        `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status)
         VALUES ($1,$2,$3,'sam.sender@example.com','Sam Sender',1,'PENDING')
         ON CONFLICT (id) DO NOTHING`,
        [signer, TENANT_ID, SIGN_MOBILE_INBOX_ENVELOPE_ID],
      );
      await db.query(
        `INSERT INTO "sign"."SignRecipientBinding" (id, envelope_tenant_id, envelope_id, signer_id, user_id, user_tenant_id, email)
         VALUES ($1,$2,$3,$4,$5,$6,'sam.sender@example.com')
         ON CONFLICT (id) DO NOTHING`,
        [SIGN_MOBILE_INBOX_BINDING_ID, TENANT_ID, SIGN_MOBILE_INBOX_ENVELOPE_ID, signer, SENDER_USER_ID, SENDER_TENANT_ID],
      );
      // Aramo Sign W2 (W-3) — can_sign needs the recipient's live emailed link.
      await db.query(
        `INSERT INTO "sign"."SigningSession" (id, tenant_id, envelope_id, signer_id, token_hash, status, expires_at, origin)
         VALUES ($1,$2,$3,$4,$5,'ISSUED', now() + interval '7 days','LINK')
         ON CONFLICT (id) DO NOTHING`,
        [childId(SIGN_MOBILE_INBOX_ENVELOPE_ID, 5), TENANT_ID, SIGN_MOBILE_INBOX_ENVELOPE_ID, signer, hashToken('pact-sign-mobile-inbox-link')],
      );
    }

    // Aramo Sign W2 — a recipient account (own BUSINESS organization entitled core + sign, one
    // membership, no Sign role: the inbox is a recipient right) with a qualifying federated link.
    async function seedW2Recipient(u: typeof W2_DISCOVERED): Promise<void> {
      orgTenant({ tenant_id: u.tenant, name: `pact-w2-${u.tenant.slice(-2)}`, slug: `pact-w2-${u.tenant.slice(-2)}`, capabilities: ['core', 'sign'] });
      orgMember({ tenant_id: u.tenant, user_id: u.user, membership_id: u.membership, email: u.email, display_name: 'W2 Recipient' });
      for (const capability of ['core', 'sign']) {
        await db.query(
          `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source) VALUES ($1, $2::entitlement."Capability", 'PROVISIONING') ON CONFLICT (tenant_id, capability) DO NOTHING`,
          [u.tenant, capability],
        );
      }
      await db.query(
        `INSERT INTO auth_storage."ExternalIdentity" (id, provider, provider_subject, user_id, email_snapshot, created_at, updated_at)
         VALUES ($1, 'cognito', $2, $3, $4, '2026-01-01T00:00:00Z', now()) ON CONFLICT (id) DO NOTHING`,
        [u.link, `pact-w2-${u.link}`, u.user, u.email],
      );
      await db.query(`INSERT INTO auth_storage."ExternalIdentityIdp" (external_identity_id, idp) VALUES ($1, 'google') ON CONFLICT (external_identity_id) DO NOTHING`, [u.link]);
    }
    // Another organization's SENT envelope addressed to the recipient's email (different case:
    // matching is normalized). `first` adds an earlier pending signer (SEQUENTIAL ⇒ upcoming);
    // otherwise the recipient holds a live emailed link (W-3) and can sign now.
    async function seedW2Envelope(u: typeof W2_DISCOVERED, subject: string, first: boolean): Promise<void> {
      await seedW2Recipient(u);
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, routing_mode, created_by, sent_at, expires_at)
         VALUES ($1, $2, $3, 'SENT', $4, $5, $6, now(), now() + interval '30 days') ON CONFLICT (id) DO NOTHING`,
        [u.envelope, TENANT_ID, subject, first ? 'MULTI_SIGNATURE' : 'SINGLE_SIGNATURE', first ? 'SEQUENTIAL' : 'PARALLEL', CREATED_BY],
      );
      const mine = childId(u.envelope, 3);
      if (first) {
        await db.query(
          `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status) VALUES ($1, $2, $3, 'first.signer@example.com', 'First Signer', 1, 'PENDING') ON CONFLICT (id) DO NOTHING`,
          [childId(u.envelope, 2), TENANT_ID, u.envelope],
        );
      }
      await db.query(
        `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status) VALUES ($1, $2, $3, $4, 'W2 Recipient', $5, 'PENDING') ON CONFLICT (id) DO NOTHING`,
        [mine, TENANT_ID, u.envelope, u.email.toUpperCase(), first ? 2 : 1],
      );
      if (!first) {
        await db.query(
          `INSERT INTO "sign"."SigningSession" (id, tenant_id, envelope_id, signer_id, token_hash, status, expires_at, origin)
           VALUES ($1, $2, $3, $4, $5, 'ISSUED', now() + interval '7 days', 'LINK') ON CONFLICT (id) DO NOTHING`,
          [childId(u.envelope, 5), TENANT_ID, u.envelope, mine, hashToken(`pact-w2-link-${u.envelope}`)],
        );
      }
    }
    async function seedW2Awaiting(): Promise<void> {
      await seedSender();
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by, sent_at)
         VALUES ($1, $2, 'Offer letter', 'SENT', 'SINGLE_SIGNATURE', $3, now()) ON CONFLICT (id) DO NOTHING`,
        [W2_AWAITING_ENVELOPE_ID, SENDER_TENANT_ID, SENDER_USER_ID],
      );
      await db.query(
        `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status, bound_user_id)
         VALUES ($1, $2, $3, 'sam.sender@example.com', 'Sam Sender', 1, 'PENDING', $4) ON CONFLICT (id) DO NOTHING`,
        [childId(W2_AWAITING_ENVELOPE_ID, 3), SENDER_TENANT_ID, W2_AWAITING_ENVELOPE_ID, SENDER_USER_ID],
      );
      await db.query(
        `INSERT INTO "sign"."SignatureEvent" (id, tenant_id, envelope_id, event_type, actor_type, actor_ref, previous_event_hash, event_hash)
         VALUES ($1, $2, $3, 'ENVELOPE_SENT', 'SERVICE', $4, NULL, $5) ON CONFLICT (id) DO NOTHING`,
        [childId(W2_AWAITING_ENVELOPE_ID, 9), SENDER_TENANT_ID, W2_AWAITING_ENVELOPE_ID, SENDER_USER_ID, `ew-seed-${W2_AWAITING_ENVELOPE_ID}`],
      );
    }

    async function seedW2AwaitingSender(): Promise<void> {
      await seedSender(); // the sign_sender role and its scopes
      const u = W2_AWAITING_SENDER;
      await seedW2Recipient(u);
      orgMember({ tenant_id: u.tenant, user_id: u.user, membership_id: u.membership, email: u.email, display_name: 'W2 Recipient', role_key: 'sign_sender' });
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by, sent_at)
         VALUES ($1, $2, 'Self-sent agreement', 'SENT', 'SINGLE_SIGNATURE', $3, now()) ON CONFLICT (id) DO NOTHING`,
        [u.envelope, u.tenant, u.user],
      );
      await db.query(
        `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status) VALUES ($1, $2, $3, $4, 'Ava', 1, 'PENDING') ON CONFLICT (id) DO NOTHING`,
        [childId(u.envelope, 3), u.tenant, u.envelope, u.email],
      );
      await db.query(
        `INSERT INTO "sign"."SigningSession" (id, tenant_id, envelope_id, signer_id, token_hash, status, expires_at, origin)
         VALUES ($1, $2, $3, $4, $5, 'ISSUED', now() + interval '7 days', 'LINK') ON CONFLICT (id) DO NOTHING`,
        [childId(u.envelope, 5), u.tenant, u.envelope, childId(u.envelope, 3), hashToken(`pact-w2-link-${u.envelope}`)],
      );
      await db.query(
        `INSERT INTO "sign"."SignatureEvent" (id, tenant_id, envelope_id, event_type, actor_type, actor_ref, previous_event_hash, event_hash)
         VALUES ($1, $2, $3, 'ENVELOPE_SENT', 'SERVICE', $4, NULL, $5) ON CONFLICT (id) DO NOTHING`,
        [childId(u.envelope, 9), u.tenant, u.envelope, u.user, `ew-seed-${u.envelope}`],
      );
    }

    const envelopeParam = (params: unknown): string => {
      const id = (params as { envelope_id?: unknown } | undefined)?.envelope_id;
      if (typeof id !== 'string') throw new Error('provider state requires an envelope_id param');
      return id;
    };

    // Seed a signature envelope (+ document, signer, one hash-chained event) so
    // the GET and evidence interactions resolve. Idempotent (delete-then-insert).
    async function seedEnvelope(): Promise<void> {
      // SignatureEvent → envelope is onDelete:Restrict — clear events before the
      // envelope (idempotent re-seed across interactions sharing this state).
      await db.query(`DELETE FROM "sign"."SignatureEvent" WHERE envelope_id = $1`, [ENVELOPE_ID]);
      await db.query(`DELETE FROM "sign"."SignatureEnvelope" WHERE id = $1`, [ENVELOPE_ID]);
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by)
         VALUES ($1,$2,'Offer Letter','DRAFT','SINGLE_SIGNATURE',$3)`,
        [ENVELOPE_ID, TENANT_ID, CREATED_BY],
      );
      await db.query(
        `INSERT INTO "sign"."EnvelopeDocument" (id, tenant_id, envelope_id, document_ref, document_revision_ref, source_object_key, title, source_sha256, ordinal)
         VALUES (gen_random_uuid(),$1,$2,$3,$4,'a3-owned-seed','offer.pdf',$5,1)`,
        [TENANT_ID, ENVELOPE_ID, DOC_REF, REV_REF, SHA256],
      );
      await db.query(
        `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status)
         VALUES ($1,$2,$3,'jane@example.com','Jane Doe',1,'PENDING')`,
        [SIGNER_ID, TENANT_ID, ENVELOPE_ID],
      );
      await db.query(
        `INSERT INTO "sign"."SignatureEvent" (id, tenant_id, envelope_id, event_type, actor_type, previous_event_hash, event_hash)
         VALUES (gen_random_uuid(),$1,$2,'ENVELOPE_CREATED','SERVICE',NULL,'seed-event-chain-hash')`,
        [TENANT_ID, ENVELOPE_ID],
      );
    }

    // COMM-RECRUITER-W1 (W1-C) — a dedicated SENT envelope (RTR_ENVELOPE_ID) with a
    // PENDING (incomplete) signer over its OWN unique (RTR_DOC_REF, RTR_REV_REF),
    // for both the reverse-lookup and the reminder states. Unique refs guarantee
    // the reverse lookup resolves EXACTLY ONE non-terminal envelope (no ambiguity).
    async function seedRtrEnvelope(): Promise<void> {
      await db.query(`DELETE FROM "sign"."SignatureEvent" WHERE envelope_id = $1`, [RTR_ENVELOPE_ID]);
      await db.query(`DELETE FROM "sign"."SigningSession" WHERE envelope_id = $1`, [RTR_ENVELOPE_ID]);
      await db.query(`DELETE FROM "sign"."SignatureEnvelope" WHERE id = $1`, [RTR_ENVELOPE_ID]);
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by)
         VALUES ($1,$2,'Right to Represent','SENT','SINGLE_SIGNATURE',$3)`,
        [RTR_ENVELOPE_ID, TENANT_ID, CREATED_BY],
      );
      await db.query(
        `INSERT INTO "sign"."EnvelopeDocument" (id, tenant_id, envelope_id, document_ref, document_revision_ref, source_object_key, title, source_sha256, ordinal)
         VALUES (gen_random_uuid(),$1,$2,$3,$4,'a3-owned-seed','rtr.pdf',$5,1)`,
        [TENANT_ID, RTR_ENVELOPE_ID, RTR_DOC_REF, RTR_REV_REF, SHA256],
      );
      await db.query(
        `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status)
         VALUES ($1,$2,$3,'jane@example.com','Jane Doe',1,'PENDING')`,
        [RTR_SIGNER_ID, TENANT_ID, RTR_ENVELOPE_ID],
      );
      await db.query(
        `INSERT INTO "sign"."SignatureEvent" (id, tenant_id, envelope_id, event_type, actor_type, previous_event_hash, event_hash)
         VALUES (gen_random_uuid(),$1,$2,'ENVELOPE_SENT','SERVICE',NULL,'seed-rtr-event-chain-hash')`,
        [TENANT_ID, RTR_ENVELOPE_ID],
      );
    }

    // DOC-4C (R1 seam A) — seed ONE independent signer-session fixture (envelope +
    // document + signer + head event + ISSUED session). NO deletes: SignatureEvent
    // is append-only; each op uses a distinct envelope/token so nothing is re-seeded.
    // Only the sha256.base64url hash of the raw token persists (R17).
    async function seedSignerFixture(f: {
      envelopeId: string;
      envDocId: string;
      signerId: string;
      sessionId: string;
      token: string;
      disclosure?: boolean;
      field?: boolean;
      fieldId?: string;
      secondSignerId?: string;
      // M-A6 §2 — configured fields (Name / Checkbox) for this signer.
      // FIELD-PARITY-2 B-1 / B-2 — a configured field may carry a key and a condition, and be optional.
      configured?: Array<{
        id: string;
        field_type: string;
        y: number;
        label?: string;
        name_mode?: string;
        required?: boolean;
        field_key?: string;
        condition?: { trigger_key: string; when: string; values?: string[] };
        // FIELD-PARITY-2 B-6 follow-up — a value the server already holds (filled_at now()).
        value?: string;
      }>;
    }): Promise<void> {
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by)
         VALUES ($1,$2,'Offer Letter','SENT','SINGLE_SIGNATURE',$3)`,
        [f.envelopeId, TENANT_ID, CREATED_BY],
      );
      await db.query(
        `INSERT INTO "sign"."EnvelopeDocument" (id, tenant_id, envelope_id, document_ref, document_revision_ref, source_object_key, title, source_sha256, ordinal)
         VALUES ($1,$2,$3,$4,$5,'a3-owned-seed','offer.pdf',$6,1)`,
        [f.envDocId, TENANT_ID, f.envelopeId, DOC_REF, REV_REF, SHA256],
      );
      await db.query(
        `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status)
         VALUES ($1,$2,$3,'jane@example.com','Jane Doe',1,'PENDING')`,
        [f.signerId, TENANT_ID, f.envelopeId],
      );
      if (f.secondSignerId !== undefined) {
        await db.query(
          `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status)
           VALUES ($1,$2,$3,'john@example.com','John Roe',2,'PENDING')`,
          [f.secondSignerId, TENANT_ID, f.envelopeId],
        );
      }
      await db.query(
        `INSERT INTO "sign"."SignatureEvent" (id, tenant_id, envelope_id, event_type, actor_type, previous_event_hash, event_hash)
         VALUES (gen_random_uuid(),$1,$2,'ENVELOPE_CREATED','SERVICE',NULL,$3)`,
        [TENANT_ID, f.envelopeId, `sw-seed-${f.envelopeId}`],
      );
      await db.query(
        `INSERT INTO "sign"."SigningSession" (id, tenant_id, envelope_id, signer_id, token_hash, status, expires_at)
         VALUES ($1,$2,$3,$4,$5,'ISSUED', now() + interval '7 days')`,
        [f.sessionId, TENANT_ID, f.envelopeId, f.signerId, hashToken(f.token)],
      );
      if (f.disclosure === true) {
        await db.query(
          `INSERT INTO "sign"."SignerDisclosureAcceptance" (id, tenant_id, signer_id, disclosure_version, disclosure_text_hash, session_id)
           VALUES (gen_random_uuid(),$1,$2,'v1',$3,$4)`,
          [TENANT_ID, f.signerId, 'a'.repeat(64), f.sessionId],
        );
      }
      if (f.field === true && f.fieldId !== undefined) {
        await db.query(
          `INSERT INTO "sign"."SignatureField" (id, tenant_id, envelope_document_id, signer_id, field_type, page_number, x, y, required)
           VALUES ($1,$2,$3,$4,'SIGNATURE',1,10,10,true)`,
          [f.fieldId, TENANT_ID, f.envDocId, f.signerId],
        );
      }
      for (const c of f.configured ?? []) {
        await db.query(
          `INSERT INTO "sign"."SignatureField" (id, tenant_id, envelope_document_id, signer_id, field_type, page_number, x, y, width, height, required, label, name_mode, field_key, condition)
           VALUES ($1,$2,$3,$4,$5,0,72,$6,200,14,$9,$7,$8,$10,$11::jsonb)`,
          [
            c.id,
            TENANT_ID,
            f.envDocId,
            f.signerId,
            c.field_type,
            c.y,
            c.label ?? null,
            c.name_mode ?? null,
            c.required ?? true,
            c.field_key ?? null,
            c.condition === undefined ? null : JSON.stringify(c.condition),
          ],
        );
        if (c.value !== undefined) {
          await db.query(`UPDATE "sign"."SignatureField" SET value = $2, filled_at = now() WHERE id = $1`, [c.id, c.value]);
        }
      }
    }

    // Aramo Sign launch — a distinct COMPLETED envelope with an executed document,
    // a certificate and a signer signed-copy access grant (only the token hash is
    // stored). Fresh ids; nothing is re-seeded.
    async function seedSignedCopyGrant(): Promise<void> {
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by, completed_at)
         VALUES ($1,$2,'Offer Letter','COMPLETED','SINGLE_SIGNATURE',$3, now())`,
        [X_ENVELOPE_ID, TENANT_ID, CREATED_BY],
      );
      await db.query(
        `INSERT INTO "sign"."EnvelopeDocument" (id, tenant_id, envelope_id, document_ref, document_revision_ref, source_object_key, title, source_sha256, ordinal)
         VALUES ($1,$2,$3,$4,$5,'a3-owned-seed','offer.pdf',$6,1)`,
        [X_ENV_DOC_ID, TENANT_ID, X_ENVELOPE_ID, DOC_REF, REV_REF, SHA256],
      );
      await db.query(
        `INSERT INTO "sign"."ExecutedDocument" (id, tenant_id, envelope_id, envelope_document_id, source_sha256, executed_sha256, byte_size, executed_bytes)
         VALUES (gen_random_uuid(),$1,$2,$3,$4,$5,8, decode('255044462d312e34','hex'))`,
        [TENANT_ID, X_ENVELOPE_ID, X_ENV_DOC_ID, SHA256, 'b'.repeat(64)],
      );
      await db.query(
        `INSERT INTO "sign"."ExecutionCertificate" (id, tenant_id, envelope_id, certificate_sha256, byte_size, certificate_bytes)
         VALUES (gen_random_uuid(),$1,$2,$3,4, decode('63657274','hex'))`,
        [TENANT_ID, X_ENVELOPE_ID, 'c'.repeat(64)],
      );
      await db.query(
        `INSERT INTO "sign"."ExecutedAccessGrant" (id, tenant_id, envelope_id, signer_id, token_hash, expires_at)
         VALUES ($1,$2,$3,$4,$5, now() + interval '30 days')`,
        [X_GRANT_ID, TENANT_ID, X_ENVELOPE_ID, X_SIGNER_ID, hashToken(TOKEN_EXECUTED)],
      );
    }

    // M-A5 §2.2 — a SENT envelope (OWNED source) with an ON_SEND copy recipient holding
    // a COPY_VIEW grant (only the token hash is stored). Fresh ids; idempotent.
    async function seedCopyGrant(): Promise<void> {
      const key = `tenants/${TENANT_ID}/envelopes/${CP_ENVELOPE_ID}/source/pact-copy`;
      ownedSources.set(key, letterPdf);
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by, sent_at)
         VALUES ($1,$2,'Offer Letter','SENT','SINGLE_SIGNATURE',$3, now()) ON CONFLICT (id) DO NOTHING`,
        [CP_ENVELOPE_ID, TENANT_ID, CREATED_BY],
      );
      await db.query(
        `INSERT INTO "sign"."EnvelopeDocument" (id, tenant_id, envelope_id, source_mode, source_object_key, content_type, byte_size, title, source_sha256, ordinal)
         VALUES ($1,$2,$3,'OWNED',$4,'application/pdf',$5,'offer.pdf',$6,1) ON CONFLICT (id) DO NOTHING`,
        [CP_ENV_DOC_ID, TENANT_ID, CP_ENVELOPE_ID, key, letterPdf.byteLength, createHash('sha256').update(letterPdf).digest('hex')],
      );
      await db.query(
        `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status, recipient_kind, copy_delivery)
         VALUES ($1,$2,$3,'casey@example.com','Casey Copy',2,'PENDING','RECEIVES_COPY','ON_SEND') ON CONFLICT (id) DO NOTHING`,
        [CP_SIGNER_ID, TENANT_ID, CP_ENVELOPE_ID],
      );
      await db.query(
        `INSERT INTO "sign"."ExecutedAccessGrant" (id, tenant_id, envelope_id, signer_id, token_hash, expires_at, access_kind)
         VALUES (gen_random_uuid(),$1,$2,$3,$4, now() + interval '30 days','COPY_VIEW') ON CONFLICT (token_hash) DO NOTHING`,
        [TENANT_ID, CP_ENVELOPE_ID, CP_SIGNER_ID, hashToken(TOKEN_COPY)],
      );
    }

    // DOC-4C (R1 seam B) — seed a distinct COMPLETED envelope with an executed
    // document + execution certificate so the executed-artifact pull resolves. NO
    // delete (fresh id; SignatureEvent append-only).
    async function seedExecutedEnvelope(): Promise<void> {
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by)
         VALUES ($1,$2,'Offer Letter','COMPLETED','SINGLE_SIGNATURE',$3)`,
        [EXEC_ENVELOPE_ID, TENANT_ID, CREATED_BY],
      );
      await db.query(
        `INSERT INTO "sign"."EnvelopeDocument" (id, tenant_id, envelope_id, document_ref, document_revision_ref, source_object_key, title, source_sha256, ordinal)
         VALUES ($1,$2,$3,$4,$5,'a3-owned-seed','offer.pdf',$6,1)`,
        [EXEC_ENV_DOC_ID, TENANT_ID, EXEC_ENVELOPE_ID, DOC_REF, REV_REF, SHA256],
      );
      await db.query(
        `INSERT INTO "sign"."ExecutedDocument" (id, tenant_id, envelope_id, envelope_document_id, source_sha256, executed_sha256, byte_size, executed_bytes)
         VALUES (gen_random_uuid(),$1,$2,$3,$4,$5,8, decode('255044462d312e34','hex'))`,
        [TENANT_ID, EXEC_ENVELOPE_ID, EXEC_ENV_DOC_ID, SHA256, 'b'.repeat(64)],
      );
      await db.query(
        `INSERT INTO "sign"."ExecutionCertificate" (id, tenant_id, envelope_id, certificate_sha256, byte_size, certificate_bytes)
         VALUES (gen_random_uuid(),$1,$2,$3,4, decode('63657274','hex'))`,
        [TENANT_ID, EXEC_ENVELOPE_ID, 'c'.repeat(64)],
      );
    }

    // Addendum S6 / Documents Amendment A3-4 — the ATS as a client of the public Sign API.
    // Fixtures MUST match pact/consumers/ats-sign-public-api/src/ats-sign-public-api.consumer.test.ts.
    // Idempotent: every API-transport state calls it. The live grants are seeded
    // as digests exactly as the token endpoint stores them.
    const ATS_TENANT_ID = 'a7500000-0000-7000-8000-000000000001';
    const ATS_RECRUITER_ID = 'a7500000-0000-7000-8000-000000000002';
    const ATS_USER_GRANT = 'sgt_pact_ats_user_grant_0123456789abcdefghij';
    const ATS_EVENT_GRANT = 'sgt_pact_ats_event_grant_0123456789abcdefghi';
    const ATS_CLIENT_ID = 'sgc_pact_ats';
    const ATS_CLIENT_SECRET = 'sgs_pact_ats_secret_0123456789abcdefghijklmnop';
    const ATS_EVENT_ID = 'a7500000-0000-7000-8000-0000000000e1';
    const ATS_EXEC_ENVELOPE_ID = 'a7500000-0000-7000-8000-0000000000f1';
    const ATS_INSTALLATION_ID = 'a7500000-0000-7000-8000-000000000003';
    const ATS_CREDENTIAL_ID = 'a7500000-0000-7000-8000-000000000004';
    const ATS_SUBSCRIPTION_ID = 'a7500000-0000-7000-8000-000000000005';
    const ATS_RECRUITER_MEMBERSHIP_ID = 'a7500000-0000-7000-8000-000000000006';
    const ATS_DRAFT_ENVELOPE_ID = 'a7500000-0000-7000-8000-0000000000a1';
    const ATS_RECRUITER_SUBJECT_PLACEHOLDER = 'pact-ats-recruiter-access-token';
    const sha = (raw: string): string => createHash('sha256').update(raw, 'utf8').digest('base64url');
    async function seedAtsApi(): Promise<void> {
      orgTenant({ tenant_id: ATS_TENANT_ID, name: 'Pact ATS Co', slug: 'pact-ats', capabilities: ['core', 'ats', 'sign'] });
      for (const capability of ['core', 'ats', 'sign']) {
        await db.query(`INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source) VALUES ($1, $2::entitlement."Capability", 'PROVISIONING') ON CONFLICT (tenant_id, capability) DO NOTHING`, [ATS_TENANT_ID, capability]);
      }
      await db.query(
        `INSERT INTO subscription."TenantSubscription" (id, tenant_id, plan_id, plan_version_id, product_key, composition_role, period_anchor, source, created_by)
         SELECT gen_random_uuid(), $1::uuid, p.id,
                (SELECT v.id FROM subscription."PlanVersion" v WHERE v.plan_id = p.id AND v.status = 'PUBLISHED'),
                p.product_key, 'BASE', now(), 'DEVELOPMENT', 'pact-verify-sign'
           FROM subscription."Plan" p WHERE p.key = 'aramo-sign-included-v1' AND p.product_key = 'sign'
         ON CONFLICT (tenant_id, product_key) WHERE ended_at IS NULL AND composition_role = 'BASE' DO NOTHING`,
        [ATS_TENANT_ID],
      );
      await db.query(
        `INSERT INTO "sign"."SignInstallation" (id, tenant_id, application_id, granted_permissions, modes, first_party_auto)
         SELECT $1, $2, a.id, a.requested_permissions, ARRAY['USER'], true FROM "sign"."SignApplication" a WHERE a.key = 'aramo-ats'
         ON CONFLICT (tenant_id, application_id) DO NOTHING`,
        [ATS_INSTALLATION_ID, ATS_TENANT_ID],
      );
      await db.query(
        `INSERT INTO "sign"."SignCredential" (id, application_id, installation_id, client_id, secret_hash)
         SELECT $1, a.id, NULL, $2, $3 FROM "sign"."SignApplication" a WHERE a.key = 'aramo-ats' ON CONFLICT (client_id) DO NOTHING`,
        [ATS_CREDENTIAL_ID, ATS_CLIENT_ID, sha(ATS_CLIENT_SECRET)],
      );
    }
    async function seedAtsUserGrant(): Promise<void> {
      await seedAtsApi();
      await db.query(
        `INSERT INTO "sign"."SignAccessToken" (id, token_hash, credential_id, installation_id, tenant_id, mode, subject_id, scopes, audience, expires_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'USER', $5, ARRAY['sign:envelope:read','sign:envelope:read:all','sign:envelope:create','sign:envelope:send','sign:envelope:manage:all'], 'aramo-sign-api', now() + interval '1 day')
         ON CONFLICT (token_hash) DO NOTHING`,
        [sha(ATS_USER_GRANT), ATS_CREDENTIAL_ID, ATS_INSTALLATION_ID, ATS_TENANT_ID, ATS_RECRUITER_ID],
      );
    }
    // A3-4 — the ATS recruiter behind the token exchange, through the REAL authorization path
    // (org-service's, the fake): a member of the ATS tenant whose role grants `document:execute` (the
    // aramo-ats delegation_required_scope), authorization version 1 (the token's authz_version), and the
    // Sign Terms of Service in force accepted (a USER-mode API send runs under the person's own
    // sending conditions).
    async function seedAtsRecruiter(): Promise<void> {
      await seedAtsApi();
      orgMember({ tenant_id: ATS_TENANT_ID, user_id: ATS_RECRUITER_ID, membership_id: ATS_RECRUITER_MEMBERSHIP_ID, email: 'rita.recruiter@example.com', display_name: 'Rita Recruiter', role_key: 'pact_ats_recruiter' });
      const tos = effectiveLegalDocument('sign.terms_of_service');
      if (tos !== null) {
        await db.query(
          `INSERT INTO subscription."LegalAcceptance" (id, tenant_id, user_id, subject_email, document_key, version, sha256, context, context_ref)
           SELECT gen_random_uuid(), $1::uuid, $2, 'rita.recruiter@example.com', $3, $4, $5, 'IN_APP', $6
           WHERE NOT EXISTS (SELECT 1 FROM subscription."LegalAcceptance" WHERE tenant_id = $1::uuid AND user_id = $2 AND document_key = $3 AND version = $4)`,
          [ATS_TENANT_ID, ATS_RECRUITER_ID, tos.key, tos.version, tos.sha256, `in_app:${ATS_TENANT_ID}:${ATS_RECRUITER_ID}`],
        );
      }
    }
    // A3-4 — a DRAFT ATS envelope (aramo-ats, the ATS installation) whose file Sign OWNS: one
    // document, one signer, one signature field — ready to send under the recruiter's grant.
    async function seedAtsDraft(): Promise<void> {
      await seedAtsUserGrant();
      await seedAtsRecruiter();
      const docId = childId(ATS_DRAFT_ENVELOPE_ID, 2);
      const signerId = childId(ATS_DRAFT_ENVELOPE_ID, 3);
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by, source_application, installation_id, origin_actor_kind)
         VALUES ($1,$2,'Right to Represent','DRAFT','SINGLE_SIGNATURE',$3,'aramo-ats',$4,'USER') ON CONFLICT (id) DO NOTHING`,
        [ATS_DRAFT_ENVELOPE_ID, ATS_TENANT_ID, ATS_RECRUITER_ID, ATS_INSTALLATION_ID],
      );
      const key = `tenants/${ATS_TENANT_ID}/envelopes/${ATS_DRAFT_ENVELOPE_ID}/source/pact-seed`;
      ownedSources.set(key, letterPdf);
      await db.query(
        `INSERT INTO "sign"."EnvelopeDocument" (id, tenant_id, envelope_id, source_mode, source_object_key, content_type, byte_size, title, source_sha256, ordinal)
         VALUES ($1,$2,$3,'OWNED',$4,'application/pdf',$5,'Right to Represent',$6,1) ON CONFLICT (id) DO NOTHING`,
        [docId, ATS_TENANT_ID, ATS_DRAFT_ENVELOPE_ID, key, letterPdf.byteLength, createHash('sha256').update(letterPdf).digest('hex')],
      );
      await db.query(
        `INSERT INTO "sign"."Signer" (id, tenant_id, envelope_id, email, name, signing_order, status) VALUES ($1,$2,$3,'jane@example.com','Jane Doe',1,'PENDING') ON CONFLICT (id) DO NOTHING`,
        [signerId, ATS_TENANT_ID, ATS_DRAFT_ENVELOPE_ID],
      );
      await db.query(
        `INSERT INTO "sign"."SignatureField" (id, tenant_id, envelope_document_id, signer_id, field_type, page_number, x, y, width, height, required)
         VALUES ($1,$2,$3,$4,'SIGNATURE',0,72,100,180,40,true) ON CONFLICT (id) DO NOTHING`,
        [childId(ATS_DRAFT_ENVELOPE_ID, 4), ATS_TENANT_ID, docId, signerId],
      );
      await db.query(
        `INSERT INTO "sign"."SignatureEvent" (id, tenant_id, envelope_id, event_type, actor_type, actor_ref, previous_event_hash, event_hash)
         VALUES ($1,$2,$3,'ENVELOPE_CREATED','SERVICE',$4,NULL,$5) ON CONFLICT (id) DO NOTHING`,
        [childId(ATS_DRAFT_ENVELOPE_ID, 9), ATS_TENANT_ID, ATS_DRAFT_ENVELOPE_ID, ATS_RECRUITER_ID, `ats-seed-${ATS_DRAFT_ENVELOPE_ID}`],
      );
    }
    async function seedAtsCompletion(): Promise<void> {
      await seedAtsApi();
      const doc = 'a7500000-0000-7000-8000-0000000000f2';
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by, completed_at, source_application, installation_id)
         VALUES ($1,$2,'Right to Represent','COMPLETED','SINGLE_SIGNATURE',$3, now(),'aramo-ats',$4) ON CONFLICT (id) DO NOTHING`,
        [ATS_EXEC_ENVELOPE_ID, ATS_TENANT_ID, ATS_RECRUITER_ID, ATS_INSTALLATION_ID],
      );
      await db.query(
        `INSERT INTO "sign"."EnvelopeDocument" (id, tenant_id, envelope_id, document_ref, document_revision_ref, source_object_key, title, source_sha256, ordinal)
         VALUES ($1,$2,$3,'a7500000-0000-7000-8000-0000000000d1','a7500000-0000-7000-8000-0000000000d2','a3-owned-seed','RTR',$4,1) ON CONFLICT (id) DO NOTHING`,
        [doc, ATS_TENANT_ID, ATS_EXEC_ENVELOPE_ID, SHA256],
      );
      await db.query(
        `INSERT INTO "sign"."ExecutedDocument" (id, tenant_id, envelope_id, envelope_document_id, source_sha256, executed_sha256, byte_size, executed_bytes)
         SELECT gen_random_uuid(),$1,$2,$3,$4,$5,8, decode('255044462d312e34','hex') WHERE NOT EXISTS (SELECT 1 FROM "sign"."ExecutedDocument" WHERE envelope_id = $2)`,
        [ATS_TENANT_ID, ATS_EXEC_ENVELOPE_ID, doc, SHA256, 'b'.repeat(64)],
      );
      await db.query(
        `INSERT INTO "sign"."ExecutionCertificate" (id, tenant_id, envelope_id, certificate_sha256, byte_size, certificate_bytes)
         SELECT gen_random_uuid(),$1,$2,$3,4, decode('63657274','hex') WHERE NOT EXISTS (SELECT 1 FROM "sign"."ExecutionCertificate" WHERE envelope_id = $2)`,
        [ATS_TENANT_ID, ATS_EXEC_ENVELOPE_ID, 'c'.repeat(64)],
      );
      await db.query(
        `INSERT INTO "sign"."SignWebhookSubscription" (id, application_id, installation_id, tenant_id, target_url, secret_ciphertext, internal)
         SELECT $1, a.id, NULL, NULL, 'http://ats-service:3000/v1/integrations/sign/webhooks', 'v1.pact.pact.pact', true FROM "sign"."SignApplication" a WHERE a.key = 'aramo-ats'
         ON CONFLICT (id) DO NOTHING`,
        [ATS_SUBSCRIPTION_ID],
      );
      await db.query(
        `INSERT INTO "sign"."SignWebhookDelivery" (id, subscription_id, event_id, tenant_id, envelope_id, event_type, payload, status)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'sign.envelope.executed.v1', '{}'::jsonb, 'DELIVERED') ON CONFLICT (subscription_id, event_id) DO NOTHING`,
        [ATS_SUBSCRIPTION_ID, ATS_EVENT_ID, ATS_TENANT_ID, ATS_EXEC_ENVELOPE_ID],
      );
    }

    // Retention and Purge directive (ebd41d99) W3/W11 — an ATS envelope whose purge EXECUTED:
    // the rows keep their hashes but no bytes (purged_at set). Inserted directly in the final
    // state (the purge guards act on UPDATE only). MUST match the sign-consumer 410 interaction.
    const ATS_PURGED_EVENT_GRANT = 'sgt_pact_ats_purged_grant_0123456789abcdefgh';
    const ATS_PURGED_ENVELOPE_ID = 'a7500000-0000-7000-8000-0000000000f3';
    const ATS_PURGED_EVENT_ID = 'a7500000-0000-7000-8000-0000000000e2';
    async function seedAtsPurged(): Promise<void> {
      await seedAtsApi();
      const doc = 'a7500000-0000-7000-8000-0000000000f4';
      await db.query(
        `INSERT INTO "sign"."SignatureEnvelope" (id, tenant_id, subject, status, execution_mode, created_by, completed_at, source_application, installation_id,
                                                 purge_level, purge_state, purge_reason, purge_queued_at, purge_due_at, purge_executed_at)
         VALUES ($1,$2,'[purged]','COMPLETED','SINGLE_SIGNATURE',$3, now() - interval '30 days','aramo-ats',$4,
                 'DOCUMENTS','EXECUTED','retention', now() - interval '15 days', now() - interval '1 day', now() - interval '1 day') ON CONFLICT (id) DO NOTHING`,
        [ATS_PURGED_ENVELOPE_ID, ATS_TENANT_ID, ATS_RECRUITER_ID, ATS_INSTALLATION_ID],
      );
      await db.query(
        `INSERT INTO "sign"."EnvelopeDocument" (id, tenant_id, envelope_id, document_ref, document_revision_ref, source_object_key, title, source_sha256, ordinal)
         VALUES ($1,$2,$3,'a7500000-0000-7000-8000-0000000000d3','a7500000-0000-7000-8000-0000000000d4','a3-owned-seed','RTR',$4,1) ON CONFLICT (id) DO NOTHING`,
        [doc, ATS_TENANT_ID, ATS_PURGED_ENVELOPE_ID, SHA256],
      );
      await db.query(
        `INSERT INTO "sign"."ExecutedDocument" (id, tenant_id, envelope_id, envelope_document_id, source_sha256, executed_sha256, byte_size, executed_bytes, purged_at)
         SELECT gen_random_uuid(),$1,$2,$3,$4,$5,8, NULL, now() - interval '1 day' WHERE NOT EXISTS (SELECT 1 FROM "sign"."ExecutedDocument" WHERE envelope_id = $2)`,
        [ATS_TENANT_ID, ATS_PURGED_ENVELOPE_ID, doc, SHA256, 'b'.repeat(64)],
      );
      await db.query(
        `INSERT INTO "sign"."ExecutionCertificate" (id, tenant_id, envelope_id, certificate_sha256, byte_size, certificate_bytes, purged_at)
         SELECT gen_random_uuid(),$1,$2,$3,4, NULL, now() - interval '1 day' WHERE NOT EXISTS (SELECT 1 FROM "sign"."ExecutionCertificate" WHERE envelope_id = $2)`,
        [ATS_TENANT_ID, ATS_PURGED_ENVELOPE_ID, 'c'.repeat(64)],
      );
      await db.query(
        `INSERT INTO "sign"."SignAccessToken" (id, token_hash, credential_id, installation_id, tenant_id, mode, subject_id, scopes, audience, expires_at, grant_kind, envelope_id, event_id)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, 'APPLICATION', $3, ARRAY['sign:envelope:read'], 'aramo-sign-api', now() + interval '1 day', 'EVENT_ARTIFACT', $5, $6)
         ON CONFLICT (token_hash) DO NOTHING`,
        [sha(ATS_PURGED_EVENT_GRANT), ATS_CREDENTIAL_ID, ATS_INSTALLATION_ID, ATS_TENANT_ID, ATS_PURGED_ENVELOPE_ID, ATS_PURGED_EVENT_ID],
      );
    }

    beforeAll(async () => {
      container = await new PostgreSqlContainer('postgres:17').start();
      const url = container.getConnectionUri();
      db = new Client({ connectionString: url });
      await db.connect();
      // Whole-file apply — the SignatureEvent append-only trigger is $$-quoted.
      for (const m of esignMigrations()) await db.query(readFileSync(m, 'utf8'));
      // PX-1 — entitlement for the authenticated sender surface (D-7(b) S7: the organization facts are the
      // org contract fake's; no identity migration).
      for (const m of migrationsOf('entitlement')) {
        await db.query(readFileSync(m, 'utf8'));
      }
      // D-7(b) R-2 / R-5 (S4b part 2) — the sign-in link tables are auth-service's (auth_storage); the W2
      // recipient's federated link is seeded there. ONLY the link tables (the move migration on an empty
      // schema): the rest of auth_storage stays absent, so the device-session read below still answers 'unknown'.
      await db.query('CREATE SCHEMA IF NOT EXISTS auth_storage');
      await db.query(readFileSync(resolve(ROOT, 'libs/auth-storage/prisma/migrations/20261215140000_d7b_sign_in_links_to_auth_storage/migration.sql'), 'utf8'));
      // Multi-Provider E-Sign §B — every Aramo Sign send is charged against the plan
      // allowance (AramoSignAllowanceGate), so the verifier carries the usage stream +
      // subscription schema; the sender tenant gets a DEVELOPMENT subscription below.
      for (const m of [...migrationsOf('metering'), ...migrationsOf('subscription')]) {
        await db.query(readFileSync(m, 'utf8'));
      }
      // Sign Business per-seat pricing (Amendment A1-5) — the migration-published per-seat Standard
      // Business version carries no Stripe pin and never sells on the env (per-account) price map, so
      // checkout would refuse BILLING_UNAVAILABLE before the governed-subscription decision. Pin the
      // pact test price to it, as the governed console path does before any per-seat sale.
      await db.query(
        `INSERT INTO subscription."PlanVersionPrice" (id, plan_version_id, provider, provider_price_ref, created_by, created_at)
         SELECT gen_random_uuid(), v.id, 'STRIPE', 'price_pact_business', 'pact:per-seat-pin', now()
           FROM subscription."PlanVersion" v JOIN subscription."Plan" p ON p.id = v.plan_id
          WHERE p.key = 'aramo-sign-standard-business-v1' AND v.status = 'PUBLISHED' AND v.content->>'price_unit' = 'SEAT'`,
      );

      // PX-1 — a deterministic one-page US-Letter source PDF for the OWNED fixtures.
      const pdf = await PDFDocument.create({ updateMetadata: false });
      pdf.addPage([612, 792]);
      letterPdf = await pdf.save({ useObjectStreams: false });

      // PX-1 — a per-run RS256 keypair; JwtAuthGuard verifies against AUTH_PUBLIC_KEY.
      const kp = await generateKeyPair('RS256');
      const publicPem = await exportSPKI(kp.publicKey);

      savedEnv = {
        DATABASE_URL: process.env['DATABASE_URL'],
        MAILER_PROVIDER: process.env['MAILER_PROVIDER'],
        AUTH_AUDIENCE: process.env['AUTH_AUDIENCE'],
        AUTH_PUBLIC_KEY: process.env['AUTH_PUBLIC_KEY'],
        REDIS_URL: process.env['REDIS_URL'],
        SIGN_PUSH_TOKEN_KEY: process.env['SIGN_PUSH_TOKEN_KEY'],
        [INBOX_HANDLE_KEY_ENV]: process.env[INBOX_HANDLE_KEY_ENV],
        ARAMO_SIGN_BASE_URL: process.env['ARAMO_SIGN_BASE_URL'],
        SIGN_ARTIFACT_BUCKET: process.env['SIGN_ARTIFACT_BUCKET'],
        [SIGN_S2S_KEY_ENV.org]: process.env[SIGN_S2S_KEY_ENV.org],
        [SIGN_S2S_KEY_ENV.platform]: process.env[SIGN_S2S_KEY_ENV.platform],
      };
      // D-7(b) R-5 (S4b) — sign-service verifies each personal-risk caller with that caller's key.
      process.env[SIGN_S2S_KEY_ENV.org] = PACT_SIGN_S2S_KEYS.org;
      process.env[SIGN_S2S_KEY_ENV.platform] = PACT_SIGN_S2S_KEYS.platform;
      // Amendment A3-3 — the Sign bucket is required at boot (Sign owns every envelope
      // file). The harness overrides DOCUMENT_STORAGE_PORT with in-memory storage, so
      // the name only satisfies the boot check; no S3 is touched.
      process.env['SIGN_ARTIFACT_BUCKET'] = 'aramo-pact-sign-artifacts';
      // Aramo Sign W2 — inbox discovery is on (a fixed test key).
      process.env[INBOX_HANDLE_KEY_ENV] = W2_HANDLE_KEY.toString('base64');
      // Inbox signing mints a signing link (POST /v1/sign/inbox/{id}/sign); the W2 interactions are the
      // first to exercise it, so the harness sets the Sign base URL the route requires.
      process.env['ARAMO_SIGN_BASE_URL'] = 'https://sign.aramo.ai';
      // Aramo Sign Mobile — push tokens are stored encrypted (a fixed test key).
      process.env['SIGN_PUSH_TOKEN_KEY'] = Buffer.alloc(32, 7).toString('base64');
      process.env['DATABASE_URL'] = url;
      process.env['MAILER_PROVIDER'] = 'stub';
      process.env['AUTH_AUDIENCE'] = AUTH_AUDIENCE;
      process.env['AUTH_PUBLIC_KEY'] = publicPem;
      // In-memory authorization scope cache (no Redis in the harness).
      delete process.env['REDIS_URL'];

      // The compact `sign` access token auth-service would mint for the sender:
      // NO scopes claim — effective scopes resolve server-side from the seeded RBAC.
      const now = Math.floor(Date.now() / 1000);
      senderJwt = await new SignJWT({
        sub: SENDER_USER_ID,
        actor_kind: 'user',
        consumer_type: 'sign',
        tenant_id: SENDER_TENANT_ID,
        authz_version: 1,
      })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
        .setIssuer(AUTH_ISSUER)
        .setAudience(AUTH_AUDIENCE)
        .setSubject(SENDER_USER_ID)
        .setIssuedAt(now)
        .setExpirationTime(now + 15 * 60)
        .sign(kp.privateKey);
      billingOwnerJwt = await new SignJWT({ sub: GOV_USER_ID, actor_kind: 'user', consumer_type: 'sign', tenant_id: GOV_TENANT_ID, authz_version: 1 })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
        .setIssuer(AUTH_ISSUER)
        .setAudience(AUTH_AUDIENCE)
        .setSubject(GOV_USER_ID)
        .setIssuedAt(now)
        .setExpirationTime(now + 15 * 60)
        .sign(kp.privateKey);
      // Documents Amendment A3-4 — the ATS recruiter's access token (the token-exchange subject).
      atsRecruiterJwt = await new SignJWT({ sub: ATS_RECRUITER_ID, actor_kind: 'user', consumer_type: 'recruiter', tenant_id: ATS_TENANT_ID, authz_version: 1 })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
        .setIssuer(AUTH_ISSUER)
        .setAudience(AUTH_AUDIENCE)
        .setSubject(ATS_RECRUITER_ID)
        .setIssuedAt(now)
        .setExpirationTime(now + 15 * 60)
        .sign(kp.privateKey);
      // Aramo Sign Mobile — the native access token (M-A1 §3.6 claims).
      nativeJwt = await new SignJWT({
        sub: SENDER_USER_ID,
        actor_kind: 'user',
        consumer_type: 'sign',
        tenant_id: SENDER_TENANT_ID,
        authz_version: 1,
        client: 'native',
        dsid: SIGN_MOBILE_DSID,
      })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
        .setIssuer(AUTH_ISSUER)
        .setAudience(AUTH_AUDIENCE)
        .setSubject(SENDER_USER_ID)
        .setIssuedAt(now)
        .setExpirationTime(now + 15 * 60)
        .sign(kp.privateKey);
      // CCP-PERSONAL-ARRANGED-1 — the governed tenant's billing owner on the native app.
      billingOwnerNativeJwt = await new SignJWT({ sub: GOV_USER_ID, actor_kind: 'user', consumer_type: 'sign', tenant_id: GOV_TENANT_ID, authz_version: 1, client: 'native', dsid: SIGN_MOBILE_DSID })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
        .setIssuer(AUTH_ISSUER)
        .setAudience(AUTH_AUDIENCE)
        .setSubject(GOV_USER_ID)
        .setIssuedAt(now)
        .setExpirationTime(now + 15 * 60)
        .sign(kp.privateKey);

      // Aramo Sign W2 — the recipient users' native and browser tokens.
      for (const u of [W2_DISCOVERED, W2_UPCOMING, W2_AWAITING_SENDER]) {
        const claims = { sub: u.user, actor_kind: 'user', consumer_type: 'sign', tenant_id: u.tenant, authz_version: 1 };
        const sign = (c: Record<string, unknown>) =>
          new SignJWT(c).setProtectedHeader({ alg: 'RS256', typ: 'JWT' }).setIssuer(AUTH_ISSUER).setAudience(AUTH_AUDIENCE).setSubject(u.user).setIssuedAt(now).setExpirationTime(now + 15 * 60).sign(kp.privateKey);
        w2Tokens.set(u.bearer, await sign({ ...claims, client: 'native', dsid: SIGN_MOBILE_DSID }));
        w2Tokens.set(u.cookie, await sign(claims));
      }

      // Aramo Sign Mobile M-A12 W1-F — the template port (in production the documents-service template
      // list + Sign's own fill-in, Documents Amendment A2) answers with one tenant template, for the
      // favorite interactions.
      // FORMS-1 R-10 — the second item is the form template (one signing role with one signature field);
      // `render` answers only what the forms rules read (the version and the fields per role).
      const pactTemplates = {
        list: async () => ({
          items: [
            { template_id: SIGN_MOBILE_TEMPLATE_ID, owner_scope: 'TENANT', name: 'NDA', signing: null },
            {
              template_id: FORM_TEMPLATE_ID,
              owner_scope: 'TENANT',
              name: 'Volunteer waiver',
              version_id: FORM_TEMPLATE_VERSION_ID,
              variables: [],
              signing: { roles: [{ role_key: 'participant', label: 'Participant', kind: 'SIGNER', order: 1 }] },
            },
          ],
          unavailable: [],
        }),
        render: async (input: { template_id: string }) => {
          if (input.template_id !== FORM_TEMPLATE_ID) throw new Error(`pact Documents fake: no render for ${input.template_id}`);
          return {
            template_id: FORM_TEMPLATE_ID,
            template_version_id: FORM_TEMPLATE_VERSION_ID,
            version_number: 1,
            title: 'Volunteer waiver',
            signing: { roles: [{ role_key: 'participant', label: 'Participant', kind: 'SIGNER', order: 1 }] },
            signature_fields: [{ role_key: 'participant', field_type: 'SIGNATURE', page_number: 1, x: 72, y: 600, width: 200, height: 40 }],
            field_definitions: [],
          };
        },
      };
      // D-7(b) S7 — org-service's user display-name operation over the fake's users read (the template-fill
      // reader answers the display name alone).
      const displayNames: OrgUserDisplayNameReader = { displayName: async (user_id) => (await org.displayName.read(user_id))?.display_name ?? null };
      module = await Test.createTestingModule({ imports: [AppModule] })
        // D-7(b) S7 (R-1 / R-3 / R-4 / R-6) — every org-service contract sign-service consumes, answered by the
        // org contract fake as caller `sign` (the compact-token resolver and the delegated-grant refresh share
        // the one authorization facade).
        .overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER)
        .useValue(org.authorization)
        .overrideProvider(SIGN_CURRENT_AUTHORIZATION)
        .useValue(org.authorization)
        .overrideProvider(ORG_IDENTITY_DIRECTORY)
        .useValue(org.directory)
        .overrideProvider(ORG_IDENTITY_COMMANDS)
        .useValue(org.commands('sign'))
        .overrideProvider(ORG_PRIVACY_REQUESTS)
        .useValue(fakeOrgPrivacyRequests(org, 'sign', new FakePrivacyStore()))
        .overrideProvider(ORG_VERIFIED_EMAIL_DIRECTORY)
        .useValue(org.verifiedEmail)
        .overrideProvider(ORG_SIGN_RETENTION_DIRECTORY)
        .useValue(org.signRetention)
        // D-7(b) (PO ruling 2026-12-15) — the Sign API-token plan check reads org-service's tenants/capabilities
        // (the capabilities each provider state seeds on the fake through orgTenant).
        .overrideProvider(ORG_TENANT_CAPABILITIES)
        .useValue(org.tenantCapabilities)
        .overrideProvider(ORG_BRANDING_READER)
        .useValue(org.branding)
        .overrideProvider(ORG_USER_DISPLAY_NAME_READER)
        .useValue(displayNames)
        // D-7(b) R-5 (S4b) — the Personal risk events go to org-service's audit-events command (the
        // ORG_AUDIT_WRITER_FOR_SIGN string token of apps/sign-service personal-risk-internal.controller.ts):
        // the fake's writer as caller `sign`, which runs the same allowlist check org-service runs.
        .overrideProvider('ORG_AUDIT_WRITER_FOR_SIGN')
        .useValue(org.audit('sign'))
        .overrideProvider(DOCUMENT_STORAGE_PORT)
        .useValue(inMemoryStorage)
        // The DOCUMENT_TEMPLATES_PORT token (apps/sign-service/src/app/document-templates-http.adapter.ts).
        .overrideProvider('DOCUMENT_TEMPLATES_PORT')
        .useValue(pactTemplates)
        // D-7(b) S4b part 2 — in production the verified-email facts come from org-service (users/{id},
        // users/verified-by-email) and auth-service (email-proof). No auth-service in this harness: the port
        // answers from the org contract fake's users and the seeded link rows (the W2 inbox states).
        .overrideProvider(SIGN_VERIFIED_EMAIL_PORT)
        .useValue(pactVerifiedEmail(db, org))
        // FORMS-1 F-D4 — the robot check on a form's start passes (no Cloudflare from the harness).
        .overrideProvider(ROBOT_CHECK_PORT)
        .useValue({ verify: async () => ({ verdict: 'pass' as const }) })
        .compile();
      app = module.createNestApplication<NestExpressApplication>();
      // Mirror apps/sign-service/src/main.ts: JSON body ceiling for base64 PDF
      // uploads, cookieParser (the sender console's session cookie), ValidationPipe.
      app.useBodyParser('json', { limit: '36mb' });
      app.use(cookieParser());
      app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
      await app.init();
      const server = await app.listen(0);
      const address = server.address() as AddressInfo;
      port = address.port;
    }, 180_000);

    afterAll(async () => {
      await app?.close();
      await db?.end();
      await container?.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }, 60_000);

    it('verifies the aramo-core, sign-web, esign-web, sign-mobile, sign-public-api, ats-service, org-service and platform-admin → sign-service pacts', async () => {
      const verifier = new Verifier({
        provider: 'sign-service',
        providerBaseUrl: `http://127.0.0.1:${port}`,
        pactUrls: [
          PACT_FILE,
          SIGN_WEB_PACT_FILE,
          ESIGN_WEB_PACT_FILE,
          SIGN_MOBILE_PACT_FILE,
          SIGN_PUBLIC_API_PACT_FILE,
          ATS_SIGN_PUBLIC_API_PACT_FILE,
          ORG_SIGN_PERSONAL_RISK_PACT_FILE,
          PLATFORM_SIGN_PERSONAL_RISK_PACT_FILE,
        ],
        // PX-1 — the esign-web consumer sends a PLACEHOLDER consumer-isolated
        // session cookie (`aramo_access_token_sign`); swap in the real RS256 token.
        // A request without that cookie (the 401 interaction, and every other
        // consumer's request) is forwarded untouched.
        requestFilter: (req, _res, next) => {
          // D-7(b) R-5 (S4b) — the recorded aramo-sign-s2s-v1 signature is dynamic: re-sign method + path +
          // query (caller and body_sha256 stay as recorded) with the TEST-ONLY key of the declared caller.
          if (req.headers[SIGN_S2S_SIGNATURE_HEADER] !== undefined) {
            const declared = new URL(`http://pact-provider${req.url}`).searchParams.get(SIGN_S2S_CALLER_PARAM);
            if (isSignS2sCaller(declared)) {
              const resigned = signSignServiceRequest({ method: req.method, url: `http://pact-provider${req.url}`, secret: PACT_SIGN_S2S_KEYS[declared], nowSec: Math.floor(Date.now() / 1000) });
              req.headers[SIGN_S2S_TIMESTAMP_HEADER] = resigned[SIGN_S2S_TIMESTAMP_HEADER];
              req.headers[SIGN_S2S_SIGNATURE_HEADER] = resigned[SIGN_S2S_SIGNATURE_HEADER];
            }
          }
          const cookie = req.headers['cookie'];
          // Aramo Sign W2 — the recipient users' placeholders (checked first).
          const w2Cookie = [W2_DISCOVERED.cookie, W2_UPCOMING.cookie, W2_AWAITING_SENDER.cookie].find((c) => typeof cookie === 'string' && cookie.includes(`${SENDER_COOKIE_NAME}=${c}`));
          const w2Bearer = typeof req.headers['authorization'] === 'string' ? w2Tokens.get(req.headers['authorization']) : undefined;
          if (w2Cookie !== undefined) {
            req.headers['cookie'] = `${SENDER_COOKIE_NAME}=${w2Tokens.get(w2Cookie) ?? ''}`;
          } else if (w2Bearer !== undefined) {
            req.headers['authorization'] = `Bearer ${w2Bearer}`;
          } else if (typeof cookie === 'string' && cookie.includes(`${SENDER_COOKIE_NAME}=${BILLING_OWNER_PLACEHOLDER}`)) {
            req.headers['cookie'] = `${SENDER_COOKIE_NAME}=${billingOwnerJwt}`;
          } else if (typeof cookie === 'string' && cookie.includes(`${SENDER_COOKIE_NAME}=`)) {
            req.headers['cookie'] = `${SENDER_COOKIE_NAME}=${senderJwt}`;
          }
          // CCP-PERSONAL-ARRANGED-1 — the billing owner's native placeholder bearer → a native token.
          if (req.headers['authorization'] === GOV_NATIVE_BEARER) {
            req.headers['authorization'] = `Bearer ${billingOwnerNativeJwt}`;
          }
          // Aramo Sign Mobile — the sign-mobile placeholder bearer → a native token.
          if (req.headers['authorization'] === SIGN_MOBILE_BEARER) {
            req.headers['authorization'] = `Bearer ${nativeJwt}`;
          }
          // Documents Amendment A3-4 — the ats-service token exchange: the placeholder subject_token
          // → the recruiter's real RS256 access token (the proxy re-serializes the parsed body).
          const tokenBody = req.body as { subject_token?: unknown } | undefined;
          if (tokenBody !== undefined && tokenBody !== null && typeof tokenBody === 'object' && tokenBody.subject_token === ATS_RECRUITER_SUBJECT_PLACEHOLDER) {
            tokenBody.subject_token = atsRecruiterJwt;
            req.headers['content-length'] = String(Buffer.byteLength(JSON.stringify(tokenBody)));
          }
          next();
        },
        stateHandlers: {
          // D-7(b) R-5 (S4b) — one account held for review, one closed holding the phone; the seed tenant
          // has no state yet. Reset on every interaction (clear-review changes the review account).
          'Personal accounts with risk states exist': async () => {
            await db.query(`DELETE FROM sign."TenantRiskState" WHERE tenant_id = ANY($1::uuid[])`, [[RISK_REVIEW_TENANT, RISK_CLOSED_TENANT, RISK_SEED_TENANT]]);
            await db.query(
              `INSERT INTO sign."TenantRiskState" (tenant_id, state, review_pending, reason, created_at, updated_at)
               VALUES ($1, 'review', true, 'pact review', '2026-12-15T12:00:00Z', '2026-12-15T12:00:00Z')`,
              [RISK_REVIEW_TENANT],
            );
            await db.query(
              `INSERT INTO sign."TenantRiskState" (tenant_id, state, phone_e164, reason, created_at, updated_at)
               VALUES ($1, 'closed', $2, 'pact closed', '2026-12-15T12:00:00Z', '2026-12-15T12:00:00Z')`,
              [RISK_CLOSED_TENANT, RISK_PHONE],
            );
            return undefined;
          },
          // Addendum S6 — the ATS over the authenticated Sign API.
          'an ATS user grant is live': async () => {
            await seedAtsUserGrant();
          },
          // Documents Amendment A3-4 — the ats-service → public Sign API consumer.
          'an ATS recruiter may delegate to Aramo Sign': async () => {
            await seedAtsRecruiter();
          },
          'an ATS draft envelope is ready to send': async () => {
            await seedAtsDraft();
          },
          // Aramo-Sign-Domain-Isolation-Reconciliation-V1 — the Sign-owned talent-erasure contract
          // authenticates the first-party aramo-ats client credential (no grant is minted).
          'the ATS Sign client is registered': async () => {
            await seedAtsApi();
          },
          'a completion event was delivered to the ATS': async () => {
            await seedAtsCompletion();
          },
          'an ATS event grant is live': async () => {
            await seedAtsCompletion();
            await db.query(
              `INSERT INTO "sign"."SignAccessToken" (id, token_hash, credential_id, installation_id, tenant_id, mode, subject_id, scopes, audience, expires_at, grant_kind, envelope_id, event_id)
               VALUES (gen_random_uuid(), $1, $2, $3, $4, 'APPLICATION', $3, ARRAY['sign:envelope:read'], 'aramo-sign-api', now() + interval '1 day', 'EVENT_ARTIFACT', $5, $6)
               ON CONFLICT (token_hash) DO NOTHING`,
              [sha(ATS_EVENT_GRANT), ATS_CREDENTIAL_ID, ATS_INSTALLATION_ID, ATS_TENANT_ID, ATS_EXEC_ENVELOPE_ID, ATS_EVENT_ID],
            );
          },
          'an ATS event grant is live for a purged envelope': async () => {
            await seedAtsPurged();
          },
          'no prior envelope for the request': async () => undefined,
          'a signature envelope exists': async () => {
            await seedEnvelope();
          },
          // DOC-4C seam B — the executed-artifact pull (aramo-core → sign-service).
          'an executed envelope exists': async () => {
            await seedExecutedEnvelope();
          },
          // DOC-4C seam A — the public signer-session ops (sign-web → sign-service).
          'a signer session is issued for the envelope': async () => {
            await seedSignerFixture({ envelopeId: EX_ENVELOPE_ID, envDocId: EX_ENV_DOC_ID, signerId: EX_SIGNER_ID, sessionId: EX_SESSION_ID, token: TOKEN_EXCHANGE });
          },
          'a signer session is open on a signable envelope': async () => {
            await seedSignerFixture({ envelopeId: T_ENVELOPE_ID, envDocId: T_ENV_DOC_ID, signerId: T_SIGNER_ID, sessionId: T_SESSION_ID, token: TOKEN_DISCLOSURE_TEXT });
          },
          'a signer has a signed-copy access link for a completed envelope': async () => {
            await seedSignedCopyGrant();
          },
          // M-A5 §2.2 — the ON_SEND copy link.
          'a copy recipient has a copy link for a sent envelope': async () => {
            await seedCopyGrant();
          },
          // M-A5 §3.4 — a HOSTED session (in-person signer) awaiting the disclosure.
          'a hosted signer session is ready to accept disclosure': async () => {
            await seedSignerFixture({ envelopeId: H_ENVELOPE_ID, envDocId: H_ENV_DOC_ID, signerId: H_SIGNER_ID, sessionId: H_SESSION_ID, token: TOKEN_HOSTED_DISCLOSURE });
            await db.query(`UPDATE "sign"."Signer" SET recipient_kind='IN_PERSON_SIGNER' WHERE id=$1`, [H_SIGNER_ID]);
            await db.query(`UPDATE "sign"."SigningSession" SET origin='HOSTED', host_user_id=$2, expires_at = now() + interval '30 minutes' WHERE id=$1`, [H_SESSION_ID, CREATED_BY]);
          },
          'a signer session is ready to accept disclosure': async () => {
            await seedSignerFixture({ envelopeId: D_ENVELOPE_ID, envDocId: D_ENV_DOC_ID, signerId: D_SIGNER_ID, sessionId: D_SESSION_ID, token: TOKEN_DISCLOSURE });
          },
          'a signer session has accepted disclosure with a fillable field': async () => {
            await seedSignerFixture({ envelopeId: F_ENVELOPE_ID, envDocId: F_ENV_DOC_ID, signerId: F_SIGNER_ID, sessionId: F_SESSION_ID, token: TOKEN_FILL, disclosure: true, field: true, fieldId: FILL_FIELD_ID });
          },
          // M-A6 §2 — Name and Checkbox fields on the signer transport.
          'a signer session has accepted disclosure with a check box': async () => {
            await seedSignerFixture({
              envelopeId: U_ENVELOPE_ID, envDocId: U_ENV_DOC_ID, signerId: U_SIGNER_ID, sessionId: U_SESSION_ID, token: TOKEN_UNCHECK, disclosure: true,
              configured: [{ id: U_FIELD_ID, field_type: 'CHECKBOX', y: 40, label: 'Send me updates' }],
            });
          },
          'a signer session has accepted disclosure with a profile name and a check box': async () => {
            await seedSignerFixture({
              envelopeId: V_ENVELOPE_ID, envDocId: V_ENV_DOC_ID, signerId: V_SIGNER_ID, sessionId: V_SESSION_ID, token: TOKEN_VIEW, disclosure: true,
              configured: [
                { id: V_NAME_FIELD_ID, field_type: 'SIGNER_NAME', y: 10, name_mode: 'SIGNER_PROFILE' },
                { id: V_BOX_FIELD_ID, field_type: 'CHECKBOX', y: 40, label: 'I agree to the terms' },
              ],
            });
          },
          // FIELD-PARITY-2 B-6 — the signer view carries each field's key and condition: an
          // optional check box (key co) and a text field shown only when it is checked. Ids
          // derive from the envelope_id param and the session token is the token param, so the
          // sign-web and sign-mobile interactions each seed their own fixture.
          // SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — no provider state change: every signer-document
          // state here is a non-template envelope, so the view returns reuse_offer: null; and this
          // state (an emailed-link session, origin NULL) also serves POST /v1/sign/signing/reuse-values,
          // refused 404 reuse_offer_unavailable (never an offer without a signed-in session).
          'a signer session has accepted disclosure with a conditional field': async (params?: unknown) => {
            const envelopeId = envelopeParam(params);
            const token = (params as { token?: unknown } | undefined)?.token;
            if (typeof token !== 'string') throw new Error('provider state requires a token param');
            await seedSignerFixture({
              envelopeId,
              envDocId: childId(envelopeId, 2),
              signerId: childId(envelopeId, 3),
              sessionId: childId(envelopeId, 6),
              token,
              disclosure: true,
              configured: [
                { id: childId(envelopeId, 4), field_type: 'CHECKBOX', y: 10, label: 'Add a co-applicant', required: false, field_key: 'co' },
                { id: childId(envelopeId, 5), field_type: 'TEXT', y: 40, label: 'Co-applicant name', field_key: 'co_name', condition: { trigger_key: 'co', when: 'checked' } },
              ],
            });
            return undefined;
          },
          // FIELD-PARITY-2 B-6 follow-up — an optional text answer the server already holds, for a
          // clear (value null). Ids derive from the envelope_id param (4 = the text field) and the
          // session token is the token param (sign-web and sign-mobile each seed their own).
          'a signer session has accepted disclosure with a stored text answer': async (params?: unknown) => {
            const envelopeId = envelopeParam(params);
            const token = (params as { token?: unknown } | undefined)?.token;
            if (typeof token !== 'string') throw new Error('provider state requires a token param');
            await seedSignerFixture({
              envelopeId,
              envDocId: childId(envelopeId, 2),
              signerId: childId(envelopeId, 3),
              sessionId: childId(envelopeId, 6),
              token,
              disclosure: true,
              configured: [{ id: childId(envelopeId, 4), field_type: 'TEXT', y: 10, label: 'Notes', required: false, field_key: 'notes', value: 'Call after 5' }],
            });
            return undefined;
          },
          'a signer session is ready to complete with another pending signer': async () => {
            await seedSignerFixture({ envelopeId: C_ENVELOPE_ID, envDocId: C_ENV_DOC_ID, signerId: C_SIGNER_ID, sessionId: C_SESSION_ID, token: TOKEN_COMPLETE, disclosure: true, secondSignerId: C_SIGNER2_ID });
          },
          // COMM-RECRUITER-W1 (W1-C) — reverse lookup + same-envelope reminder.
          'a non-terminal signature envelope exists for the document revision': async () => {
            await seedRtrEnvelope();
          },
          'a sent signature envelope with an incomplete signer exists': async () => {
            await seedRtrEnvelope();
          },
          // PX-1 — the authenticated sender console (esign-web → sign-service).
          'an esign sender session exists': async () => {
            await seedSender();
            return undefined;
          },
          'a sender-authored envelope exists': async (params?: unknown) => {
            await seedSenderEnvelope({ envelopeId: envelopeParam(params), status: 'DRAFT', document: true, recipient: true, signatureField: true });
            return undefined;
          },
          'a sender draft envelope exists': async (params?: unknown) => {
            await seedSenderEnvelope({ envelopeId: envelopeParam(params), status: 'DRAFT' });
            return undefined;
          },
          'a sender draft envelope with a document and a recipient exists': async (params?: unknown) => {
            await seedSenderEnvelope({ envelopeId: envelopeParam(params), status: 'DRAFT', document: true, recipient: true });
            return undefined;
          },
          'a sender draft envelope is ready to send': async (params?: unknown) => {
            await seedSenderEnvelope({ envelopeId: envelopeParam(params), status: 'DRAFT', document: true, recipient: true, signatureField: true });
            return undefined;
          },
          // CCP-A6 — Conversion Rule C-1 / C-4: checkout refused while a governed subscription is open.
          'a business tenant holds a governed Aramo-managed Sign subscription': {
            setup: async () => {
              await seedGovernedBillingOwner();
              for (const [k, v] of Object.entries(BILLING_ENV)) {
                billingEnvSaved[k] = process.env[k];
                process.env[k] = v;
              }
              return undefined;
            },
            teardown: async () => {
              for (const k of Object.keys(BILLING_ENV)) {
                const v = billingEnvSaved[k];
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
              }
              return undefined;
            },
          // TD-MERGE-11: a { setup, teardown } handler is valid at runtime (pact-js
          // StateFuncWithSetup), but the Verifier options type intersects it with the bare function
          // signature, so the object literal is cast; no behaviour change.
          } as never,
          // CCP-PERSONAL-ARRANGED-1 P-7 — the governed row is arranged with Aramo: the account read says so.
          'a business tenant holds an Aramo-arranged Sign subscription': async () => {
            await seedGovernedBillingOwner('AGREED');
            return undefined;
          },
          // CCP-A6-R — Conversion Rule C-8: the tenant-facing pending state of a held activation.
          'a business tenant with a governed subscription has a held self-service activation': async () => {
            await seedGovernedBillingOwner();
            await db.query(
              `INSERT INTO subscription."CheckoutIntent" (id, tenant_id, user_id, plan_id, provider, provider_session_ref)
               SELECT $1::uuid, $2::uuid, $3, p.id, 'STRIPE', 'cs_pact_held' FROM subscription."Plan" p WHERE p.key = 'aramo-sign-standard-business-v1'
               ON CONFLICT (id) DO NOTHING`,
              [GOV_INTENT_ID, GOV_TENANT_ID, GOV_USER_ID],
            );
            await db.query(
              `INSERT INTO subscription."BillingReconciliationFlag" (id, tenant_id, provider, subscription_ref, intent_id, reason)
               VALUES (gen_random_uuid(), $1::uuid, 'STRIPE', 'sub_pact_held', $2::uuid, 'governed_subscription_open')
               ON CONFLICT ("provider", "subscription_ref", "reason") WHERE "resolved_at" IS NULL DO NOTHING`,
              [GOV_TENANT_ID, GOV_INTENT_ID],
            );
            return undefined;
          },
          'a sent sender envelope exists': async (params?: unknown) => {
            await seedSenderEnvelope({ envelopeId: envelopeParam(params), status: 'SENT', document: true, recipient: true, signatureField: true });
            return undefined;
          },
          // Aramo Sign Mobile — the native app (sign-mobile → sign-service).
          'a sign-mobile user has an unread notification': async () => {
            await seedMobileNotification();
            return undefined;
          },
          'a sign-mobile user has a saved signature': async () => {
            await seedMobileSavedSignature();
            return undefined;
          },
          // Aramo Sign Mobile M-A12 — profile and settings; a self-sign envelope ("Sign now").
          'a sign-mobile user has a Sign profile': async () => {
            await seedMobileProfile();
            return undefined;
          },
          'a sent self-sign envelope awaits the signed-in sender': async (params?: unknown) => {
            await seedMobileSelfSignEnvelope(envelopeParam(params));
            return undefined;
          },
          'a self-sign session has accepted the disclosure': async (params?: unknown) => {
            await seedMobileSelfSession(envelopeParam(params));
            return undefined;
          },
          // Field-test batch 1 SIG-11 (+A1) — a signed-in (SELF) session whose user has a Sign
          // profile: the document view carries profile_prefill (the user's profile values and the
          // recipient email). Each consumer names its own envelope and token.
          'a signed-in self-sign session with a Sign profile has accepted the disclosure': async (params?: unknown) => {
            const token = (params as { token?: unknown } | undefined)?.token;
            if (typeof token !== 'string') throw new Error('provider state requires a token param');
            await seedMobileProfile();
            await seedMobileSelfSession(envelopeParam(params), token);
            return undefined;
          },
          'a sign-mobile user has a favorite template': async () => {
            await seedSender();
            await db.query(
              `INSERT INTO "sign"."SignUserFavorite" (tenant_id, user_id, item_kind, item_ref) VALUES ($1,$2,'TEMPLATE',$3) ON CONFLICT DO NOTHING`,
              [SENDER_TENANT_ID, SENDER_USER_ID, SIGN_MOBILE_TEMPLATE_ID],
            );
            return undefined;
          },
          // M-A12 W1-E.3 — app issues are emailed to support (the stub mailer); off without the address.
          'app issue reports are delivered to support': {
            setup: async () => {
              await seedSender();
              appIssueEnvSaved = process.env['SIGN_APP_ISSUE_EMAIL'];
              process.env['SIGN_APP_ISSUE_EMAIL'] = 'support@example.test';
              return undefined;
            },
            teardown: async () => {
              if (appIssueEnvSaved === undefined) delete process.env['SIGN_APP_ISSUE_EMAIL'];
              else process.env['SIGN_APP_ISSUE_EMAIL'] = appIssueEnvSaved;
              return undefined;
            },
          } as never,
          'a sent sender envelope whose signer was just reminded': async (params?: unknown) => {
            await seedMobileRemindedEnvelope(envelopeParam(params));
            return undefined;
          },
          'a sign-mobile user has a document waiting in the inbox': async () => {
            await seedMobileInbox();
            return undefined;
          },
          // Aramo Sign W2 — inbox discovery, upcoming, the discovered sign, awaiting_you.
          'a sign user has a discovered document waiting in the inbox': async () => {
            await seedW2Envelope(W2_DISCOVERED, 'Discovered agreement', false);
            return undefined;
          },
          'a sign user has a discovered document to sign': async () => {
            await seedW2Envelope(W2_DISCOVERED, 'Discovered agreement', false);
            return { inbox_handle: mintInboxHandle(W2_HANDLE_KEY, { signer_id: childId(W2_DISCOVERED.envelope, 3), user_id: W2_DISCOVERED.user }) };
          },
          'a sign user has an upcoming document in the inbox': async () => {
            await seedW2Envelope(W2_UPCOMING, 'Upcoming agreement', true);
            return undefined;
          },
          'a sender envelope is awaiting the signed-in sender': async () => {
            await seedW2Awaiting();
            return undefined;
          },
          'a sender envelope is awaiting the signed-in sender with an inbox item': async () => {
            await seedW2AwaitingSender();
            return undefined;
          },
          // Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-10 — the public form steps (sign-web) and the
          // sender's form list and create (sign-workspace). Each switches sign.forms on for itself.
          'a published form is accepting responses': formsState(() => seedForm()),
          'a form code was sent to the respondent': formsState(() => seedForm(true)),
          'a form template is available to the sender': formsState(async () => {
            await seedSender();
          }),
        },
      });
      await verifier.verifyProvider();
    }, 180_000);
  },
);
