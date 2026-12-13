import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, resolveEntitlementMigrations } from '@aramo/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  exportSPKI,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type KeyObject,
} from 'jose';
import { v7 as uuidv7 } from 'uuid';
import { TENANT_COGNITO_PORT, type TenantCognitoPort } from '@aramo/identity';

import { AppModule } from '../app.module.js';

// HF-AUTH-1 — MODE B. This is the flagship RBAC-DERIVATION proof: it must run the
// REAL identity-backed EffectiveAuthorizationResolver (bound by AppModule) against
// SEEDED RBAC, NOT the ConfigurableTestResolver. The compact token carries only an
// authz_version; the guard resolves the effective scope set server-side from the
// UserTenantMembership→role→scope join. Both principals under test are real:
//   - the recruiter is provisioned through the actual invite saga (its membership,
//     roles, and AuthorizationVersion baseline are written to Postgres), so B1–B4
//     prove the END-TO-END derivation, not a stubbed grant;
//   - the admin (the invite-authorizing principal) is seeded with a real admin
//     membership + role + scopes below, so its setup calls are authorized by the
//     same real resolver, never a bypass.

import { placementCapacityMigrations } from './support/placement-capacity-migrations.js';

// §5 Auth-Hardening Directive 1 — Recruiter login verified (the foundational
// unblock). Baseline: main 9d528f6.
//
// The whole recruiter surface has, until now, only ever been exercised by an
// ADMIN token (which holds every scope). Nobody had proven that a recruiter
// holding ONLY recruiter scopes sees the right surface and is denied the
// wrong one. This spec proves it at the integration layer with a REAL
// recruiter principal, against a real Postgres 17.
//
// A — PROVISION (the real path): a recruiter is provisioned through the actual
//     invite saga (POST /v1/tenant/users/invitations), Cognito mocked at the
//     port. The saga writes the complete login-capable identity:
//     Cognito sub ↔ ExternalIdentity ↔ User ↔ Membership ↔ recruiter role.
//     We assert the full chain is present and consistent (proof A).
//
// B — VERIFY recruiter-context authorization with the provisioned recruiter's
//     OWN scopes (NOT an admin token), derived from the real membership chain:
//       B1 surface resolves — the recruiter's "My X" reads return their own
//          scoped data (requisitions + tasks).
//       B2 admin section is server-DENIED — the recruiter hitting the admin
//          endpoints (tenant/users, settings, profile, sites, audit-events)
//          gets 403 INSUFFICIENT_PERMISSIONS, server-enforced. We entitle the
//          tenant to BOTH `core` AND `ats`, so the 403 is provably the SCOPE
//          gate (RolesGuard → INSUFFICIENT_PERMISSIONS), not the entitlement
//          gate (EntitlementGuard → TENANT_CAPABILITY_NOT_ENTITLED).
//       B3 "My X" scoping is correct — the recruiter sees THEIR assigned
//          reqs/tasks, not the whole tenant and not nothing. This is the exact
//          thing admin-token testing could never prove.
//       B4 no over-grant / no under-grant — the recruiter's effective scope
//          set (derived from the seeded role → DB join) equals the canonical
//          recruiter bundle, and carries none of the admin scopes.
//
// C — HONEST BOUNDARY: this proves the AUTHORIZATION locally (the strongest
//     local proof). The literal browser login (a recruiter authenticating
//     through Cognito hosted-UI) DEFERS to staging — local dev has no Cognito
//     SSO bypass (the same limitation noted in Settings D1/D3). No browser
//     session is faked here.
//
// SCOPE-COUNT NOTE: the directive (D1) said "the 41 recruiter scopes". The
// live seed truth grew to 42 (Settings-D1's import:read), 43 (D4's
// tenant:user:read:assignable), and now 44 (D4b's tenant:user:read:directory) (§5
// Auth-Hardening D4's tenant:user:read:assignable — the recruiter-tier minimal
// assignable-roster read). The CANONICAL recruiter bundle is owned + pinned by
// libs/identity/src/tests/identity.integration.spec.ts ("recruiter bundle: 43
// scopes (verbatim testcontainer truth)"); the RECRUITER_BUNDLE constant below
// mirrors it. The added scopes are legitimate seed grants, not over-grants —
// see the close report. B4 here derives the provisioned recruiter's effective
// scopes from the real membership→role→rolescope→scope join and asserts they
// equal that bundle.

type SignKey = CryptoKey | KeyObject;

const ROOT = resolve(__dirname, '../../../..');

// --- Migrations (union of the D4b visibility-matrix set + the Task model;
// the recruiter "My X" reads run through requisitions + tasks, and the
// requisition/task visibility predicate reads the D4a substrate). ---
const IDENTITY_INIT = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260512000000_init_identity_model/migration.sql',
);
// Domain-Enforcement P1 — additive Tenant.allowed_domain column.
const IDENTITY_ALLOWED_DOMAIN = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260625000000_add_tenant_allowed_domain/migration.sql',
);
// Domain-Enforcement P2b — additive Tenant domain-verification columns.
const IDENTITY_DOMAIN_VERIFICATION = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260626000000_add_tenant_domain_verification/migration.sql',
);
const IDENTITY_SLUG = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260626120000_add_tenant_slug/migration.sql',
);
// Subdomain-Identity Directive B — additive Tenant.identity_provider column.
const IDENTITY_IDP = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260627000000_add_tenant_identity_provider/migration.sql',
);
const IDENTITY_IDP_LC = resolve(ROOT, 'libs/identity/prisma/migrations/20260709130000_add_tenant_lifecycle_status/migration.sql');
const IDENTITY_INVITATION_MIG = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260624000000_add_invitation_and_invite_status/migration.sql',
);
const IDENTITY_SITE_AXIS = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260601000000_add_site_axis/migration.sql',
);
const IDENTITY_D4A = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260604000000_add_authz_team_models/migration.sql',
);
const IDENTITY_PROFILE = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260619000000_add_tenant_profile/migration.sql',
);
const IDENTITY_SITE_HIERARCHY = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260620000000_add_site_hierarchy/migration.sql',
);
// HF-AUTH-1 — the AuthorizationVersion table. The invite saga's ensureBaselineVersion
// writes here, and the real resolver (MODE B) reads the authoritative version from it.
const IDENTITY_AUTHZ_VERSION = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260901000000_hf_auth_1_authorization_version/migration.sql',
);
// IC-1 PR-2 — owning tenant on User (nullable expand + backfill). The regenerated
// identity client SELECTs User.tenant_id on every User read (the invite saga, /v1/me,
// the roster), so this interleaved hand-list must carry the expand file; the backfill
// meets an empty table at apply time (no-op) and is included so the schema matches a
// post-migration production. (Interleaved multi-stack list → stays hand-listed, per the
// PR-1.5 Workstream C convention.)
const IDENTITY_USER_TENANT_OWNER_EXPAND = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20261015000000_ic1_user_tenant_owner_expand/migration.sql',
);
const IDENTITY_USER_TENANT_OWNER_BACKFILL = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20261015000001_ic1_user_tenant_owner_backfill/migration.sql',
);
// IC-1 PR-3 — restrict + immutability trigger (applied whole-file through pg).
const IDENTITY_USER_TENANT_CARDINALITY = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20261016000000_ic1_user_tenant_cardinality/migration.sql',
);
const IDENTITY_USER_TENANT_IMMUTABLE = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20261016000001_ic1_user_tenant_immutable/migration.sql',
);
// PHONE-AT-SIGNUP-1 — User.phone_e164 / phone_verified_at (every User read selects them).
const IDENTITY_PHONE_AT_SIGNUP = resolve(ROOT, 'libs/identity/prisma/migrations/20261210120000_phone_at_signup/migration.sql');
// IC-4 PR-9 — Tenant.kind (additive, defaulted); the client SELECTs it on every Tenant read.
const IDENTITY_IC4_TENANT_KIND = resolve(ROOT, 'libs/identity/prisma/migrations/20261015000002_ic4_tenant_kind/migration.sql');
// CCP-A7 — the full entitlement set (the shared helper; the repository reads A7 columns).
const ENTITLEMENT_MIGRATIONS = resolveEntitlementMigrations(ROOT);
const COMPANY_INIT = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260601160000_init_company_model/migration.sql',
);
const COMPANY_FIELD_EXPANSION = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260611000000_add_company_field_expansion/migration.sql',
);
const COMPANY_ADDRESS_PLACE_REF = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260611120000_add_company_address_place_ref/migration.sql',
);
const COMPANY_OFF_LIMITS = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260616000000_add_company_off_limits/migration.sql',
);
const COMPANY_PARTY_ROLE = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260913120000_company_party_role_model/migration.sql',
);
const COMPANY_IMPORT_BACK_REF = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260603140100_add_import_batch_id_to_company/migration.sql',
);
const COMPANY_D4A = resolve(
  ROOT,
  'libs/company/prisma/migrations/20260604000000_add_authz_assignment_ownership/migration.sql',
);
const REQUISITION_INIT = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260602100000_init_requisition_model/migration.sql',
);
const REQUISITION_IMPORT_BACK_REF = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260603140100_add_import_batch_id_to_requisition/migration.sql',
);
const REQUISITION_COMPENSATION_FIELDS = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260605123400_add_compensation_fields_to_requisition/migration.sql',
);
const REQUISITION_JOB_MODULE_FIELDS = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260611220000_job_module_requisition_fields/migration.sql',
);
const REQUISITION_RATE_TYPE_SUBK = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260618120000_add_rate_type_subk_runmatch/migration.sql',
);
const REQUISITION_PUBLISH_SURFACE_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260721000000_add_publish_surface/migration.sql',
);
// T1-c — lifecycle event table (CREATE) + previous_status nullable ALTER; the
// requisition create/update paths now write it inside their transaction, so a
// POST/PATCH /requisitions in this spec 500s without the table present.
const REQUISITION_LIFECYCLE_EVENT_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260731120000_add_requisition_lifecycle_event/migration.sql',
);
const REQUISITION_LIFECYCLE_NULLABLE_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260802120000_lifecycle_previous_status_nullable/migration.sql',
);
// Track 1 T1-b — additive `version` optimistic-concurrency column. The
// regenerated client SELECTs it on every requisition read/write; absent in
// DB → 500 INTERNAL_ERROR (the hardcoded-migration-list footgun).
const REQUISITION_VERSION_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260801120000_add_version_to_requisition/migration.sql',
);
// PR-17 — additive onsite_days_per_week column; regenerated client SELECTs it
// on every requisition read/write (missing -> 500).
const REQUISITION_ONSITE_DAYS_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260802140000_add_onsite_days_to_requisition/migration.sql',
);
const REQUISITION_NUMBER_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260802180000_add_requisition_number/migration.sql',
);

const REQUISITION_USER_STATE_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260802160000_add_user_requisition_state/migration.sql',
);
// L1-F1 — DB-layer append-only enforcement (reject-UPDATE/DELETE triggers + the
// governed tenant-reset escape) on RequisitionLifecycleEvent. Trigger-only, no
// column, so the regenerated client is unaffected; ordering-only requirement is
// that it follow the lifecycle-event table CREATE above.
const REQUISITION_LIFECYCLE_APPEND_ONLY_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260827120000_requisition_lifecycle_event_append_only/migration.sql',
);
// Talent Lifecycle R1–R5 v1.2 §6 (S3) — hold-detail columns on the lifecycle event (the
// regenerated client RETURNs them on every lifecycle write).
const REQUISITION_S3_HOLD_DETAILS_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20261021090000_s3_requisition_hold_details/migration.sql',
);
const REQUISITION_POSTAL_CODE_MIGRATION = resolve(
  ROOT,
  'libs/requisition/prisma/migrations/20260907120000_add_requisition_postal_code/migration.sql',
);
const TASK_INIT = resolve(
  ROOT,
  'libs/task/prisma/migrations/20260609140000_init_task_model/migration.sql',
);
const TASK_WORKSPACE_FIELDS = resolve(
  ROOT,
  'libs/task/prisma/migrations/20260617120000_task_workspace_fields/migration.sql',
);
// CRM-6 (§10) — optional contextual requisition_id column.
const TASK_REQUISITION_CONTEXT = resolve(
  ROOT,
  'libs/task/prisma/migrations/20261002120000_task_requisition_context/migration.sql',
);

const ISSUER = 'Aramo Core Auth';
const AUDIENCE = 'aramo-auth-hardening-d1-spec';
const ALG = 'RS256';

const TENANT_ATS = '01900000-0000-7000-8000-000000000001';
const SITE_A = '33333333-3333-7333-8333-3333333333aa';

// The tenant-admin world-builder. A pure-JWT principal (no DB user row is
// required — its scopes are carried in the token, and the assignment/audit
// writes that reference it as actor do not FK to identity.User). This is the
// "admin token holds every scope" status quo the directive contrasts against.
const TENANT_ADMIN = '00000000-0000-7000-8000-0000000000a1';
const TENANT_ADMIN_SCOPES = [
  // user-manage drives the invite saga; the other four admin scopes + audit
  // let the B2 CONTROL prove the same endpoints resolve for an admin token
  // (so the recruiter's 403s are isolated to its missing scopes, not a broken
  // route). This IS the "admin token holds every scope" status quo.
  'tenant:admin:user-manage',
  'tenant:admin:settings',
  'tenant:admin:profile',
  'tenant:admin:sites',
  'audit:read',
  'company:read',
  'company:create',
  'company:read:all',
  'requisition:read',
  'requisition:read:all',
  'requisition:create',
  'requisition:assign',
  'task:read',
  'task:write',
];

// The canonical recruiter bundle — mirrors the source-of-truth assertion in
// libs/identity/src/tests/identity.integration.spec.ts (44 scopes). The
// provisioned recruiter's DERIVED effective scopes are asserted to equal this
// (B4); the principal under test is then signed with exactly this set.
const RECRUITER_BUNDLE = [
  'activity:create',
  'activity:read',
  'attachment:create',
  'attachment:delete',
  'attachment:read',
  'auth:session:read',
  'calendar:event-create',
  'calendar:event-edit',
  'company:create',
  'company:edit',
  'company:read',
  'company:search',
  'compensation:view:pay',
  'consent:decision-log:read',
  'consent:read',
  'consent:write',
  'contact:create',
  'contact:edit',
  'contact:read',
  'contact:search',
  'dashboard:read',
  'selection:outreach',
  'selection:read',
  'selection:write',
  'examination:read',
  'import:read',
  'pipeline:add',
  'pipeline:change-status',
  'pipeline:read',
  'report:read',
  'requisition:create',
  'requisition:read',
  'requisition:search',
  'submittal:approve',
  'submittal:create',
  'talent:create',
  'talent:edit',
  'talent:read',
  'talent:search',
  'task:read',
  'task:write',
  // §5 Auth-Hardening D4 — recruiter gains the minimal assignable-roster read
  // (GET /v1/tenant/assignable-users); NOT the admin user-manage scope.
  'tenant:user:read:assignable',
  // §5 Auth-Hardening D4b — recruiter gains the name-resolver read
  // (GET /v1/tenant/users/directory; id→name incl. inactive for history).
  'tenant:user:read:directory',
].sort();

// The admin scopes a recruiter must NEVER hold (drives the B2 deny + B4
// no-over-grant assertions). These gate the admin endpoints under test.
const ADMIN_ONLY_SCOPES = [
  'tenant:admin:user-manage',
  'tenant:admin:settings',
  'tenant:admin:profile',
  'tenant:admin:sites',
  'audit:read',
];

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  '§5 Auth-Hardening D1 — recruiter login verified (real Postgres 17)',
  () => {
    let container: StartedPostgreSqlContainer;
    let app: INestApplication;
    let module: TestingModule;
    let port = 0;
    let savedEnv: Partial<Record<string, string | undefined>> = {};
    let db: Client;
    let privateKey: SignKey;

    let adminJwt = '';

    // The provisioned recruiter (filled by the invite saga in beforeAll).
    let recruiterUserId = '';
    let recruiterMembershipId = '';
    let recruiterInvitationId = '';
    let recruiterScopes: string[] = [];
    let recruiterJwt = '';

    // A second saga-provisioned recruiter — the "someone else" whose work the
    // primary recruiter must NOT see (the My-X negative case).
    let otherUserId = '';

    // The seeded world.
    let reqAssigned = ''; // directly assigned to the primary recruiter
    let reqOther = ''; //    assigned to nobody the primary recruiter can see
    let taskMine = ''; //    assignee = primary recruiter
    let taskOther = ''; //   assignee = the other recruiter


    // Read the principal's CURRENT authoritative authz_version straight from the
    // AuthorizationVersion table (the same authority the real resolver reads). A
    // seeded/provisioned principal is at the baseline (1); reading it rather than
    // hardcoding keeps the token honestly pinned to the DB authority.
    async function currentAuthzVersion(sub: string): Promise<number> {
      const res = await db.query<{ version: number }>(
        `SELECT version FROM identity."AuthorizationVersion"
          WHERE tenant_id = $1::uuid AND principal_id = $2::uuid`,
        [TENANT_ATS, sub],
      );
      return res.rows[0]?.version ?? 1;
    }

    // MODE B — the compact token carries ONLY identity + the real authz_version.
    // No scopes claim; the guard resolves effective scopes server-side from the
    // seeded/provisioned RBAC via the real EffectiveAuthorizationResolver.
    async function signJwt(args: { sub: string }): Promise<string> {
      const authz_version = await currentAuthzVersion(args.sub);
      return new SignJWT({
        sub: args.sub,
        consumer_type: 'recruiter',
        actor_kind: 'user',
        tenant_id: TENANT_ATS,
        authz_version,
        site_id: SITE_A,
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h')
        .sign(privateKey);
    }

    // ---- raw-SQL seed of the recruiter role catalog (the invite saga
    // resolves role_keys → role_ids from these rows, and B4 derives the
    // effective bundle from the resulting membership→role→rolescope chain). ----
    async function seedRecruiterCatalog(): Promise<string> {
      const roleId = uuidv7();
      await db.query(
        `INSERT INTO identity."Role" (id, key, description, is_active, updated_at)
         VALUES ($1::uuid, 'recruiter', 'Recruiter', true, CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO NOTHING`,
        [roleId],
      );
      for (const key of RECRUITER_BUNDLE) {
        const scopeId = uuidv7();
        await db.query(
          `INSERT INTO identity."Scope" (id, key, description)
           VALUES ($1::uuid, $2, $2)
           ON CONFLICT (id) DO NOTHING`,
          [scopeId, key],
        );
        await db.query(
          `INSERT INTO identity."RoleScope" (id, role_id, scope_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid)
           ON CONFLICT (id) DO NOTHING`,
          [uuidv7(), roleId, scopeId],
        );
      }
      return roleId;
    }

    // ---- MODE B admin principal. The invite-authorizing admin must be a REAL
    // resolvable principal now that the guard resolves scopes server-side: a
    // tenant-wide (site_id NULL), active membership bound to an admin role that
    // carries TENANT_ADMIN_SCOPES. getCurrentVersion falls back to 1 with no
    // AuthorizationVersion row, but we insert the baseline explicitly so the
    // admin token's version read is authoritative (not a fallback). ----
    async function seedAdminPrincipal(): Promise<void> {
      await db.query(
        `INSERT INTO identity."User" (id, email, display_name, is_active, tenant_id, updated_at)
         VALUES ($1::uuid, $2, $3, true, $4::uuid, CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO NOTHING`,
        [TENANT_ADMIN, 'tenant.admin.d1@aramo.dev', 'D1 Tenant Admin', TENANT_ATS],
      );
      const membershipId = uuidv7();
      await db.query(
        `INSERT INTO identity."UserTenantMembership"
           (id, user_id, tenant_id, site_id, is_active, invite_status, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, NULL, true, 'ACTIVE', CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO NOTHING`,
        [membershipId, TENANT_ADMIN, TENANT_ATS],
      );
      const adminRoleId = uuidv7();
      await db.query(
        `INSERT INTO identity."Role" (id, key, description, is_active, updated_at)
         VALUES ($1::uuid, 'tenant_admin', 'Tenant Admin', true, CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO NOTHING`,
        [adminRoleId],
      );
      for (const key of TENANT_ADMIN_SCOPES) {
        const scopeId = uuidv7();
        await db.query(
          `INSERT INTO identity."Scope" (id, key, description)
           VALUES ($1::uuid, $2, $2)
           ON CONFLICT (key) DO NOTHING`,
          [scopeId, key],
        );
        await db.query(
          `INSERT INTO identity."RoleScope" (id, role_id, scope_id)
           SELECT $1::uuid, $2::uuid, s.id FROM identity."Scope" s WHERE s.key = $3
           ON CONFLICT (id) DO NOTHING`,
          [uuidv7(), adminRoleId, key],
        );
      }
      await db.query(
        `INSERT INTO identity."UserTenantMembershipRole" (id, membership_id, role_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid)
         ON CONFLICT (id) DO NOTHING`,
        [uuidv7(), membershipId, adminRoleId],
      );
      await db.query(
        `INSERT INTO identity."AuthorizationVersion"
           (id, tenant_id, principal_id, version, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 1, CURRENT_TIMESTAMP)
         ON CONFLICT (tenant_id, principal_id) DO NOTHING`,
        [uuidv7(), TENANT_ATS, TENANT_ADMIN],
      );
    }

    // Derive a membership's effective scope set from the real DB join — the
    // exact scopes the provisioned recruiter's principal carries.
    async function deriveEffectiveScopes(userId: string): Promise<string[]> {
      const res = await db.query<{ key: string }>(
        `SELECT DISTINCT s.key
           FROM identity."UserTenantMembership" m
           JOIN identity."UserTenantMembershipRole" mr ON mr.membership_id = m.id
           JOIN identity."RoleScope" rs ON rs.role_id = mr.role_id
           JOIN identity."Scope" s ON s.id = rs.scope_id
          WHERE m.user_id = $1::uuid AND m.tenant_id = $2::uuid
          ORDER BY s.key`,
        [userId, TENANT_ATS],
      );
      return res.rows.map((r) => r.key);
    }

    // POST the real invite saga. Invite-S2 (Pattern-2): no Cognito user is
    // minted at invite time — the response carries invite_status (INVITED) +
    // invitation_id, NOT cognito_sub.
    async function inviteRecruiter(email: string): Promise<{
      user_id: string;
      membership_id: string;
      invite_status: string;
      invitation_id: string;
    }> {
      const res = await fetch(
        `http://127.0.0.1:${port}/v1/tenant/users/invitations`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            email,
            display_name: email,
            role_keys: ['recruiter'],
          }),
        },
      );
      expect(res.status).toBe(201);
      return (await res.json()) as {
        user_id: string;
        membership_id: string;
        invite_status: string;
        invitation_id: string;
      };
    }

    async function createCompany(name: string): Promise<string> {
      const res = await fetch(
        `http://127.0.0.1:${port}/v1/companies?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name, site_id: SITE_A }),
        },
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    }

    async function createRequisition(
      title: string,
      company_id: string,
    ): Promise<string> {
      const res = await fetch(
        `http://127.0.0.1:${port}/v1/requisitions?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ title, company_id, site_id: SITE_A }),
        },
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    }

    async function assignRequisition(
      requisition_id: string,
      user_id: string,
    ): Promise<void> {
      const res = await fetch(
        `http://127.0.0.1:${port}/v1/requisitions/${requisition_id}/assignments?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ user_id }),
        },
      );
      expect([200, 201]).toContain(res.status);
    }

    async function createTask(
      title: string,
      assignee_id: string,
    ): Promise<string> {
      const res = await fetch(
        `http://127.0.0.1:${port}/v1/tasks?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            'Content-Type': 'application/json',
          },
          // owner_type 'talent_record' is pool-open (unrestricted visibility),
          // so the assignee filter is the load-bearing My-X gate.
          body: JSON.stringify({
            title,
            owner_type: 'talent_record',
            owner_id: uuidv7(),
            assignee_id,
          }),
        },
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    }

    async function recruiterGet(path: string): Promise<{
      status: number;
      json: () => Promise<unknown>;
    }> {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { Authorization: `Bearer ${recruiterJwt}` },
      });
      return { status: res.status, json: () => res.json() };
    }

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();

      db = new Client({ connectionString: url });
      await db.connect();

      for (const p of [
        IDENTITY_INIT,
        IDENTITY_ALLOWED_DOMAIN, IDENTITY_DOMAIN_VERIFICATION, IDENTITY_SLUG, IDENTITY_IDP, IDENTITY_IDP_LC,
        IDENTITY_INVITATION_MIG,
        IDENTITY_SITE_AXIS,
        IDENTITY_D4A,
        IDENTITY_PROFILE,
        IDENTITY_SITE_HIERARCHY,
        IDENTITY_AUTHZ_VERSION,
        IDENTITY_USER_TENANT_OWNER_EXPAND,
        IDENTITY_USER_TENANT_OWNER_BACKFILL,
        IDENTITY_USER_TENANT_CARDINALITY,
        IDENTITY_USER_TENANT_IMMUTABLE,
        IDENTITY_PHONE_AT_SIGNUP,
        IDENTITY_IC4_TENANT_KIND,
        ...ENTITLEMENT_MIGRATIONS,
        COMPANY_INIT,
        COMPANY_FIELD_EXPANSION,
        COMPANY_ADDRESS_PLACE_REF,
        COMPANY_OFF_LIMITS,
        COMPANY_PARTY_ROLE,
        COMPANY_IMPORT_BACK_REF,
        COMPANY_D4A,
        REQUISITION_INIT,
        REQUISITION_IMPORT_BACK_REF,
        REQUISITION_COMPENSATION_FIELDS,
        REQUISITION_JOB_MODULE_FIELDS,
        REQUISITION_RATE_TYPE_SUBK,
        REQUISITION_PUBLISH_SURFACE_MIGRATION,
        REQUISITION_LIFECYCLE_EVENT_MIGRATION, REQUISITION_VERSION_MIGRATION, REQUISITION_ONSITE_DAYS_MIGRATION, REQUISITION_NUMBER_MIGRATION,
        REQUISITION_LIFECYCLE_NULLABLE_MIGRATION, REQUISITION_USER_STATE_MIGRATION,
        REQUISITION_LIFECYCLE_APPEND_ONLY_MIGRATION, REQUISITION_S3_HOLD_DETAILS_MIGRATION,
        TASK_INIT,
        TASK_WORKSPACE_FIELDS,
        TASK_REQUISITION_CONTEXT,
        resolve(ROOT, 'libs/requisition/prisma/migrations/20260803120000_recruiting_status_supersession/migration.sql'),
        REQUISITION_POSTAL_CODE_MIGRATION,
        // Track 4 T4-B2 — requisition read DERIVES openings_available from the
        // placement-owned ACTIVE ContractAssignment population; placement schema required.
        ...placementCapacityMigrations(ROOT),
      ]) {
        await db.query(readFileSync(p, 'utf8'));
      }

      // The tenant must exist (Membership FKs identity."Tenant").
      await db.query(
        `INSERT INTO identity."Tenant" (id, name, updated_at)
         VALUES ($1::uuid, 'Auth-Hardening D1 Tenant', CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO NOTHING`,
        [TENANT_ATS],
      );

      // Entitle the tenant to BOTH capabilities: `ats` (recruiter surface) and
      // `core` (admin surface). With `core` present, the admin-deny 403s are
      // provably the RolesGuard SCOPE gate, not the EntitlementGuard gate.
      for (const capability of ['ats', 'core']) {
        await db.query(
          `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source)
           VALUES ($1::uuid, $2, 'PROVISIONING')
           ON CONFLICT (tenant_id, capability) DO NOTHING`,
          [TENANT_ATS, capability],
        );
      }

      await seedRecruiterCatalog();
      // MODE B — seed the admin as a real resolvable principal BEFORE minting its
      // token, so the real resolver authorizes the invite/setup calls below.
      await seedAdminPrincipal();

      const kp = await generateKeyPair(ALG);
      const publicPem = await exportSPKI(kp.publicKey as never);
      privateKey = kp.privateKey as SignKey;

      savedEnv = {
        DATABASE_URL: process.env['DATABASE_URL'],
        AUTH_AUDIENCE: process.env['AUTH_AUDIENCE'],
        AUTH_PUBLIC_KEY: process.env['AUTH_PUBLIC_KEY'],
      };
      process.env['DATABASE_URL'] = url;
      process.env['AUTH_AUDIENCE'] = AUDIENCE;
      process.env['AUTH_PUBLIC_KEY'] = publicPem;

      adminJwt = await signJwt({ sub: TENANT_ADMIN });

      // Bind the TENANT_COGNITO_PORT (required by IdentityModule.forRoot).
      // Invite-S2 (Pattern-2): the invite saga NO LONGER calls Cognito — no
      // sub is minted at invite time (it links at first federated login). The
      // mock's adminCreateUser is RETAINED for the dormant native path but is
      // never reached by this spec's invite flow; the other verbs serve the
      // disable lifecycle (not exercised here). No AWS, no SSO.
      const cognitoMock: TenantCognitoPort = {
        adminCreateUser: async ({ email }) => ({ cognito_sub: `unused-${email}` }),
        adminDeleteUser: async () => undefined,
        adminDisableUser: async () => undefined,
        adminEnableUser: async () => undefined,
      };

      // MODE B — NO resolver override. AppModule binds the real
      // IdentityEffectiveAuthorizationResolver; only the Cognito port is mocked
      // (no AWS/SSO), exactly as the invite saga requires.
      module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(TENANT_COGNITO_PORT)
        .useValue(cognitoMock)
        .compile();
      app = module.createNestApplication();
      app.use(cookieParser());
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: false,
          transform: true,
        }),
      );
      await app.init();
      const server = await app.listen(0);
      port = (server.address() as AddressInfo).port;

      // --- A: provision the recruiter (and a second one) via the real saga ---
      const primary = await inviteRecruiter('recruiter.d1@aramo.dev');
      recruiterUserId = primary.user_id;
      recruiterMembershipId = primary.membership_id;
      recruiterInvitationId = primary.invitation_id;

      const other = await inviteRecruiter('recruiter.d1.other@aramo.dev');
      otherUserId = other.user_id;

      // Derive the provisioned recruiter's effective scopes from the real
      // membership chain and sign the principal with exactly that set.
      recruiterScopes = await deriveEffectiveScopes(recruiterUserId);
      recruiterJwt = await signJwt({ sub: recruiterUserId });

      // --- Seed the world (admin does all writes) ---
      const companyA = await createCompany('D1 Client A');
      const companyB = await createCompany('D1 Client B');
      reqAssigned = await createRequisition('D1 Req — assigned', companyA);
      reqOther = await createRequisition('D1 Req — not mine', companyB);
      // Direct requisition assignment to the recruiter (the A3 OR-arm). The
      // recruiter has NO client/pod/edge visibility, so they see reqAssigned
      // ONLY via this direct assignment — and never reqOther.
      await assignRequisition(reqAssigned, recruiterUserId);

      taskMine = await createTask('D1 Task — mine', recruiterUserId);
      taskOther = await createTask('D1 Task — not mine', otherUserId);
    }, 300_000);

    afterAll(async () => {
      await app?.close();
      await db?.end();
      await container?.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }, 60_000);

    // ======================================================================
    // A — the saga produced a complete, consistent, login-capable identity
    // ======================================================================
    it('A — invite saga provisions a NO-SUB recruiter identity (User ↔ Membership[INVITED] ↔ roles + Invitation token; NO ExternalIdentity yet)', async () => {
      // Invite-S2 (Pattern-2): the response carries the INVITED state + the
      // issued invitation id — NOT a cognito sub.
      expect(recruiterInvitationId).toMatch(/^[0-9a-f-]{36}$/);

      // User row.
      const user = await db.query<{ email: string; is_active: boolean }>(
        `SELECT email, is_active FROM identity."User" WHERE id = $1::uuid`,
        [recruiterUserId],
      );
      expect(user.rows).toHaveLength(1);
      expect(user.rows[0]?.email).toBe('recruiter.d1@aramo.dev');
      expect(user.rows[0]?.is_active).toBe(true);

      // NO ExternalIdentity at invite time — the federated sub is minted by
      // Cognito and linked by the reconcile spine at FIRST login (which also
      // flips the membership to ACTIVE). The pending invitee has none yet.
      const ext = await db.query(
        `SELECT 1 FROM identity."ExternalIdentity"
          WHERE user_id = $1::uuid AND provider = 'cognito'`,
        [recruiterUserId],
      );
      expect(ext.rows).toHaveLength(0);

      // The Invitation token row exists for this membership (hash-stored,
      // not yet accepted or revoked).
      const inv = await db.query<{
        id: string;
        accepted_at: string | null;
        revoked_at: string | null;
        token_hash: string;
      }>(
        `SELECT id, accepted_at, revoked_at, token_hash
           FROM identity."Invitation" WHERE membership_id = $1::uuid`,
        [recruiterMembershipId],
      );
      expect(inv.rows).toHaveLength(1);
      expect(inv.rows[0]?.id).toBe(recruiterInvitationId);
      expect(inv.rows[0]?.accepted_at).toBeNull();
      expect(inv.rows[0]?.revoked_at).toBeNull();
      expect(inv.rows[0]?.token_hash.length).toBeGreaterThan(0);

      // Membership — active, INVITED, in this tenant, id matches the response.
      const membership = await db.query<{
        id: string;
        tenant_id: string;
        is_active: boolean;
        invite_status: string;
      }>(
        `SELECT id, tenant_id, is_active, invite_status
           FROM identity."UserTenantMembership"
          WHERE user_id = $1::uuid AND tenant_id = $2::uuid`,
        [recruiterUserId, TENANT_ATS],
      );
      expect(membership.rows).toHaveLength(1);
      expect(membership.rows[0]?.id).toBe(recruiterMembershipId);
      expect(membership.rows[0]?.is_active).toBe(true);
      expect(membership.rows[0]?.invite_status).toBe('INVITED');

      // Exactly the recruiter role is attached to the membership.
      const roles = await db.query<{ key: string }>(
        `SELECT r.key
           FROM identity."UserTenantMembershipRole" mr
           JOIN identity."Role" r ON r.id = mr.role_id
          WHERE mr.membership_id = $1::uuid`,
        [recruiterMembershipId],
      );
      expect(roles.rows.map((r) => r.key)).toEqual(['recruiter']);
    });

    // ======================================================================
    // IC-1 PR-1 — D-AUTHZ-PLATFORM-INVITE-1 Amendment A1 §4 at the REAL
    // tenant-tier HTTP surface (apps/ats-service, real Postgres): an email already
    // owned by ANOTHER tenant is refused with the governed 409
    // EMAIL_UNAVAILABLE and EXACTLY `details: {}`; nothing persists.
    // ======================================================================
    it('IC-1 PR-1 — POST /v1/tenant/users/invitations for an email owned by another tenant → 409 EMAIL_UNAVAILABLE, details {}, no new rows', async () => {
      const OTHER_TENANT = '01900000-0000-7000-8000-00000000ab01';
      const ownedUserId = uuidv7();
      await db.query(
        `INSERT INTO identity."Tenant" (id, name, updated_at)
         VALUES ($1::uuid, 'IC-1 Other Tenant', CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO NOTHING`,
        [OTHER_TENANT],
      );
      await db.query(
        `INSERT INTO identity."User" (id, email, display_name, is_active, tenant_id, updated_at)
         VALUES ($1::uuid, $2, $3, true, $4::uuid, CURRENT_TIMESTAMP)`,
        [ownedUserId, 'owned.elsewhere@aramo.dev', 'Owned Elsewhere', OTHER_TENANT],
      );
      await db.query(
        `INSERT INTO identity."UserTenantMembership"
           (id, user_id, tenant_id, site_id, is_active, invite_status, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, NULL, true, 'ACTIVE', CURRENT_TIMESTAMP)`,
        [uuidv7(), ownedUserId, OTHER_TENANT],
      );
      const before = await db.query<{ users: string; memberships: string; invitations: string }>(
        `SELECT (SELECT count(*) FROM identity."User") AS users,
                (SELECT count(*) FROM identity."UserTenantMembership") AS memberships,
                (SELECT count(*) FROM identity."Invitation") AS invitations`,
      );

      const res = await fetch(
        `http://127.0.0.1:${port}/v1/tenant/users/invitations`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            email: 'Owned.Elsewhere@Aramo.DEV',
            display_name: 'Owned Elsewhere',
            role_keys: ['recruiter'],
          }),
        },
      );
      expect(res.status).toBe(409);
      const body = (await res.json()) as {
        error: { code: string; request_id: string; details: Record<string, unknown> };
      };
      expect(body.error.code).toBe('EMAIL_UNAVAILABLE');
      expect(body.error.details).toEqual({});
      expect(typeof body.error.request_id).toBe('string');
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain(OTHER_TENANT);
      expect(serialized).not.toContain(ownedUserId);

      const after = await db.query<{ users: string; memberships: string; invitations: string }>(
        `SELECT (SELECT count(*) FROM identity."User") AS users,
                (SELECT count(*) FROM identity."UserTenantMembership") AS memberships,
                (SELECT count(*) FROM identity."Invitation") AS invitations`,
      );
      expect(after.rows[0]).toEqual(before.rows[0]);
      // The owner still has exactly ONE membership, in the other tenant.
      const owned = await db.query<{ tenant_id: string }>(
        `SELECT tenant_id FROM identity."UserTenantMembership" WHERE user_id = $1::uuid`,
        [ownedUserId],
      );
      expect(owned.rows.map((r) => r.tenant_id)).toEqual([OTHER_TENANT]);
      // The tenant-scoped audit entry (scoped to THIS tenant) retains the reason.
      const audit = await db.query<{ event_payload: { reason: string; tier: string } }>(
        `SELECT event_payload FROM identity."IdentityAuditEvent"
          WHERE tenant_id = $1::uuid AND event_type = 'identity.invitation.rejected_cross_tenant'`,
        [TENANT_ATS],
      );
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0]?.event_payload).toMatchObject({
        reason: 'existing_user_owned_by_other_tenant',
        tier: 'tenant',
      });

      // Gate-5 G5-08 — the tenant admin's OWN audit read (the real GET
      // /v1/tenant/audit-events, audit:read scope) must expose NO foreign
      // identifier: neither the other tenant's id, nor the owned user's id,
      // nor the email; and the subject is this tenant, not the foreign user.
      const auditRes = await fetch(
        `http://127.0.0.1:${port}/v1/tenant/audit-events?event_type=identity.invitation.rejected_cross_tenant`,
        { headers: { Authorization: `Bearer ${adminJwt}` } },
      );
      expect(auditRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as {
        items: Array<{ subject_id: string; detail: string }>;
      };
      expect(auditBody.items).toHaveLength(1);
      expect(auditBody.items[0]?.subject_id).toBe(TENANT_ATS);
      const auditSerialized = JSON.stringify(auditBody);
      expect(auditSerialized).not.toContain(OTHER_TENANT);
      expect(auditSerialized).not.toContain(ownedUserId);
      expect(auditSerialized).not.toContain('owned.elsewhere');
      // A subject_id probe for the foreign user id returns nothing.
      const probeRes = await fetch(
        `http://127.0.0.1:${port}/v1/tenant/audit-events?subject_id=${ownedUserId}`,
        { headers: { Authorization: `Bearer ${adminJwt}` } },
      );
      expect(probeRes.status).toBe(200);
      expect(((await probeRes.json()) as { items: unknown[] }).items).toEqual([]);
    });

    // ======================================================================
    // B4 — no over-grant / no under-grant (assert the real recruiter bundle)
    // ======================================================================
    it('B4 — the provisioned recruiter holds EXACTLY the recruiter bundle (no over/under-grant)', () => {
      // Derived from the real membership→role→rolescope→scope join.
      expect(recruiterScopes).toEqual(RECRUITER_BUNDLE);

      // None of the admin scopes leaked into the bundle.
      for (const adminScope of ADMIN_ONLY_SCOPES) {
        expect(recruiterScopes).not.toContain(adminScope);
      }
      // Nor any destructive / see-all over-grant on the owning entities.
      for (const forbidden of [
        'requisition:read:all',
        'requisition:assign',
        'company:read:all',
        'talent:delete',
        'requisition:delete',
        'org:manage',
        'team:manage',
        'company:assign',
      ]) {
        expect(recruiterScopes).not.toContain(forbidden);
      }
    });

    // ======================================================================
    // B1 + B3 — recruiter surface resolves; "My X" scoping is correct
    // ======================================================================
    it('B1/B3 — My requisitions: recruiter sees their assigned req, not the tenant-wide one, not nothing', async () => {
      const list = await recruiterGet(`/v1/requisitions?site_id=${SITE_A}`);
      expect(list.status).toBe(200);
      const body = (await list.json()) as { items: Array<{ id: string }> };
      const ids = body.items.map((r) => r.id);

      // Not nothing.
      expect(ids).toContain(reqAssigned);
      // Not the whole tenant.
      expect(ids).not.toContain(reqOther);

      // Detail: assigned → 200; not-visible → 404 (has the scope, not the row).
      expect(
        (await recruiterGet(`/v1/requisitions/${reqAssigned}?site_id=${SITE_A}`))
          .status,
      ).toBe(200);
      expect(
        (await recruiterGet(`/v1/requisitions/${reqOther}?site_id=${SITE_A}`))
          .status,
      ).toBe(404);
    });

    it('B1/B3 — My tasks: recruiter sees their assigned task, not another user’s', async () => {
      const list = await recruiterGet(`/v1/tasks?site_id=${SITE_A}`);
      expect(list.status).toBe(200);
      const body = (await list.json()) as { items: Array<{ id: string }> };
      const ids = body.items.map((t) => t.id);

      expect(ids).toContain(taskMine);
      expect(ids).not.toContain(taskOther);
    });

    // ======================================================================
    // B2 — the admin section is server-DENIED (403 INSUFFICIENT_PERMISSIONS,
    //      the scope gate — the tenant IS entitled to `core`)
    // ======================================================================
    const ADMIN_ENDPOINTS: ReadonlyArray<{ label: string; path: string }> = [
      { label: 'tenant/users', path: '/v1/tenant/users' },
      { label: 'tenant/settings', path: '/v1/tenant/settings' },
      { label: 'tenant/profile', path: '/v1/tenant/profile' },
      { label: 'tenant/sites', path: '/v1/tenant/sites' },
      { label: 'tenant/audit-events', path: '/v1/tenant/audit-events' },
    ];

    it.each(ADMIN_ENDPOINTS)(
      'B2 — recruiter is server-denied 403 (scope gate) at $label',
      async ({ path }) => {
        const res = await recruiterGet(path);
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error?: { code?: string } };
        // The SCOPE gate, not the entitlement gate (tenant has `core`).
        expect(body.error?.code).toBe('INSUFFICIENT_PERMISSIONS');
      },
    );

    // A control: the SAME admin endpoints resolve for the admin token — proving
    // the 403s above are the recruiter's missing scopes, not a broken route.
    it('B2 (control) — the admin token is NOT denied at the same endpoints', async () => {
      for (const { path } of ADMIN_ENDPOINTS) {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          headers: { Authorization: `Bearer ${adminJwt}` },
        });
        // tenant/users, audit-events resolve 200; the others may 200 with the
        // admin's scopes. The point: NOT a 403 scope-deny for the admin.
        expect(res.status).not.toBe(403);
      }
    });
  },
);
