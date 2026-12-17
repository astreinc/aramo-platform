import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { Client } from 'pg';
import { Verifier } from '@pact-foundation/pact';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  exportSPKI,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type KeyObject,
} from 'jose';
import { AppModule, ORG_MICROSOFT_APP_CREDENTIAL_SOURCE, ORG_MICROSOFT_FETCH } from '@aramo/org-service';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
// PC-7c — Symbol()-keyed ports the tenant-user lifecycle injects. Overriding a
// Symbol token requires the token itself (Gate-5 eslint amendment). MAILER_PORT
// is a plain string ('MAILER_PORT'), overridden by string literal below.
import {
  TENANT_COGNITO_PORT,
  AUDIT_FINANCIALS_GATE,
  PLATFORM_USER_SIGN_IN_LINKS,
  PRIVACY_SIGN_IN_LINKS,
  VERIFIED_EMAIL_SIGN_IN_LINKS,
  type PlatformUserSignInLinks,
  type VerifiedEmailSignInLinks,
  PersonalSignupRepository,
  withInProcessPersonalSignupSignInLinks,
  type PrivacySignInLinks,
} from '@aramo/identity';
import { ARAMO_POSTGRES_TEST_IMAGE, InMemoryCommerceService, applySignupTestSchema, seededGrants } from '@aramo/common';
import {
  InMemoryPersonalSignupRiskState,
  NATIVE_INTEGRITY_CHECK,
  PERSONAL_SIGNUP_RISK_STATE,
  canonicalEmailForDuplicates,
  hashPersonalOtp,
  unknownGeoEvidence,
  type NativeIntegrityCheck,
  type NativeIntegrityResult,
} from '@aramo/identity-contracts';
import {
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_KEY_ENV,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  signOrgServiceRequest,
  type OrgS2sProductCaller,
} from '@aramo/org-connections';

// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only: the commerce owner's fixture writers (COMMERCE-OWNER-1 S7 R-14, DV-S7-2; ccp-a3-database precedent)
import { commerceOwnerStates } from '../../../apps/commerce-service/src/testing/commerce-owner-states.js';

import { PactConfigurableResolver } from './auth-helpers.js';
import {
  ATSW_EDGE_ID,
  ATSW_ITEAM_ID,
  ATSW_MEMBERSHIP_ID,
  ATSW_OTHER_TENANT_ID,
  ATSW_ROLE_ID,
  ATSW_SITE_CHILD_ID,
  ATSW_SITE_ID,
  ATSW_SITE_INACTIVE_ID,
  ATSW_TMEMBER_ID,
  ATSW_USER_A,
  ATSW_USER_B,
  PACT_TENANT_ID,
  backfillActiveTenant,
  orgAdminSharedStateHandlers,
  resetOrgAdminRows,
  seedAtsWebIdentityAuditEvent,
  seedAtsWebIdentityTeam,
  seedAtsWebInvitation,
  seedAtsWebManagementEdge,
  seedAtsWebMembership,
  seedAtsWebMembershipRole,
  seedAtsWebRole,
  seedAtsWebSite,
  seedAtsWebTeamMembership,
  seedAtsWebTenant,
  seedAtsWebUser,
} from './support/org-admin-fixtures.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED §0A M-8 — provider verification
// for apps/org-service (provider name `aramo-org-service`).
//
// The organization administration routes moved, behaviour-identical, from apps/ats-service to
// apps/org-service (M-1 … M-7): /v1/tenant/users*, /v1/tenant/domain-verification*,
// /v1/domain-verification/delegate*, /v1/tenant/subdomain*, /v1/tenant/profile,
// /v1/tenant/sites*, /v1/tenant/roles-catalog, /v1/tenant/audit-events, /v1/teams (identity teams
// + members), /v1/management/edges*, POST /v1/invitations/accept. The ats-web interactions for
// those routes moved from ats-web-aramo-core.json (verify-api.ts) to
// ats-web-aramo-org-service.json, verified HERE against org-service's AppModule.
//
// Booted the SAME way verify-api.ts boots ats-service's AppModule: a Postgres 17 testcontainer,
// raw-SQL migrations, an inline RS256 recruiter JWT under the production issuer, the version-keyed
// PactConfigurableResolver over EFFECTIVE_AUTHORIZATION_RESOLVER, the same deterministic
// tenant-user lifecycle fakes (Cognito, financials-audit gate, mailer), the same requestFilter
// (cookie → real JWT; write-freeze ACTIVE-tenant backfill). State handlers for these
// interactions moved here from verify-api.ts; the two states both pacts use and every seed
// helper live in ./support/org-admin-fixtures.ts (no copy-paste).
//
// The financials-audit gate is faked here exactly as verify-api.ts faked it before the move
// (gated-ON). The real gate is now an HTTP read of ats-service (aramo-org-s2s-v2, caller org); that read is
// its own contract — consumer org-service → provider aramo-core
// (pact/consumers/org-ats-settings), verified by verify-api.ts.

type SignKey = CryptoKey | KeyObject;

const ROOT = resolve(__dirname, '../../..');

// The org-service schema footprint: the FULL identity chain (the Prisma Tenant/User clients
// SELECT every column, so every column migration must apply) + the entitlement chain
// (@RequireCapability('core'/'ats') reads TenantEntitlement). Same files, same order as the
// identity + entitlement entries verify-api.ts applies (the engineering-law registration point
// for returned-shape migrations stays verify-api.ts); a new identity/entitlement migration that
// changes a returned shape is registered in BOTH lists.
const ORG_SERVICE_MIGRATIONS = [
  'libs/entitlement/prisma/migrations/20260601120000_init_entitlement_model/migration.sql',
  'libs/entitlement/prisma/migrations/20260923173000_add_esign_capability/migration.sql',
  'libs/entitlement/prisma/migrations/20261020130000_sign_naming_capability/migration.sql',
  'libs/entitlement/prisma/migrations/20261024150000_add_intelligence_capability/migration.sql',
  'libs/entitlement/prisma/migrations/20261026000000_ccp_a7_entitlement_revoke_provenance/migration.sql',
  'libs/identity/prisma/migrations/20260512000000_init_identity_model/migration.sql',
  'libs/identity/prisma/migrations/20260601000000_add_site_axis/migration.sql',
  'libs/identity/prisma/migrations/20260604000000_add_authz_team_models/migration.sql',
  'libs/identity/prisma/migrations/20260619000000_add_tenant_profile/migration.sql',
  'libs/identity/prisma/migrations/20260620000000_add_site_hierarchy/migration.sql',
  'libs/identity/prisma/migrations/20260624000000_add_invitation_and_invite_status/migration.sql',
  'libs/identity/prisma/migrations/20260625000000_add_tenant_allowed_domain/migration.sql',
  'libs/identity/prisma/migrations/20260626000000_add_tenant_domain_verification/migration.sql',
  'libs/identity/prisma/migrations/20260626120000_add_tenant_slug/migration.sql',
  'libs/identity/prisma/migrations/20260627000000_add_tenant_identity_provider/migration.sql',
  'libs/identity/prisma/migrations/20260709130000_add_tenant_lifecycle_status/migration.sql',
  'libs/identity/prisma/migrations/20260901000000_hf_auth_1_authorization_version/migration.sql',
  'libs/identity/prisma/migrations/20261015000000_ic1_user_tenant_owner_expand/migration.sql',
  'libs/identity/prisma/migrations/20261015000001_ic1_user_tenant_owner_backfill/migration.sql',
  'libs/identity/prisma/migrations/20261016000000_ic1_user_tenant_cardinality/migration.sql',
  'libs/identity/prisma/migrations/20261016000001_ic1_user_tenant_immutable/migration.sql',
  'libs/identity/prisma/migrations/20261015000002_ic4_tenant_kind/migration.sql',
  // D-7(b) (LOCKED) S3b — tenants/idp-policy (consumer `sign`) reads TenantIdentityProviderPolicy.
  'libs/identity/prisma/migrations/20261020200000_sign_signup_idp_pin/migration.sql',
  'libs/identity/prisma/migrations/20261022100000_sign_signup_org_details/migration.sql',
  'libs/identity/prisma/migrations/20261022110000_domain_enforcement_p3/migration.sql',
  // D-7(b) (LOCKED) R-3 — tenants/by-id's billing_country reads a PERSONAL tenant's declared residence
  // (PersonalSignupRequest; consumer `sign`, the checkout's routing country).
  'libs/identity/prisma/migrations/20261022120000_sign_personal_free/migration.sql',
  // D-7(b) sign-service unwire — tenants/billing-region/lock holds a tenant to US or IN (the region CHECK admits IN).
  'libs/identity/prisma/migrations/20261113110000_tenant_billing_region_policy_in/migration.sql',
  // D-7(b) (LOCKED) D-8 / S3b — the privacy request records (consumers sign-service, platform-admin).
  'libs/identity/prisma/migrations/20261030030000_privacy_requests/migration.sql',
  // D-7(b) (LOCKED) R-1 — the authorization endpoint reads the Sign custom roles (consumer `sign`).
  'libs/identity/prisma/migrations/20261101150000_sign_custom_roles/migration.sql',
  'libs/identity/prisma/migrations/20261210120000_phone_at_signup/migration.sql',
  // Phase 3b R-2 — org-service's own schema (the sign-org-token interactions read it).
  'libs/org-connections-store/prisma/migrations/20261214120000_org_integration_microsoft/migration.sql',
  // Amendment A1-1 — the CONSENT_PROOF state kind.
  'libs/org-connections-store/prisma/migrations/20261214130000_org_integration_consent_proof/migration.sql',
].map((p) => resolve(ROOT, p));

const ATS_WEB_ORG_PACT = resolve(ROOT, 'pact/pacts/ats-web-aramo-org-service.json');
// Documents-Service Amendment A1-3 (LOCKED) — consumers ats-service (pact/consumers/ats-org-branding)
// and documents-service (pact/consumers/documents-org-branding) → GET /internal/org/tenants/branding.
// Documents Amendment A3 (LOCKED) A3-9 / D-8 — the same two pact files also hold ats-service's
// GET /internal/org/users/display-name and documents-service's GET /internal/org/tenants/status +
// POST /internal/org/audit-events interactions (sign-service's display-name reads are in
// SIGN_ORG_TOKEN_PACT below).
const ATS_ORG_BRANDING_PACT = resolve(ROOT, 'pact/pacts/ats-service-aramo-org-service.json');
const DOCUMENTS_ORG_BRANDING_PACT = resolve(ROOT, 'pact/pacts/documents-service-aramo-org-service.json');
const BRANDING_OWNER_ID = '00000000-0000-7000-8000-0b0a00000001';
const BRANDING_OWNER_MEMBERSHIP_ID = '00000000-0000-7000-8000-0b0a00000002';
const BRANDING_OWNER_ROLE_LINK_ID = '00000000-0000-7000-8000-0b0a00000003';
const TENANT_OWNER_ROLE_ID = '00000000-0000-7000-8000-0b0a00000004';
// Phase 3b R-4 — consumer sign-service (pact/consumers/sign-org-token) → POST
// /internal/org/microsoft/token. The tenants the consumer addresses (its SIGN_ORG_TOKEN_TENANTS).
// (Amendment A2-1: every org S2S interaction is signed aramo-org-s2s-v2 by its own caller.)
// Documents-Service Amendment A2-5 (LOCKED) — the same pact file also holds consumer sign-service's
// organization-branding reads (pact/consumers/sign-org-branding → GET /internal/org/tenants/branding,
// states 'an organization with branding and an owner exists' / 'no organization exists for the tenant').
const SIGN_ORG_TOKEN_PACT = resolve(ROOT, 'pact/pacts/sign-service-aramo-org-service.json');
const SOT_CONNECTED = '22222222-2222-7222-8222-222222222201';
const SOT_SIGN_OFF = '22222222-2222-7222-8222-222222222202';
const SOT_MS_TENANT = '72f988bf-86f1-41af-91ab-2d7cd011db47';
// Phase 3 Amendment A2-2 (LOCKED) — consumer sign-service (pact/consumers/sign-org-microsoft-connection)
// → GET /internal/org/microsoft/connection, in the same sign-service pact file. RETURNED SHAPE
// REGISTERED HERE (engineering law: a new route's returned shape is registered with its provider
// verifier): OrgMicrosoftConnectionV1 { status, ms_tenant_id, sign_enabled, ats_enabled,
// sites[{ site_id, site_url, display_name, granted, granted_at, revoked_at }] } from the
// org_integration migrations listed above (no new migration); 404 NOT_FOUND details.reason
// not_connected. The tenants its states seed (the consumer's SIGN_ORG_CONNECTION_TENANTS; the
// Sign-not-enabled and no-connection states are shared with sign-org-token):
const SOC_CONNECTED_WITH_SITES = '22222222-2222-7222-8222-222222222211';
const SOC_REVOKED = '22222222-2222-7222-8222-222222222214';
// TEST-ONLY aramo-org-s2s-v2 keys, one per product caller (Phase 3 Amendment A2-1). The requestFilter
// re-signs each replayed request with the key of the caller it declares (the pinned
// x-aramo-org-s2s-caller), so the STRICT production OrgS2sRequestGuard verifies the declared caller
// against the route's caller list (the verify-api.ts org-ats-settings precedent).
const PACT_ORG_S2S_KEYS: Readonly<Record<OrgS2sProductCaller, string>> = {
  sign: 'pact-test-org-s2s-key-sign',
  ats: 'pact-test-org-s2s-key-ats',
  documents: 'pact-test-org-s2s-key-documents',
  auth: 'pact-test-org-s2s-key-auth',
  platform: 'pact-test-org-s2s-key-platform',
  // COMMERCE-OWNER-1 (LOCKED bddec0fe) F-5 — org-service boots only with every caller key set.
  commerce: 'pact-test-org-s2s-key-commerce',
};
const PACT_ORG_S2S_PRODUCT_CALLERS = Object.keys(PACT_ORG_S2S_KEYS) as OrgS2sProductCaller[];
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — consumers auth-service and
// sign-service (pact/consumers/org-effective-authorization) → POST /internal/org/authorization/effective.
// auth-service's interactions are their own pact file; sign-service's join SIGN_ORG_TOKEN_PACT. The
// endpoint runs the REAL IdentityEffectiveAuthorizationResolver class (not the PactConfigurableResolver
// bound over the EFFECTIVE_AUTHORIZATION_RESOLVER token below), so the states seed real RBAC rows.
// RETURNED SHAPE REGISTERED HERE (engineering law: a new route's returned shape is registered with its
// provider verifier): OrgEffectiveAuthorizationResponseV1 { status: 'ok', scopes[] } | { status: 'stale' }
// | { status: 'unresolvable' } from the identity + entitlement migrations listed above (no new migration;
// the Sign custom-roles migration is added to the list because the endpoint reads it).
const AUTH_SERVICE_ORG_PACT = resolve(ROOT, 'pact/pacts/auth-service-aramo-org-service.json');
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 / S2 — consumers ats-service,
// sign-service, documents-service and platform-admin (pact/consumers/org-identity-reads) → the
// identity read contracts (GET users/by-id, users/by-email, tenants/by-id, tenants/by-slug,
// memberships, tenants/users, tenants/seats, tenants/idp-policy, visibility, teams, me, account-holders; POST
// users/batch; ats-service's GET tenants/status for the write freeze). ats-service, sign-service and
// documents-service interactions join their existing pact files; commerce-service's account-holders read is its own
// file (COMMERCE-OWNER-1 S6; formerly platform-admin's).
// RETURNED SHAPES REGISTERED HERE (engineering law: a new route's returned shape is registered with
// its provider verifier): OrgUserV1 { user_id, tenant_id, email, display_name, is_active,
// deactivated_at } · OrgUserByEmailV1 { user_id, is_active } (users/by-email — DV-4 narrowed per PO ruling
// 2026-12-15: caller sign only, the Sign SMS consent rule's fields only) · OrgUsersBatchV1 { tenant_id, users[] } · OrgTenantV1 { tenant_id, kind, status,
// is_active, name, display_name, legal_name, organization_name, slug, legal_hold, owner_user_id,
// profile{ address_line1, address_line2, city, state_province, postal_code, country_code,
// primary_contact_email }, created_at, billing_country, domain_authoritative } (the last two: D-7(b) sign-service
// unwire — R-3 billing_country? + typed divergence SU-DV-2; PersonalSignupRequest + TenantDomainClaim, migrations
// 20261022120000 / 20261022110000 in the list above) · OrgMembershipV1 { membership_id, user_id, tenant_id, is_active,
// invite_status, deactivated_at, role_keys[], scopes[] } · OrgTenantUsersPageV1 { tenant_id, items[],
// next_cursor } · OrgTenantSeatsV1 { tenant_id, product, used } · OrgTenantIdpPolicyV1 { tenant_id, enforced,
// pin } (S3b; reads TenantIdentityProviderPolicy, migration 20261020200000 added to the list) · OrgVisibilityV1 { tenant_id,
// principal_id, report_user_ids[], team_ids[] } · OrgTeamsV1 { tenant_id, teams[{ team_id, name,
// is_active, member_user_ids[] }] } · OrgMeV1 { tenant_id, principal_id, me, products } ·
// OrgAccountHoldersPageV1 { items[{ user_id, tenant_id, email, tenant_kind }], next_after_user_id };
// 404 NOT_FOUND details.reason user_not_found / tenant_not_found / membership_not_found. All from the
// identity + entitlement migrations listed above (no new migration).
const PLATFORM_ADMIN_ORG_PACT = resolve(ROOT, 'pact/pacts/platform-admin-aramo-org-service.json');
// COMMERCE-OWNER-1 (LOCKED bddec0fe) S6 — the account-holders read (the legal-change-notice CLI moved from platform-admin
// to commerce-service; caller commerce): a new pact file, same OrgAccountHoldersPageV1 shape, same state.
const COMMERCE_ORG_PACT = resolve(ROOT, 'pact/pacts/commerce-service-aramo-org-service.json');

/**
 * COMMERCE-OWNER-1 (LOCKED bddec0fe) S7 (R-14, DV-S7-2) — org-service's commerce contracts (plan access, seat limits,
 * legal acceptances, billing regions) answered by the shared commerce fake: plan reads see the grants the owner's
 * fixture writers (commerceOwnerStates) made in the verifier's database (seededGrants, DATABASE_URL at call time).
 */
function withOrgCommerceFake<B extends { overrideProvider(token: unknown): { useValue(value: unknown): B } }>(builder: B): B {
  const fake = new InMemoryCommerceService(null, undefined, seededGrants());
  let b = builder;
  for (const x of fake.bindings(['planAccess', 'seatLimits', 'legalAcceptances', 'billingRegions'])) b = b.overrideProvider(x.provide).useValue(x.useValue);
  return b;
}
const DIR_OWNER_ID = '00000000-0000-7000-8000-0d1e00000001';
const DIR_REPORT_ID = '00000000-0000-7000-8000-0d1e00000002';
const DIR_OWNER_MEMBERSHIP_ID = '00000000-0000-7000-8000-0d1e00000011';
const DIR_REPORT_MEMBERSHIP_ID = '00000000-0000-7000-8000-0d1e00000012';
const DIR_OWNER_ROLE_LINK_ID = '00000000-0000-7000-8000-0d1e00000021';
const DIR_TEAM_ID = '00000000-0000-7000-8000-0d1e00000031';
const DIR_TEAM_OWNER_MEMBER_ID = '00000000-0000-7000-8000-0d1e00000041';
const DIR_TEAM_REPORT_MEMBER_ID = '00000000-0000-7000-8000-0d1e00000042';
const DIR_EDGE_ID = '00000000-0000-7000-8000-0d1e00000051';
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 / S3a — consumers sign-service and
// ats-service (pact/consumers/org-identity-commands) → the identity command contracts (POST roles/replace;
// GET sign-custom-roles; POST sign-custom-roles/create; ats-service's POST audit-events under the widened
// per-caller allowlist). Both join their existing pact files. RETURNED SHAPES REGISTERED HERE (engineering
// law: a new route's returned shape is registered with its provider verifier): OrgRolesReplaceResultV1
// { tenant_id, user_id, membership_id, before_role_keys[], role_keys[], changed } · OrgSignCustomRolesV1
// { tenant_id, roles[] } · OrgSignCustomRoleMembersV1 { tenant_id, members[{ user_id, email, display_name,
// role_keys[], custom_role_ids[] }] } · OrgSignCustomRoleResultV1 { tenant_id, role{ id, name, description,
// scope_keys[], member_count, created_at, updated_at } } · { tenant_id, deleted } · { tenant_id, assigned }
// · { tenant_id, unassigned } · OrgBillingRegionLockResultV1 { tenant_id, region, changed } (POST
// tenants/billing-region/lock, caller sign — the Sign checkout; TenantBillingRegionPolicy, migration
// 20261022100000 in the list above; 403 billing_region_lock_not_allowed, 404 tenant_not_found); 403 role_change_not_allowed / role_change_precondition_failed /
// actor_lacks_member_manage, 404 membership_not_found, 503 actor_unresolvable. All from the identity
// migrations listed above (no new migration). The custom-role manager's Sign scopes come from
// pactAuthzResolver.grant() at the AuthorizationVersion the state records.
const CMD_ADMIN_ID = '00000000-0000-7000-8000-0c0d00000001';
const CMD_MANAGER_ID = '00000000-0000-7000-8000-0c0d00000002';
const CMD_ADMIN_MEMBERSHIP_ID = '00000000-0000-7000-8000-0c0d00000011';
const CMD_MANAGER_MEMBERSHIP_ID = '00000000-0000-7000-8000-0c0d00000012';
const CMD_ADMIN_ROLE_LINK_ID = '00000000-0000-7000-8000-0c0d00000021';
const CMD_TENANT_ADMIN_ROLE_ID = '00000000-0000-7000-8000-0c0d00000022';
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) / S3b — consumer platform-admin
// (pact/consumers/org-platform-commands) → the operator console's organization commands (caller platform), in
// platform-admin's existing aramo-org-service pact file. RETURNED SHAPES REGISTERED HERE (engineering law: a new
// route's returned shape is registered with its provider verifier): OrgOwnerInviteRecordedV1 { tenant_id,
// recorded } · OrgTenantLifecycleResultV1 { tenant_id, from, to, changed }; the other command answers
// (OrgPlatformOwnerBootstrapResultV1 and OrgCommercialRoleChangeApplyResultV1 retired in COMMERCE-OWNER-1 S6 / S4d; OrgTenantProvisionResultV1,
// OrgTenantDeactivatedV1, OrgTenantSubdomainV1, OrgUserCreatedV1, OrgDomainClaimOperatorViewV1, the
// reject-cross-tenant 409) are documented in openapi/org.yaml and shape-checked by the client
// (isOrg*V1). Both interactions reuse the state 'an organization with branding and an owner exists' (an
// ACTIVE tenant and its owner); no new migration.
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-6 — consumer platform-admin
// (pact/consumers/org-platform-console) → the operator console's organization reads (/internal/org/platform/*, caller
// platform only; typed divergence PU-DV-1), in platform-admin's existing aramo-org-service pact file. RETURNED SHAPES
// REGISTERED HERE (engineering law: a new route's returned shape is registered with its provider verifier):
// OrgPlatformTenantDetailV1 { tenant { id, name, is_active, created_at, updated_at, identity_provider, status, kind,
// slug } } · OrgPlatformTenantsBatchV1 { tenants[{ tenant_id, name, display_name, slug, kind, status }] } ·
// OrgPlatformUsersBatchV1 { users[{ user_id, email, display_name }] }; the other eleven answers (OrgPlatformMeV1,
// OrgPlatformTenantListV1, OrgPlatformDashboardV1, OrgPlatformTenantAuditV1, OrgDomainClaimOperatorViewV1,
// OrgPlatformOwnerInviteV1, OrgPlatformOperatorsV1, OrgPlatformProvisionPrecheckV1, OrgPlatformInvitePrecheckV1,
// OrgPlatformPersonalReviewEvidenceV1, OrgPlatformPersonalInviteV1) are documented in openapi/org.yaml and
// shape-checked by the client (isOrgPlatform*V1). All three interactions reuse the state 'an organization with
// branding and an owner exists'; no new migration.
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / S4 — consumer auth-service
// (pact/consumers/org-sign-in) → the sign-in contracts (GET sign-in/users/by-email, sign-in/tenants,
// sign-in/mint, sign-in/host; POST sign-in/idp-policy, invitations/activate-accepted,
// tenants/status/transition; POST audit-events under allowlist version 2). They join AUTH_SERVICE_ORG_PACT.
// RETURNED SHAPES REGISTERED HERE (engineering law: a new route's returned shape is registered with its
// provider verifier): OrgSignInUserV1 { user_id, email, is_active } · OrgSignInTenantsV1 { user_id,
// tenants[{ tenant_id, kind, status }] } · OrgSignInMintV1 { status: 'ok', tenant_id, user_id, site_id,
// scopes[], authz_version } | { status: 'not_entitled' | 'not_supported', tenant_id, user_id } ·
// OrgSignInHostV1 { tenant_id, identity_provider } · OrgSignInIdpDecisionV1 { ok: true, pinned_now } |
// { ok: false, reason } · OrgActivateAcceptedResultV1 { user_id, activated } ·
// OrgTenantStatusTransitionResultV1 { tenant_id, status, changed }; 403 tenant_not_member /
// caller_has_no_status_policy / transition_not_allowed / membership_not_active / owner_role_required,
// 404 user_not_found / membership_not_found / tenant_not_found. All from the identity + entitlement
// migrations listed above (no new migration).
// D-7(b) S4b part 2 — consumer auth-service: POST sign-in/link-attach-policy → OrgSignInLinkAttachPolicyV1
// { user_id, active, account_email, idp_permitted } (same state, read-only). Consumer sign-service
// (org-identity-reads, PO ruling 2026-12-15): POST users/verified-by-email → OrgVerifiedByEmailV1
// { match: { user_id, tenant_id } | null } (the directory state; auth-service's link evidence is the fake
// VERIFIED_EMAIL_SIGN_IN_LINKS below). GET tenants/capabilities (OrgTenantCapabilitiesV1) is retired:
// COMMERCE-OWNER-1 F-7 moved the Sign API token plan check to commerce-service. RETURNED SHAPES REGISTERED HERE. The sign-in link tables leave the
// identity schema (auth_storage, migration 20261215140000); org-service reads none of them.
const SIGN_IN_OWNER_ID = '00000000-0000-7000-8000-05190000e001';
const SIGN_IN_MEMBER_ID = '00000000-0000-7000-8000-05190000e002';
const SIGN_IN_OWNER_MEMBERSHIP_ID = '00000000-0000-7000-8000-05190000e011';
const SIGN_IN_MEMBER_MEMBERSHIP_ID = '00000000-0000-7000-8000-05190000e012';
const SIGN_IN_OWNER_ROLE_LINK_ID = '00000000-0000-7000-8000-05190000e021';
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-8 + PO ruling H1 / S3b — consumers sign-service and
// platform-admin (pact/consumers/org-privacy-requests) → the privacy-request contracts under
// /internal/org/privacy-requests/ (POST create, transition, event, assign, find, list, events, execution-attempts,
// contact, email-proofs/count|issue|consume, subject, dependencies, close-tenant, retire-account; GET availability).
// Both join their existing pact files. RETURNED SHAPES REGISTERED HERE (engineering law: a new route's returned
// shape is registered with its provider verifier): OrgPrivacyRequestV1 { id, reference, product, request_type,
// subject_kind, channel, status, status_label, subject_user_id, subject_tenant_id, referred_tenant_id,
// contact_present, due_at, assigned_operator_id, inventory, completion_evidence, outcome_code, outcome_text,
// identity_validated_at, completed_at, created_at, updated_at } (never the contact hash or ciphertext) ·
// OrgPrivacyFoundV1 { request } · OrgPrivacyRequestListV1 { items[] } · OrgPrivacyEventRecordedV1 { id, recorded } ·
// OrgPrivacyEventsV1 { id, events[{ id, event_type, from_status, to_status, actor_type, actor_id, payload,
// created_at }] } · OrgPrivacyExecutionAttemptsV1 { items[{ id, attempts, last_failure_at, last_error }] } ·
// OrgPrivacyContactV1 { id, contact_email } · OrgPrivacyAvailabilityV1 { email_key } · OrgPrivacyProofCountV1
// { count } · OrgPrivacyProofIssuedV1 { token, proof_id, expires_at } · OrgPrivacyProofConsumedV1 { kind: fresh |
// repeat | none, … } · OrgPrivacySubjectFoundV1 { subject{ user_id, tenant_id, email, user_active, tenant_kind,
// tenant_status, legal_hold, membership_id, membership_active, role_keys[], is_owner } } · OrgPrivacyDependenciesV1
// { user_id, tenant_id, a_other_products[], b_other_memberships, c_shared_identity_users, d_platform_roles[],
// tenant_legal_hold, cognito_sub } · OrgPrivacyTenantClosedV1 { id, tenant_closed } · OrgPrivacyAccountRetiredV1
// { id, step: deactivate, memberships_deactivated, users_deactivated } | { id, step: complete, email_tombstoned,
// external_identities_removed, external_identity_idps_removed, pending_links_removed }; from the identity
// migrations listed above + 20261030030000_privacy_requests (added). The sign-in links port (auth-service's
// POST /internal/auth/sign-in-links/remove|facts — its own contract, verified by verify.ts) is a fixed fake here.
// The privacy states use their OWN Personal tenant (entitlement core only), never PACT_TENANT_ID (its 'ats'
// entitlement is another product). PrivacyRequest rows are never deleted and their events are append-only, so
// the states upsert fixed requests and reset their mutable columns; the EXECUTING entry event is new per run.
const PRV_TENANT_ID = '00000000-0000-7000-8000-0e1500000000';
const PRV_HOLDER_ID = '00000000-0000-7000-8000-0e1500000001';
const PRV_HOLDER_EMAIL = 'ada.privacy@personal.example';
const PRV_MEMBERSHIP_ID = '00000000-0000-7000-8000-0e1500000011';
const PRV_ROLE_LINK_ID = '00000000-0000-7000-8000-0e1500000021';
const PRV_RECEIVED_ID = '00000000-0000-7000-8000-0e1500000101';
const PRV_EXECUTING_ID = '00000000-0000-7000-8000-0e1500000102';
const PRV_HISTORY_ID = '00000000-0000-7000-8000-0e1500000103';
const PRV_HISTORY_EVENT_ID = '00000000-0000-7000-8000-0e1500000301';
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — consumer sign-service
// (pact/consumers/org-sign-retention) → Sign's batch-job reads (GET tenants/legal-holds; POST users/lifecycle).
// They join SIGN_ORG_TOKEN_PACT. RETURNED SHAPES REGISTERED HERE (engineering law: a new route's returned shape
// is registered with its provider verifier): OrgTenantLegalHoldsV1 { tenant_ids[] } · OrgUsersLifecycleV1
// { as_of, items[{ tenant_id, user_id, tenant_closed, membership_inactive, user_inactive }] }; 400
// VALIDATION_ERROR invalid_<field> / missing_body_digest. All from the identity migrations listed above (no
// new migration).
const SIGN_RETENTION_MEMBER_ID = '00000000-0000-7000-8000-05e700000001';
const SIGN_RETENTION_MEMBERSHIP_ID = '00000000-0000-7000-8000-05e700000011';
const AUTHZ_HOLDER_ID = '00000000-0000-7000-8000-0a2e00000001';
const AUTHZ_MOVED_ID = '00000000-0000-7000-8000-0a2e00000002';
const AUTHZ_UNRECORDED_ID = '00000000-0000-7000-8000-0a2e00000003';
const AUTHZ_MEMBERSHIP_ID = '00000000-0000-7000-8000-0a2e00000011';
const AUTHZ_ROLE_ID = '00000000-0000-7000-8000-0a2e00000021';
const AUTHZ_SCOPE_ID = '00000000-0000-7000-8000-0a2e00000031';

// Same issuer / audience / recruiter principal as verify-api.ts.
const ISSUER = 'Aramo Core Auth';
const AUDIENCE = 'aramo-pact-provider-api-audience';
const ALG = 'RS256';
const RECRUITER_ID = '00000000-0000-0000-0000-0000000000bb';

describe.skipIf(process.env['ARAMO_RUN_PACT_PROVIDER'] !== '1')(
  'pact provider verification — aramo-org-service (apps/org-service)',
  () => {
    let container: StartedPostgreSqlContainer;
    let app: INestApplication;
    let module: TestingModule;
    let port = 0;
    let savedEnv: Partial<Record<string, string | undefined>> = {};
    let accessJwt: string;
    // HF-AUTH-1 — the version-keyed configurable resolver bound over AppModule (MODE A).
    const pactAuthzResolver = new PactConfigurableResolver();
    // Assigned in beforeAll before any state handler runs.
    let dbUrl = '';

    async function withClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
      const c = new Client({ connectionString: dbUrl });
      await c.connect();
      try {
        return await fn(c);
      } finally {
        await c.end();
      }
    }

    // Phase 3b — org_integration rows for the sign-org-token interactions.
    async function resetOrgIntegration(c: Client): Promise<void> {
      await c.query('DELETE FROM org_integration."SharePointSite"');
      await c.query('DELETE FROM org_integration."MicrosoftOAuthState"');
      await c.query('DELETE FROM org_integration."MicrosoftConnection"');
    }
    async function seedMicrosoftConnection(c: Client, tenantId: string, signEnabled: boolean, status: 'CONNECTED' | 'REVOKED' = 'CONNECTED'): Promise<string> {
      const r = await c.query<{ id: string }>(
        `INSERT INTO org_integration."MicrosoftConnection"
           (id, tenant_id, ms_tenant_id, status, app, sign_enabled, consented_at, updated_at)
         VALUES (gen_random_uuid(), $1::uuid, $2, $4, 'aramo', $3, NOW(), NOW())
         RETURNING id::text`,
        [tenantId, SOT_MS_TENANT, signEnabled, status],
      );
      return r.rows[0]?.id ?? '';
    }
    // Amendment A2-2 — a granted SharePoint site (revoked_at null) on a connection.
    async function seedGrantedSite(c: Client, connectionId: string, site: { siteId: string; url: string; name: string; grantedAt: string }): Promise<void> {
      await c.query(
        `INSERT INTO org_integration."SharePointSite"
           (id, connection_id, site_id, site_url, display_name, granted_role, permission_id, granted_by, granted_at, updated_at)
         VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, 'write', 'pact-permission', $5::uuid, $6::timestamptz, NOW())`,
        [connectionId, site.siteId, site.url, site.name, RECRUITER_ID, site.grantedAt],
      );
    }

    // D-8 / S3b — the Personal organization of the privacy states: its account holder (tenant_owner),
    // optionally deactivated, on the shared empty floor.
    async function seedPrivacyHolder(c: Client, active: boolean): Promise<void> {
      await resetAllRows(c);
      await c.query(
        `INSERT INTO identity."Tenant" (id, name, kind, status, legal_hold, updated_at)
         VALUES ($1, 'Ada Personal', 'PERSONAL', 'ACTIVE', false, NOW()) ON CONFLICT (id) DO NOTHING`,
        [PRV_TENANT_ID],
      );
      await commerceOwnerStates(c).grantCapabilities(PRV_TENANT_ID, ['core']);
      await seedAtsWebUser(c, { id: PRV_HOLDER_ID, email: PRV_HOLDER_EMAIL, displayName: 'Ada Privacy', tenantId: PRV_TENANT_ID });
      await c.query(
        `INSERT INTO identity."UserTenantMembership" (id, user_id, tenant_id, is_active, invite_status, updated_at)
         VALUES ($1, $2, $3, true, 'ACTIVE', NOW()) ON CONFLICT (id) DO NOTHING`,
        [PRV_MEMBERSHIP_ID, PRV_HOLDER_ID, PRV_TENANT_ID],
      );
      await c.query(
        `INSERT INTO identity."Role" (id, key, is_active, updated_at) VALUES ($1, 'tenant_owner', true, NOW())
         ON CONFLICT (key) DO UPDATE SET is_active = true`,
        [TENANT_OWNER_ROLE_ID],
      );
      const role = await c.query<{ id: string }>(`SELECT id::text FROM identity."Role" WHERE key = 'tenant_owner'`);
      await seedAtsWebMembershipRole(c, { id: PRV_ROLE_LINK_ID, membershipId: PRV_MEMBERSHIP_ID, roleId: role.rows[0]?.id ?? TENANT_OWNER_ROLE_ID });
      if (!active) {
        await c.query(`UPDATE identity."UserTenantMembership" SET is_active = false, deactivated_at = NOW() WHERE id = $1`, [PRV_MEMBERSHIP_ID]);
        await c.query(`UPDATE identity."User" SET is_active = false, deactivated_at = NOW() WHERE id = $1`, [PRV_HOLDER_ID]);
      }
    }
    // A fixed in-app Sign DELETION of the holder, upserted at `status` with every mutable column reset
    // (the row is never deleted; no interaction moves it to a final status).
    async function seedPrivacyRequest(c: Client, id: string, reference: string, status: 'RECEIVED' | 'EXECUTING'): Promise<void> {
      await c.query(
        `INSERT INTO identity."PrivacyRequest"
           (id, reference, product, request_type, subject_kind, channel, status, subject_user_id, subject_tenant_id, due_at, updated_at)
         VALUES ($1, $2, 'SIGN', 'DELETION', 'ACCOUNT_HOLDER', 'IN_APP', $3, $4, $5, NOW() + INTERVAL '30 days', NOW())
         ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, subject_user_id = EXCLUDED.subject_user_id,
           subject_tenant_id = EXCLUDED.subject_tenant_id, referred_tenant_id = NULL, assigned_operator_id = NULL,
           inventory = NULL, completion_evidence = NULL, outcome_code = NULL, outcome_text = NULL,
           identity_validated_at = NULL, completed_at = NULL, updated_at = NOW()`,
        [id, reference, status, PRV_HOLDER_ID, PRV_TENANT_ID],
      );
      if (status === 'EXECUTING') {
        // A NEW entry into EXECUTING per run: failures and SIGN_DATA_DELETED from earlier runs predate it.
        await c.query(
          `INSERT INTO identity."PrivacyRequestEvent" (id, request_id, event_type, from_status, to_status, actor_type, actor_id, payload, created_at)
           VALUES (gen_random_uuid(), $1, 'STATUS_CHANGED', 'DATA_INVENTORY', 'EXECUTING', 'SYSTEM', NULL, '{}', clock_timestamp())`,
          [id],
        );
      }
    }
    async function recordSignDataDeleted(c: Client, id: string): Promise<void> {
      await c.query(
        `INSERT INTO identity."PrivacyRequestEvent" (id, request_id, event_type, from_status, to_status, actor_type, actor_id, payload, created_at)
         VALUES (gen_random_uuid(), $1, 'SIGN_DATA_DELETED', NULL, NULL, 'SYSTEM', NULL, '{}', clock_timestamp() + INTERVAL '1 millisecond')`,
        [id],
      );
    }

    // Every interaction starts from an empty organization floor (the identity rows the states
    // seed); entitlements seeded in beforeAll persist, and the verifier tenant's 'ats' + 'core'
    // grants are restored here (the directory state narrows the tenant to core + sign).
    async function resetAllRows(c: Client): Promise<void> {
      await resetOrgAdminRows(c);
      await grantBaselineCapabilities(c);
    }

    // PC-4 / PC-4b — the 'ats' (identity teams, @RequireCapability('ats')) and 'core'
    // (every other organization controller, @RequireCapability('core')) capabilities so the
    // verifier tenant traverses EntitlementGuard — the same rows verify-api.ts seeds.
    async function grantBaselineCapabilities(c: Client): Promise<void> {
      await commerceOwnerStates(c).grantCapabilities(PACT_TENANT_ID, ['ats', 'core']);
    }

    beforeAll(async () => {
      container = await new PostgreSqlContainer('postgres:17').start();
      const url = container.getConnectionUri();
      dbUrl = url;

      // pg's Client.query() accepts multi-statement strings (simple query protocol), so each
      // migration file is applied whole (dollar-quoted PL/pgSQL bodies stay intact).
      const setup = new Client({ connectionString: url });
      await setup.connect();
      for (const migrationPath of ORG_SERVICE_MIGRATIONS) {
        await setup.query(readFileSync(migrationPath, 'utf8'));
      }
      await grantBaselineCapabilities(setup);
      await setup.end();

      const kp = await generateKeyPair(ALG);
      const publicPem = await exportSPKI(kp.publicKey as never);
      const privateKey: SignKey = kp.privateKey as SignKey;

      savedEnv = {
        DATABASE_URL: process.env['DATABASE_URL'],
        AUTH_AUDIENCE: process.env['AUTH_AUDIENCE'],
        AUTH_PUBLIC_KEY: process.env['AUTH_PUBLIC_KEY'],
        MAILER_PROVIDER: process.env['MAILER_PROVIDER'],
        [ORG_S2S_KEY_ENV.sign]: process.env[ORG_S2S_KEY_ENV.sign],
        [ORG_S2S_KEY_ENV.ats]: process.env[ORG_S2S_KEY_ENV.ats],
        [ORG_S2S_KEY_ENV.documents]: process.env[ORG_S2S_KEY_ENV.documents],
        [ORG_S2S_KEY_ENV.auth]: process.env[ORG_S2S_KEY_ENV.auth],
        [ORG_S2S_KEY_ENV.platform]: process.env[ORG_S2S_KEY_ENV.platform],
        ORG_MICROSOFT_ENABLED: process.env['ORG_MICROSOFT_ENABLED'],
        PRIVACY_REQUEST_EMAIL_KEY: process.env['PRIVACY_REQUEST_EMAIL_KEY'],
        ORG_MICROSOFT_CLIENT_ID: process.env['ORG_MICROSOFT_CLIENT_ID'],
        SIGN_PERSONAL_SIGNUP_PURGE_ENABLED: process.env['SIGN_PERSONAL_SIGNUP_PURGE_ENABLED'],
      };
      // D-7(b) D-5 (a) — the signup's cleanup sweep (ON by default) now runs in org-service; off here (the
      // personal signup tables are not in this boot's schema; the sign-mobile boot below verifies the signup).
      process.env['SIGN_PERSONAL_SIGNUP_PURGE_ENABLED'] = '0';
      process.env['DATABASE_URL'] = url;
      process.env['AUTH_AUDIENCE'] = AUDIENCE;
      process.env['AUTH_PUBLIC_KEY'] = publicPem;
      // TR-3 B2 — pin the STUB mailer (MailerModule's MAILER_PORT factory reads it at binding;
      // the value is overridden below anyway).
      process.env['MAILER_PROVIDER'] = 'stub';
      // Phase 3b R-4 / R-8 — the token endpoint: switch on, a test client id; Amendment A2-1 — the
      // TEST-ONLY per-caller S2S keys.
      for (const caller of PACT_ORG_S2S_PRODUCT_CALLERS) process.env[ORG_S2S_KEY_ENV[caller]] = PACT_ORG_S2S_KEYS[caller];
      process.env['ORG_MICROSOFT_ENABLED'] = '1';
      // D-8 / S3b — a TEST-ONLY privacy email key generated for this run (the WEB/OPERATOR contracts need one).
      process.env['PRIVACY_REQUEST_EMAIL_KEY'] = randomBytes(32).toString('base64');
      process.env['ORG_MICROSOFT_CLIENT_ID'] = '11111111-2222-3333-4444-555555555555';

      // The recruiter session carries the organization-route scopes the ats-web recruiter token
      // carried in verify-api.ts (PC-7b settings surface, PC-7c identity-admin, team:manage) plus
      // the compensation:view:* set (the audit-events view masks setting values by viewer scope).
      accessJwt = await new SignJWT({
        sub: RECRUITER_ID,
        consumer_type: 'recruiter',
        actor_kind: 'user',
        tenant_id: PACT_TENANT_ID,
        // HF-AUTH-1 — server-resolved scopes; the token carries this grant's version.
        authz_version: pactAuthzResolver.grant(PACT_TENANT_ID, RECRUITER_ID, [
          // PC-7b — settings surface (tenant profile/roles/audit/domain/sites).
          'tenant:admin:settings',
          'tenant:admin:profile',
          'tenant:admin:user-manage',
          'audit:read',
          'tenant:admin:domain',
          'tenant:admin:sites',
          // PC-7c — identity-admin (tenant-users directory + management edges + teams).
          'tenant:user:read:directory',
          'tenant:user:read:assignable',
          'org:manage',
          'team:manage',
          'compensation:view:pay',
          'compensation:view:bill',
          'compensation:view:revenue',
          'compensation:view:spread:amount',
          'compensation:view:spread:percent',
          'compensation:view:margin:percent',
        ]),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);

      // PC-7c — tenant-user lifecycle backends (deterministic; controllers + DB stay
      // live-verified). Cognito adminCreateUser returns a fixed sub; disable/enable/delete are
      // void. audit-gate pins the gated-ON shapes (isFinancialsAuditEnabled → true). MAILER_PORT
      // (string token) send returns a fixed message_id. Same values as verify-api.ts used.
      const mockTenantCognito = {
        adminCreateUser: async () => ({
          cognito_sub: '00000000-0000-7000-8000-c09000000001',
        }),
        adminDeleteUser: async () => undefined,
        adminDisableUser: async () => undefined,
        adminEnableUser: async () => undefined,
      };
      const mockAuditFinancialsGate = {
        isFinancialsAuditEnabled: async () => true,
      };
      const mockMailer = {
        send: async () => ({ message_id: 'pact-mock-message-id' }),
      };
      // Phase 3b — nothing reaches Microsoft or Secrets Manager: the Graph token endpoint answers a
      // fixed app-only token, and the "Aramo" app credential is a key generated for this run.
      const mockMicrosoftFetch = async (url: string) => ({
        ok: url.startsWith('https://login.microsoftonline.com/'),
        status: url.startsWith('https://login.microsoftonline.com/') ? 200 : 599,
        json: async () => ({ access_token: 'eyJ0eXAiOiJKV1QifQ.pact.token', expires_in: 3600, token_type: 'Bearer' }),
      });
      const testKey = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
      const mockMicrosoftCredential = {
        get: async () => ({ private_key_pem: testKey, x5t: Buffer.from('ab'.repeat(20), 'hex').toString('base64url') }),
      };

      // D-8 / PO ruling H1 — auth-service's sign-in link operations (its own contract, verified by verify.ts):
      // fixed answers, nothing leaves the process.
      const fakeSignInLinks: PrivacySignInLinks = {
        removeForUser: async (q) => ({ user_id: q.user_id, external_identities: 1, external_identity_idps: 1, pending_links: 0 }),
        facts: async (q) => ({ user_id: q.user_id, cognito_sub: 'pact-cognito-sub', links: 1, shared_identity_users: 0 }),
      };
      // D-7(b) S4b part 2 — auth-service's link writes for operator-created accounts and its federated
      // email-proof evidence (its own contracts, verified by verify.ts): fixed answers. The verified-email
      // lookup's evidence names the directory owner for its own email (PO ruling 2026-12-15).
      const fakePlatformUserSignInLinks: PlatformUserSignInLinks = {
        createLink: async (q) => ({ user_id: q.user_id, outcome: 'linked' }),
        removeForUser: async (q) => ({ user_id: q.user_id, external_identities: 1, external_identity_idps: 0, pending_links: 0 }),
      };
      const fakeVerifiedEmailSignInLinks: VerifiedEmailSignInLinks = {
        emailMatches: async (q) => ({ user_ids: q.email.trim().toLowerCase() === 'ada.directory@astre.example' ? q.user_ids.filter((u) => u === DIR_OWNER_ID) : [] }),
      };

      module = await withOrgCommerceFake(
        Test.createTestingModule({
          imports: [AppModule],
        }),
      )
        .overrideProvider(PRIVACY_SIGN_IN_LINKS)
        .useValue(fakeSignInLinks)
        .overrideProvider(PLATFORM_USER_SIGN_IN_LINKS)
        .useValue(fakePlatformUserSignInLinks)
        .overrideProvider(VERIFIED_EMAIL_SIGN_IN_LINKS)
        .useValue(fakeVerifiedEmailSignInLinks)
        .overrideProvider(TENANT_COGNITO_PORT)
        .useValue(mockTenantCognito)
        .overrideProvider(AUDIT_FINANCIALS_GATE)
        .useValue(mockAuditFinancialsGate)
        .overrideProvider('MAILER_PORT')
        .useValue(mockMailer)
        .overrideProvider(ORG_MICROSOFT_FETCH)
        .useValue(mockMicrosoftFetch)
        .overrideProvider(ORG_MICROSOFT_APP_CREDENTIAL_SOURCE)
        .useValue(mockMicrosoftCredential)
        // HF-AUTH-1 — bind the version-keyed configurable resolver (MODE A).
        .overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER)
        .useValue(pactAuthzResolver)
        .compile();

      app = module.createNestApplication();
      // Mirror apps/org-service/src/main.ts: cookieParser() before ValidationPipe so
      // JwtAuthGuard sees request.cookies and class-validator runs with the production
      // whitelist + transform settings.
      app.use(cookieParser());
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
        }),
      );
      await app.init();
      const server = await app.listen(0);
      const address = server.address() as AddressInfo;
      port = address.port;
    }, 180_000);

    afterAll(async () => {
      await app?.close();
      await container?.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }, 60_000);

    // State handlers for ats-web-aramo-org-service.json (moved from verify-api.ts).
    const stateHandlers: Record<string, () => Promise<void>> = {
      // The two states interactions in both pacts use (shared module).
      ...orgAdminSharedStateHandlers({ withClient, resetAllRows }),

      // ===============================================================
      // Phase 3b R-4 — sign-org-token (sign-service → POST /internal/org/microsoft/token).
      // ===============================================================
      'an organization has a connected Microsoft 365 with Sign enabled': async () => {
        await withClient(async (c) => {
          await resetOrgIntegration(c);
          await seedMicrosoftConnection(c, SOT_CONNECTED, true);
        });
      },
      'an organization has a connected Microsoft 365 with Sign not enabled': async () => {
        await withClient(async (c) => {
          await resetOrgIntegration(c);
          await seedMicrosoftConnection(c, SOT_SIGN_OFF, false);
        });
      },
      'an organization has no Microsoft 365 connection': async () => {
        await withClient((c) => resetOrgIntegration(c));
      },

      // ===============================================================
      // Phase 3 Amendment A2-2 — sign-org-microsoft-connection (sign-service → GET
      // /internal/org/microsoft/connection). 'Sign not enabled' and 'no connection' are shared above.
      // ===============================================================
      'an organization has a connected Microsoft 365 with two granted SharePoint sites': async () => {
        await withClient(async (c) => {
          await resetOrgIntegration(c);
          const id = await seedMicrosoftConnection(c, SOC_CONNECTED_WITH_SITES, true);
          await seedGrantedSite(c, id, {
            siteId: 'contoso.sharepoint.com,11111111-1111-4111-8111-111111111111,22222222-2222-4222-8222-222222222222',
            url: 'https://contoso.sharepoint.com/sites/legal',
            name: 'Legal',
            grantedAt: '2026-12-14T10:00:00.000Z',
          });
          await seedGrantedSite(c, id, {
            siteId: 'contoso.sharepoint.com,33333333-3333-4333-8333-333333333333,44444444-4444-4444-8444-444444444444',
            url: 'https://contoso.sharepoint.com/sites/hr',
            name: 'HR',
            grantedAt: '2026-12-14T11:00:00.000Z',
          });
        });
      },
      'an organization has a revoked Microsoft 365 connection': async () => {
        await withClient(async (c) => {
          await resetOrgIntegration(c);
          await seedMicrosoftConnection(c, SOC_REVOKED, true, 'REVOKED');
        });
      },

      // ===============================================================
      // Documents-Service Amendment A1-3 — ats-org-branding + documents-org-branding
      // (GET /internal/org/tenants/branding, aramo-org-s2s-v2).
      // ===============================================================
      // The organization is ACTIVE: platform-admin's tenant suspension (POST /internal/org/tenants/lifecycle)
      // moves it ACTIVE → SUSPENDED; every other interaction of this state matches the status by pattern.
      'an organization with branding and an owner exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await c.query(
            `UPDATE identity."Tenant"
                SET display_name = 'Astre', legal_name = 'Astre Consulting Services Inc.',
                    logo_url = 'https://cdn.astre.example/logo.png', address_line1 = '1 Main St',
                    address_line2 = NULL, city = 'Iselin', state_province = 'NJ', postal_code = '08830',
                    country_code = 'US', status = 'ACTIVE'
              WHERE id = $1`,
            [PACT_TENANT_ID],
          );
          await seedAtsWebUser(c, { id: BRANDING_OWNER_ID, email: 'ada.owner@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebMembership(c, { id: BRANDING_OWNER_MEMBERSHIP_ID, userId: BRANDING_OWNER_ID });
          await c.query(
            `INSERT INTO identity."Role" (id, key, is_active, updated_at) VALUES ($1, 'tenant_owner', true, NOW())
             ON CONFLICT (key) DO UPDATE SET is_active = true`,
            [TENANT_OWNER_ROLE_ID],
          );
          const role = await c.query<{ id: string }>(`SELECT id::text FROM identity."Role" WHERE key = 'tenant_owner'`);
          await seedAtsWebMembershipRole(c, { id: BRANDING_OWNER_ROLE_LINK_ID, membershipId: BRANDING_OWNER_MEMBERSHIP_ID, roleId: role.rows[0]?.id ?? TENANT_OWNER_ROLE_ID });
        });
      },
      'no organization exists for the tenant': async () => {
        await withClient((c) => resetAllRows(c));
      },
      // Documents Amendment A3 (LOCKED) A3-9 / D-8 — the user display-name (ats-org-branding,
      // sign-org-branding), tenant-status and audit-event (documents-org-branding) operations reuse the
      // two states above ('an organization with branding and an owner exists' seeds the owner
      // BRANDING_OWNER_ID 'Ada Lovelace' and the tenant the audit event is written for); a display-name
      // read for a user that is not on record starts from the empty floor.
      'no user is on record': async () => {
        await withClient((c) => resetAllRows(c));
      },

      // ===============================================================
      // D-7(b) (LOCKED) R-1 — org-effective-authorization (auth-service, sign-service)
      // (POST /internal/org/authorization/effective, aramo-org-s2s-v2).
      // ===============================================================
      'a tenant user holds a role with a recruiter scope': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await c.query('DELETE FROM identity."AuthorizationVersion"');
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: AUTHZ_HOLDER_ID, email: 'authz.holder@astre.example' });
          await seedAtsWebMembership(c, { id: AUTHZ_MEMBERSHIP_ID, userId: AUTHZ_HOLDER_ID });
          await seedAtsWebRole(c, { id: AUTHZ_ROLE_ID, key: 'pact_authz_recruiter' });
          await c.query(`INSERT INTO identity."Scope" (id, key) VALUES ($1, 'requisition:read') ON CONFLICT (key) DO NOTHING`, [AUTHZ_SCOPE_ID]);
          await c.query(
            `INSERT INTO identity."RoleScope" (id, role_id, scope_id)
             SELECT gen_random_uuid(), $1, s.id FROM identity."Scope" s WHERE s.key = 'requisition:read'
             ON CONFLICT (role_id, scope_id) DO NOTHING`,
            [AUTHZ_ROLE_ID],
          );
          await seedAtsWebMembershipRole(c, { id: '00000000-0000-7000-8000-0a2e00000041', membershipId: AUTHZ_MEMBERSHIP_ID, roleId: AUTHZ_ROLE_ID });
        });
      },
      'a tenant user whose authorization revision moved on': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await c.query('DELETE FROM identity."AuthorizationVersion"');
          await c.query(
            `INSERT INTO identity."AuthorizationVersion" (id, tenant_id, principal_id, version, updated_at)
             VALUES ('00000000-0000-7000-8000-0a2e00000051', $1, $2, 2, now())`,
            [PACT_TENANT_ID, AUTHZ_MOVED_ID],
          );
        });
      },
      'no authorization is on record for the principal': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await c.query('DELETE FROM identity."AuthorizationVersion" WHERE principal_id = $1', [AUTHZ_UNRECORDED_ID]);
        });
      },

      // ===============================================================
      // D-7(b) (LOCKED) R-3 / S2 — org-identity-reads (ats-service, sign-service, documents-service,
      // platform-admin). One organization: an owner (tenant_owner) managing a report, both on one team.
      // ===============================================================
      'an organization directory with an owner, a report and a team exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await c.query(
            `UPDATE identity."Tenant"
                SET display_name = 'Astre', legal_name = 'Astre Consulting Services Inc.', slug = 'astre-pact',
                    address_line1 = '1 Main St', address_line2 = NULL, city = 'Iselin', state_province = 'NJ',
                    postal_code = '08830', country_code = 'US', primary_contact_email = 'ops@astre.example'
              WHERE id = $1`,
            [PACT_TENANT_ID],
          );
          await seedAtsWebUser(c, { id: DIR_OWNER_ID, email: 'ada.directory@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebUser(c, { id: DIR_REPORT_ID, email: 'grace.directory@astre.example', displayName: 'Grace Hopper' });
          await seedAtsWebMembership(c, { id: DIR_OWNER_MEMBERSHIP_ID, userId: DIR_OWNER_ID });
          await seedAtsWebMembership(c, { id: DIR_REPORT_MEMBERSHIP_ID, userId: DIR_REPORT_ID });
          await c.query(
            `INSERT INTO identity."Role" (id, key, is_active, updated_at) VALUES ($1, 'tenant_owner', true, NOW())
             ON CONFLICT (key) DO UPDATE SET is_active = true`,
            [TENANT_OWNER_ROLE_ID],
          );
          const role = await c.query<{ id: string }>(`SELECT id::text FROM identity."Role" WHERE key = 'tenant_owner'`);
          await seedAtsWebMembershipRole(c, { id: DIR_OWNER_ROLE_LINK_ID, membershipId: DIR_OWNER_MEMBERSHIP_ID, roleId: role.rows[0]?.id ?? TENANT_OWNER_ROLE_ID });
          await seedAtsWebIdentityTeam(c, { id: DIR_TEAM_ID, name: 'Alpha Pod', ownerUserId: DIR_OWNER_ID });
          await seedAtsWebTeamMembership(c, { id: DIR_TEAM_OWNER_MEMBER_ID, teamId: DIR_TEAM_ID, userId: DIR_OWNER_ID });
          await seedAtsWebTeamMembership(c, { id: DIR_TEAM_REPORT_MEMBER_ID, teamId: DIR_TEAM_ID, userId: DIR_REPORT_ID });
          await seedAtsWebManagementEdge(c, { id: DIR_EDGE_ID, managerUserId: DIR_OWNER_ID, reportUserId: DIR_REPORT_ID });
          // Exactly core + sign granted (the baseline 'ats' grant is withdrawn here and restored by the next
          // resetAllRows). Kept from the retired tenants/capabilities interaction (COMMERCE-OWNER-1 F-7) so the
          // state's other interactions see the tenant unchanged.
          await commerceOwnerStates(c).withdrawCapability(PACT_TENANT_ID, 'ats');
          await commerceOwnerStates(c).grantCapabilities(PACT_TENANT_ID, ['core', 'sign']);
        });
      },

      // ===============================================================
      // D-7(b) (LOCKED) R-4 / S3a — org-identity-commands (sign-service). ats-service's audit-event
      // write reuses 'an organization with branding and an owner exists'.
      // ===============================================================
      'a Sign organization admin who may become its owner exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: CMD_ADMIN_ID, email: 'ada.command@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebMembership(c, { id: CMD_ADMIN_MEMBERSHIP_ID, userId: CMD_ADMIN_ID });
          await c.query(
            `INSERT INTO identity."Role" (id, key, is_active, updated_at) VALUES ($1, 'tenant_admin', true, NOW())
             ON CONFLICT (key) DO UPDATE SET is_active = true`,
            [CMD_TENANT_ADMIN_ROLE_ID],
          );
          await c.query(
            `INSERT INTO identity."Role" (id, key, is_active, updated_at) VALUES ($1, 'tenant_owner', true, NOW())
             ON CONFLICT (key) DO UPDATE SET is_active = true`,
            [TENANT_OWNER_ROLE_ID],
          );
          const admin = await c.query<{ id: string }>(`SELECT id::text FROM identity."Role" WHERE key = 'tenant_admin'`);
          await seedAtsWebMembershipRole(c, { id: CMD_ADMIN_ROLE_LINK_ID, membershipId: CMD_ADMIN_MEMBERSHIP_ID, roleId: admin.rows[0]?.id ?? CMD_TENANT_ADMIN_ROLE_ID });
        });
      },
      // D-7(b) sign-service unwire — POST tenants/billing-region/lock (caller sign). resetAllRows truncates
      // identity."Tenant" CASCADE, so the organization starts with no TenantBillingRegionPolicy row.
      'an organization with no billing-region hold exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
        });
      },
      'a Sign custom-role manager exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await c.query('DELETE FROM identity."AuthorizationVersion" WHERE principal_id = $1', [CMD_MANAGER_ID]);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: CMD_MANAGER_ID, email: 'grace.command@astre.example', displayName: 'Grace Hopper' });
          await seedAtsWebMembership(c, { id: CMD_MANAGER_MEMBERSHIP_ID, userId: CMD_MANAGER_ID });
          // The manager's Sign scopes at the version on record (org-service resolves them; the body never carries them).
          const version = pactAuthzResolver.grant(PACT_TENANT_ID, CMD_MANAGER_ID, ['sign:member:manage', 'sign:envelope:read']);
          await c.query(
            `INSERT INTO identity."AuthorizationVersion" (id, tenant_id, principal_id, version, updated_at)
             VALUES ('00000000-0000-7000-8000-0c0d00000051', $1, $2, $3, now())`,
            [PACT_TENANT_ID, CMD_MANAGER_ID, version],
          );
        });
      },

      // ===============================================================
      // D-7(b) (LOCKED) R-2 / S4 — org-sign-in (auth-service). A PROVISIONED tenant at slug pact-sign-in
      // pinned to google; its owner (tenant_owner) and a member with no role (no scopes), whose
      // AuthorizationVersion is 3.
      // ===============================================================
      'an organization with a PROVISIONED tenant, its owner and a member exists for sign-in': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await c.query('DELETE FROM identity."AuthorizationVersion" WHERE principal_id = $1', [SIGN_IN_MEMBER_ID]);
          await seedAtsWebTenant(c);
          await c.query(`UPDATE identity."Tenant" SET slug = 'pact-sign-in', status = 'PROVISIONED', identity_provider = 'google', kind = 'BUSINESS' WHERE id = $1`, [PACT_TENANT_ID]);
          await seedAtsWebUser(c, { id: SIGN_IN_OWNER_ID, email: 'owner.sign-in@astre.example', displayName: 'Owner Sign-In' });
          await seedAtsWebUser(c, { id: SIGN_IN_MEMBER_ID, email: 'member.sign-in@astre.example', displayName: 'Member Sign-In' });
          await seedAtsWebMembership(c, { id: SIGN_IN_OWNER_MEMBERSHIP_ID, userId: SIGN_IN_OWNER_ID });
          await seedAtsWebMembership(c, { id: SIGN_IN_MEMBER_MEMBERSHIP_ID, userId: SIGN_IN_MEMBER_ID });
          await c.query(
            `INSERT INTO identity."Role" (id, key, is_active, updated_at) VALUES ($1, 'tenant_owner', true, NOW())
             ON CONFLICT (key) DO UPDATE SET is_active = true`,
            [TENANT_OWNER_ROLE_ID],
          );
          const ownerRole = await c.query<{ id: string }>(`SELECT id::text FROM identity."Role" WHERE key = 'tenant_owner'`);
          await seedAtsWebMembershipRole(c, { id: SIGN_IN_OWNER_ROLE_LINK_ID, membershipId: SIGN_IN_OWNER_MEMBERSHIP_ID, roleId: ownerRole.rows[0]?.id ?? TENANT_OWNER_ROLE_ID });
          await c.query(
            `INSERT INTO identity."AuthorizationVersion" (id, tenant_id, principal_id, version, updated_at)
             VALUES ('00000000-0000-7000-8000-05190000e031', $1, $2, 3, now())`,
            [PACT_TENANT_ID, SIGN_IN_MEMBER_ID],
          );
        });
      },

      // ===============================================================
      // D-7(b) (LOCKED) R-6 / S5 — org-sign-retention (sign-service). The pact tenant under legal hold, with a
      // member whose account and membership were deactivated on 2026-01-01 (the tenant stays ACTIVE).
      // ===============================================================
      'a tenant under legal hold with a deactivated member exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await c.query(`UPDATE identity."Tenant" SET legal_hold = true WHERE id = $1`, [PACT_TENANT_ID]);
          await seedAtsWebUser(c, { id: SIGN_RETENTION_MEMBER_ID, email: 'grace.retention@astre.example', displayName: 'Grace Hopper' });
          await seedAtsWebMembership(c, { id: SIGN_RETENTION_MEMBERSHIP_ID, userId: SIGN_RETENTION_MEMBER_ID });
          await c.query(`UPDATE identity."User" SET is_active = false, deactivated_at = '2026-01-01T00:00:00Z' WHERE id = $1`, [SIGN_RETENTION_MEMBER_ID]);
          await c.query(`UPDATE identity."UserTenantMembership" SET is_active = false, deactivated_at = '2026-01-01T00:00:00Z' WHERE id = $1`, [SIGN_RETENTION_MEMBERSHIP_ID]);
        });
      },

      // ===============================================================
      // PC-7b — settings surface (tenant profile/roles/audit/domain/sites).
      // @RequireCapability('core') + tenant:admin:* scopes.
      // ===============================================================
      'an ats-web admin and an allowed domain exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c, { allowedDomain: 'astre.example' });
        });
      },
      'an ats-web admin and audit events exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebIdentityAuditEvent(c, {
            id: '00000000-0000-7000-8000-a0d100000001',
            eventType: 'tenant.setting.updated',
            subjectId: '00000000-0000-7000-8000-000000000abc',
            createdAt: '2026-05-01T00:00:00.000Z',
          });
          await seedAtsWebIdentityAuditEvent(c, {
            id: '00000000-0000-7000-8000-a0d100000002',
            eventType: 'tenant.site.created',
            subjectId: ATSW_SITE_ID,
            createdAt: '2026-05-02T00:00:00.000Z',
          });
        });
      },
      'an ats-web admin and a site exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebSite(c, { id: ATSW_SITE_ID, name: 'Headquarters' });
        });
      },
      'an ats-web admin and an inactive site exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebSite(c, {
            id: ATSW_SITE_INACTIVE_ID,
            name: 'Closed Office',
            isActive: false,
          });
        });
      },
      'an ats-web admin and a site with a child exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebSite(c, { id: ATSW_SITE_ID, name: 'Headquarters' });
          await seedAtsWebSite(c, {
            id: ATSW_SITE_CHILD_ID,
            name: 'West Wing',
            parentSiteId: ATSW_SITE_ID,
          });
        });
      },

      // ===============================================================
      // PC-7c — identity-admin (tenant-users / teams / management-edges).
      // ===============================================================
      'an ats-web admin can invite a tenant user': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebRole(c, { id: ATSW_ROLE_ID, key: 'recruiter' });
        });
      },
      // IC-1 PR-1 (Amendment A1 §4) — the invited email already belongs to a
      // User whose single membership is in a DIFFERENT tenant. The provider
      // must refuse with the governed 409 EMAIL_UNAVAILABLE (details {}).
      'an ats-web admin and a user owned by another tenant exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebRole(c, { id: ATSW_ROLE_ID, key: 'recruiter' });
          await c.query(
            `INSERT INTO identity."Tenant" (id, name, updated_at)
             VALUES ($1,'Other Co',NOW()) ON CONFLICT (id) DO NOTHING`,
            [ATSW_OTHER_TENANT_ID],
          );
          await seedAtsWebUser(c, {
            id: ATSW_USER_B,
            email: 'owned.elsewhere@other.example',
            displayName: 'Owned Elsewhere',
            tenantId: ATSW_OTHER_TENANT_ID,
          });
          await c.query(
            `INSERT INTO identity."UserTenantMembership"
               (id, user_id, tenant_id, is_active, invite_status, updated_at)
             VALUES ($1,$2,$3,true,'ACTIVE',NOW()) ON CONFLICT (id) DO NOTHING`,
            ['00000000-0000-7000-8000-33b000000002', ATSW_USER_B, ATSW_OTHER_TENANT_ID],
          );
        });
      },
      'an ats-web admin and an inactive tenant user exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebMembership(c, { id: ATSW_MEMBERSHIP_ID, userId: ATSW_USER_A, isActive: false });
        });
      },
      'an ats-web admin and a pending-invite tenant user exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebMembership(c, {
            id: ATSW_MEMBERSHIP_ID,
            userId: ATSW_USER_A,
            isActive: true,
            inviteStatus: 'INVITED',
          });
          await seedAtsWebInvitation(c, {
            id: '00000000-0000-7000-8000-19f100000001',
            userId: ATSW_USER_A,
            membershipId: ATSW_MEMBERSHIP_ID,
            tokenHash: 'pact-invite-token-hash-pending',
          });
        });
      },
      'an ats-web admin and a failed-invite tenant user exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebMembership(c, {
            id: ATSW_MEMBERSHIP_ID,
            userId: ATSW_USER_A,
            isActive: true,
            inviteStatus: 'FAILED',
          });
          await seedAtsWebInvitation(c, {
            id: '00000000-0000-7000-8000-19f100000002',
            userId: ATSW_USER_A,
            membershipId: ATSW_MEMBERSHIP_ID,
            tokenHash: 'pact-invite-token-hash-failed',
          });
        });
      },
      'an ats-web admin and two users exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebUser(c, { id: ATSW_USER_B, email: 'grace@astre.example', displayName: 'Grace Hopper' });
        });
      },
      'an ats-web admin and a management edge exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebUser(c, { id: ATSW_USER_B, email: 'grace@astre.example', displayName: 'Grace Hopper' });
          await seedAtsWebManagementEdge(c, { id: ATSW_EDGE_ID, managerUserId: ATSW_USER_A, reportUserId: ATSW_USER_B });
        });
      },
      'an ats-web admin and a team exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebUser(c, { id: ATSW_USER_B, email: 'grace@astre.example', displayName: 'Grace Hopper' });
          await seedAtsWebIdentityTeam(c, { id: ATSW_ITEAM_ID, name: 'Alpha Pod', ownerUserId: ATSW_USER_A });
        });
      },
      'an ats-web admin and a team with a member exist': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'ada@astre.example', displayName: 'Ada Lovelace' });
          await seedAtsWebUser(c, { id: ATSW_USER_B, email: 'grace@astre.example', displayName: 'Grace Hopper' });
          await seedAtsWebIdentityTeam(c, { id: ATSW_ITEAM_ID, name: 'Alpha Pod', ownerUserId: ATSW_USER_A });
          await seedAtsWebTeamMembership(c, { id: ATSW_TMEMBER_ID, teamId: ATSW_ITEAM_ID, userId: ATSW_USER_B });
        });
      },

      // ===============================================================
      // PC-7d — POST /v1/invitations/accept: PUBLIC (no guard, no cookie).
      // ===============================================================

      // Invitation-accept happy — a pending INVITED membership + an unconsumed
      // invitation whose token_hash = sha256(the consumer's raw token).base64url.
      'an ats-web pending invitation with a known token exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'newhire@astre.example', displayName: 'New Hire' });
          await seedAtsWebMembership(c, {
            id: ATSW_MEMBERSHIP_ID,
            userId: ATSW_USER_A,
            isActive: true,
            inviteStatus: 'INVITED',
          });
          const { createHash } =
            require('node:crypto') as typeof import('node:crypto');
          await seedAtsWebInvitation(c, {
            id: '00000000-0000-7000-8000-19f100000010',
            userId: ATSW_USER_A,
            membershipId: ATSW_MEMBERSHIP_ID,
            tokenHash: createHash('sha256').update('pact-accept-raw-token').digest('base64url'),
          });
        });
      },

      // Invitation-accept invalid — an empty Invitation table: any token misses
      // the hash lookup → 400 VALIDATION_ERROR details.reason = 'invalid_token'.
      'no ats-web invitation matches the token': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
        });
      },

      // Invitation-accept expired — an unconsumed invitation past expires_at →
      // 400 VALIDATION_ERROR details.reason = 'expired'.
      'an ats-web expired invitation with a known token exists': async () => {
        await withClient(async (c) => {
          await resetAllRows(c);
          await seedAtsWebTenant(c);
          await seedAtsWebUser(c, { id: ATSW_USER_A, email: 'newhire@astre.example', displayName: 'New Hire' });
          await seedAtsWebMembership(c, {
            id: ATSW_MEMBERSHIP_ID,
            userId: ATSW_USER_A,
            isActive: true,
            inviteStatus: 'INVITED',
          });
          const { createHash } =
            require('node:crypto') as typeof import('node:crypto');
          await seedAtsWebInvitation(c, {
            id: '00000000-0000-7000-8000-19f100000011',
            userId: ATSW_USER_A,
            membershipId: ATSW_MEMBERSHIP_ID,
            tokenHash: createHash('sha256').update('pact-expired-raw-token').digest('base64url'),
            expired: true,
          });
        });
      },

      // ===============================================================
      // D-7(b) (LOCKED) D-8 + PO ruling H1 / S3b — org-privacy-requests (sign-service, platform-admin).
      // ===============================================================
      'a Personal account holder exists for privacy requests': async () => {
        await withClient((c) => seedPrivacyHolder(c, true));
      },
      'a received privacy request of the account holder exists': async () => {
        await withClient(async (c) => {
          await seedPrivacyHolder(c, true);
          await seedPrivacyRequest(c, PRV_RECEIVED_ID, 'PR-0000-0000-0001', 'RECEIVED');
        });
      },
      'an executing Sign deletion of the account holder exists': async () => {
        await withClient(async (c) => {
          await seedPrivacyHolder(c, true);
          await seedPrivacyRequest(c, PRV_EXECUTING_ID, 'PR-0000-0000-0002', 'EXECUTING');
        });
      },
      'an executing Sign deletion whose Sign data is deleted exists': async () => {
        await withClient(async (c) => {
          await seedPrivacyHolder(c, true);
          await seedPrivacyRequest(c, PRV_EXECUTING_ID, 'PR-0000-0000-0002', 'EXECUTING');
          await recordSignDataDeleted(c, PRV_EXECUTING_ID);
        });
      },
      'a deactivated account holder whose Sign deletion is executing exists': async () => {
        await withClient(async (c) => {
          await seedPrivacyHolder(c, false);
          await seedPrivacyRequest(c, PRV_EXECUTING_ID, 'PR-0000-0000-0002', 'EXECUTING');
          await recordSignDataDeleted(c, PRV_EXECUTING_ID);
        });
      },
      'a privacy request with a recorded history exists': async () => {
        await withClient(async (c) => {
          await c.query(
            `INSERT INTO identity."PrivacyRequest" (id, reference, product, request_type, subject_kind, channel, status, due_at, updated_at)
             VALUES ($1, 'PR-0000-0000-0003', 'SIGN', 'ACCESS', 'GUEST_SIGNER', 'OPERATOR', 'RECEIVED', NOW() + INTERVAL '30 days', NOW())
             ON CONFLICT (id) DO NOTHING`,
            [PRV_HISTORY_ID],
          );
          await c.query(
            `INSERT INTO identity."PrivacyRequestEvent" (id, request_id, event_type, from_status, to_status, actor_type, actor_id, payload)
             VALUES ($1, $2, 'STATUS_CHANGED', NULL, 'RECEIVED', 'SYSTEM', NULL, '{}') ON CONFLICT (id) DO NOTHING`,
            [PRV_HISTORY_EVENT_ID, PRV_HISTORY_ID],
          );
        });
      },
    };

    // Request filter — the verify-api.ts ats-web branch: rewrite the literal fake access cookie
    // ats-web ships (`Cookie: aramo_access_token=eyJfake.access.token`) to the production-issuer
    // JWT. Interactions with NO Cookie header (the PUBLIC invitation accept) pass through.
    async function requestFilter(
      req: { headers: Record<string, string | string[] | undefined> },
      _res: unknown,
      next: () => void,
    ): Promise<void> {
      // Inc-3 PR-3.7 — runs AFTER the state handler's own seeds: backfills an ACTIVE tenant
      // ONLY when the interaction seeded none, so the TenantWriteFreezeInterceptor never
      // fails a mutation closed on a missing tenant.
      try {
        await withClient((client) => backfillActiveTenant(client));
      } catch {
        // best-effort; a read interaction that never touches identity.Tenant is
        // unaffected either way.
      }
      // Phase 3b R-4 / Amendment A2-1 — the recorded aramo-org-s2s-v2 signature is dynamic: re-sign
      // caller + method + path + query (body_sha256 stays the recorded, deterministic digest) with the
      // TEST-ONLY key of the caller the interaction declares (pinned by the consumer), then the STRICT
      // production OrgS2sRequestGuard (route caller list included) and the digest check verify it
      // unchanged. An undeclared or unknown caller is left as recorded (the guard refuses it).
      const r = req as unknown as { method: string; url: string };
      const declared = req.headers[ORG_S2S_CALLER_HEADER];
      if (req.headers[ORG_S2S_SIGNATURE_HEADER] !== undefined && typeof declared === 'string' && (PACT_ORG_S2S_PRODUCT_CALLERS as readonly string[]).includes(declared)) {
        const resigned = signOrgServiceRequest({
          method: r.method,
          url: `http://pact-provider${r.url}`,
          caller: declared as OrgS2sProductCaller,
          secret: PACT_ORG_S2S_KEYS[declared as OrgS2sProductCaller],
          nowSec: Math.floor(Date.now() / 1000),
        });
        req.headers[ORG_S2S_TIMESTAMP_HEADER] = resigned[ORG_S2S_TIMESTAMP_HEADER];
        req.headers[ORG_S2S_SIGNATURE_HEADER] = resigned[ORG_S2S_SIGNATURE_HEADER];
      }
      const cookieHeader = req.headers['cookie'] ?? req.headers['Cookie'];
      if (
        typeof cookieHeader === 'string' &&
        cookieHeader.includes('aramo_access_token=')
      ) {
        req.headers['cookie'] = `aramo_access_token=${accessJwt}`;
      }
      next();
    }

    it(
      'verifies all interactions from the 6 aramo-org-service pacts (ats-web, sign-service: sign-org-token + sign-org-branding + sign-org-microsoft-connection + org-effective-authorization + org-identity-reads, ats-service: ats-org-branding + org-identity-reads, documents-service: documents-org-branding + org-identity-reads, auth-service: org-effective-authorization, platform-admin: org-identity-reads + org-privacy-requests; sign-service also org-privacy-requests)',
      async () => {
        const verifier = new Verifier({
          providerBaseUrl: `http://127.0.0.1:${port}`,
          pactUrls: [ATS_WEB_ORG_PACT, SIGN_ORG_TOKEN_PACT, ATS_ORG_BRANDING_PACT, DOCUMENTS_ORG_BRANDING_PACT, AUTH_SERVICE_ORG_PACT, PLATFORM_ADMIN_ORG_PACT, COMMERCE_ORG_PACT],
          stateHandlers,
          requestFilter: requestFilter as never,
          logLevel: 'warn',
        });
        await verifier.verifyProvider();
      },
      600_000,
    );
  },
);

// Aramo-Sign-Mobile-Amendment-M-A11 §5 + Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-5 (a) —
// the `sign-mobile` consumer (the native Personal signup: terms, terms text, start with client android / ios,
// verify-email, complete with key/version/sha256 acceptances; pact/pacts/sign-mobile-aramo-org-service.json).
// It moved from verify-platform-admin.ts with the signup, unchanged. Its OWN boot of org-service's AppModule:
// the signup writes the personal signup tables, the risk state, the entitlements and the legal acceptances, so
// it needs the FULL identity chain + the subscription chain — applySignupTestSchema, the ONE signup schema the
// gated signup specs use — while the boot above keeps its curated organization footprint untouched.
// Replaced ports (test doubles bound in this harness only): the native integrity verifier (PactNativeIntegrity;
// production binds the Google / Apple decoders, libs/identity native-integrity.spec.ts asserts them), the
// Personal risk state (Sign's, InMemoryPersonalSignupRiskState), the
// signup store's sign-in link count (in-process — no auth-service here; auth-service's facts route is its own
// contract, verify.ts), and the backends the boot above also replaces. Signup mode is `open` while it runs.
// Provider states seed signup rows through PersonalSignupRepository (the production writer) and re-key them to
// the consumer's fixed signup_id; each run uses a fresh personal address.
const SIGN_MOBILE_PACT_FILE = resolve(ROOT, 'pact/pacts/sign-mobile-aramo-org-service.json');
// MUST match pact/consumers/sign-mobile/src/personal-signup.consumer.test.ts.
const SIGNUP_CODE = '246810';

/**
 * M-A11 — the native integrity verifier's test double (this harness only). It never decodes
 * anything: a non-empty token answers the verdict the provider state set. Apple Go-Live R-9 —
 * it stands in for both platforms; an ios pass reports a fresh App Attest key id, so the
 * UNIQUE replay column is written on every run without colliding across runs.
 */
class PactNativeIntegrity implements NativeIntegrityCheck {
  verdict: NativeIntegrityResult['verdict'] = 'pass';
  async verify(input: { platform?: 'android' | 'ios'; token: string | null }): Promise<NativeIntegrityResult> {
    if (input.token === null || input.token === '') return { verdict: 'fail', reason: 'token_missing' };
    if (this.verdict === 'pass') {
      return input.platform === 'ios' ? { verdict: 'pass', reason: 'ok', attest_key_id: randomBytes(32).toString('hex') } : { verdict: 'pass', reason: 'ok' };
    }
    return this.verdict === 'fail' ? { verdict: 'fail', reason: 'app_not_recognized' } : { verdict: 'unavailable', reason: 'decode_unavailable' };
  }
}

describe.skipIf(process.env['ARAMO_RUN_PACT_PROVIDER'] !== '1')(
  'pact provider verification — aramo-org-service signup (sign-mobile)',
  () => {
    let container: StartedPostgreSqlContainer;
    let app: INestApplication;
    let module: TestingModule;
    let db: Client;
    let baseUrl = '';
    const savedEnv: Partial<Record<string, string | undefined>> = {};
    const nativeIntegrity = new PactNativeIntegrity();

    /**
     * M-A11 — one Personal signup at `stage`, seeded through PersonalSignupRepository and
     * re-keyed to `signup_id` (any earlier row with that id is replaced). A fresh personal
     * address each time, so `complete` provisions a new account on every run.
     */
    async function personalSignup(params: unknown, stage: 'email_code' | 'phone_code' | 'email_verified'): Promise<{ signup_id: string }> {
      const given = (params as { signup_id?: unknown } | undefined)?.signup_id;
      const signup_id = typeof given === 'string' ? given : randomUUID();
      const repo = module.get(PersonalSignupRepository, { strict: false });
      const now = new Date();
      const email = `pact.mobile.${randomUUID().slice(0, 8)}@gmail.com`;
      await db.query(`DELETE FROM identity."PersonalSignupRequest" WHERE id = $1`, [signup_id]);
      const created = await repo.create({
        email,
        canonical_email: canonicalEmailForDuplicates(email),
        display_name: 'Pat Mobile',
        phone_e164: '+14155550123',
        declared_residence: 'US',
        ip: null,
        ip_country: null,
        phone_region: 'US',
        network_kind: 'unknown',
        geo_evidence: unknownGeoEvidence(now),
        risk_points: 0,
        risk_signals: [],
        decision: stage === 'phone_code' ? 'step_up' : 'allow',
        invite_id: null,
        status: 'PENDING',
        now,
      });
      await db.query(`UPDATE identity."PersonalSignupRequest" SET id = $1 WHERE id = $2`, [signup_id, created.id]);
      const expires = new Date(now.getTime() + 10 * 60 * 1000);
      if (stage === 'email_code') {
        await repo.setEmailOtp(signup_id, hashPersonalOtp(signup_id, 'email', SIGNUP_CODE), expires, now);
      } else {
        // complete provisions the owner with tenant_owner (personal-signup.service.ts); the role is seeded by
        // applySignupTestSchema (kept idempotent here, as before).
        await db.query(`INSERT INTO identity."Role" (id, key, updated_at) VALUES ($1, 'tenant_owner', now()) ON CONFLICT DO NOTHING`, [randomUUID()]);
        if (!(await repo.markEmailVerified(signup_id, now))) throw new Error(`pact state: signup ${signup_id} not verified`);
        if (stage === 'phone_code') await repo.setPhoneOtp(signup_id, hashPersonalOtp(signup_id, 'phone', SIGNUP_CODE), expires, now);
      }
      return { signup_id };
    }

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      db = new Client({ connectionString: url });
      await db.connect();
      await applySignupTestSchema(ROOT, { statement: (q) => db.query(q), file: (q) => db.query(q) });

      const kp = await generateKeyPair(ALG);
      const env: Record<string, string | undefined> = {
        DATABASE_URL: url,
        AUTH_AUDIENCE: AUDIENCE,
        AUTH_PUBLIC_KEY: await exportSPKI(kp.publicKey as never),
        MAILER_PROVIDER: 'stub',
        PRIVACY_REQUEST_EMAIL_KEY: randomBytes(32).toString('base64'),
        ORG_MICROSOFT_ENABLED: undefined,
        // Background sweepers off: the verifier exercises the HTTP surface only.
        SIGN_PERSONAL_SIGNUP_PURGE_ENABLED: '0',
        SIGN_PERSONAL_LAPSE_SWEEP_ENABLED: undefined,
        SIGN_PERSONAL_SIGNUP_MODE: 'open',
        // Every interaction comes from the one loopback IP: lift the per-IP thresholds (unit-covered).
        SIGN_PERSONAL_RISK_CONFIG: JSON.stringify({ ip_signups_points_over: 1000, ip_signups_refuse_over: 1000 }),
      };
      for (const [k, v] of Object.entries(env)) {
        savedEnv[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }

      const noSignInLinks: PrivacySignInLinks = {
        removeForUser: async (q) => ({ user_id: q.user_id, external_identities: 0, external_identity_idps: 0, pending_links: 0 }),
        facts: async (q) => ({ user_id: q.user_id, cognito_sub: null, links: 0, shared_identity_users: 0 }),
      };
      module = await withInProcessPersonalSignupSignInLinks(withOrgCommerceFake(Test.createTestingModule({ imports: [AppModule] })))
        .overrideProvider(PRIVACY_SIGN_IN_LINKS)
        .useValue(noSignInLinks)
        .overrideProvider(PLATFORM_USER_SIGN_IN_LINKS)
        .useValue({ createLink: async (q: { user_id: string }) => ({ user_id: q.user_id, outcome: 'linked' as const }), removeForUser: async () => undefined } satisfies PlatformUserSignInLinks)
        .overrideProvider(VERIFIED_EMAIL_SIGN_IN_LINKS)
        .useValue({ emailMatches: async () => ({ user_ids: [] }) } satisfies VerifiedEmailSignInLinks)
        .overrideProvider(TENANT_COGNITO_PORT)
        .useValue({ adminCreateUser: async () => ({ cognito_sub: '00000000-0000-7000-8000-c09000000002' }), adminDeleteUser: async () => undefined, adminDisableUser: async () => undefined, adminEnableUser: async () => undefined })
        .overrideProvider(AUDIT_FINANCIALS_GATE)
        .useValue({ isFinancialsAuditEnabled: async () => true })
        .overrideProvider('MAILER_PORT')
        .useValue({ send: async () => ({ message_id: 'pact-mock-message-id' }) })
        .overrideProvider(NATIVE_INTEGRITY_CHECK)
        .useValue(nativeIntegrity)
        // D-7(b) S4b (R-5) — the tenant's Personal risk state is Sign's (sign-service's /internal/sign/personal-risk/*
        // in production); no sign-service here, so the signup store's port answers from the in-memory stand-in
        // (as apps/org-service's personal-signup spec binds it).
        .overrideProvider(PERSONAL_SIGNUP_RISK_STATE)
        .useValue(new InMemoryPersonalSignupRiskState())
        .compile();
      app = module.createNestApplication();
      // Mirror apps/org-service/src/main.ts: cookieParser() before the ValidationPipe.
      app.use(cookieParser());
      app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
      await app.init();
      const server = await app.listen(0);
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }, 600_000);

    afterAll(async () => {
      await app?.close();
      await db?.end();
      await container?.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }, 60_000);

    it('verifies the sign-mobile → aramo-org-service pact (native Personal signup)', async () => {
      try {
        const verifier = new Verifier({
          provider: 'aramo-org-service',
          providerBaseUrl: baseUrl,
          pactUrls: [SIGN_MOBILE_PACT_FILE],
          logLevel: 'warn',
          stateHandlers: {
            'personal signup is open': async () => {
              nativeIntegrity.verdict = 'pass';
              return undefined;
            },
            'the native integrity check fails': async () => {
              nativeIntegrity.verdict = 'fail';
              return undefined;
            },
            'the native integrity check is unavailable': async () => {
              nativeIntegrity.verdict = 'unavailable';
              return undefined;
            },
            'a personal signup is awaiting its email code': async (params?: unknown) => personalSignup(params, 'email_code'),
            'a personal signup is awaiting its phone code': async (params?: unknown) => personalSignup(params, 'phone_code'),
            'a personal signup has a verified email': async (params?: unknown) => personalSignup(params, 'email_verified'),
          },
        });
        await verifier.verifyProvider();
      } finally {
        nativeIntegrity.verdict = 'pass';
      }
    }, 600_000);
  },
);
