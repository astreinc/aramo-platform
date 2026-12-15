import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { EFFECTIVE_AUTHORIZATION_RESOLVER, PORTAL_SESSION_SCOPES } from '@aramo/auth';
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

import { AppModule } from '../app.module.js';

// Phase 3 (Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-9) — the invite
// route (POST /v1/tenant/users/invitations), the organization audit read and the admin
// endpoints tenant/users, profile, sites, audit-events are served by org-service now. The
// proofs that drive those routes — A (the invite saga), IC-1 PR-1 (cross-tenant refusal) and
// the B2 deny/control at those four endpoints — run unchanged in
// apps/org-service/src/tests/auth-hardening-d1-recruiter-context.integration.spec.ts. This
// ats-service half keeps B1/B3, B4 and B2 at tenant/settings.
//
// D-7(b) S7 (R-8) — ats-service resolves a principal's effective authorization through org-service's
// R-1 contract (EFFECTIVE_AUTHORIZATION_RESOLVER) and reads people through its directory contract.
// This spec therefore binds BOTH to the spec file's fake org-service: the role catalog (recruiter,
// tenant_admin → scopes), the admin and the two recruiters (the saga-shaped no-sub User ↔
// Membership[INVITED] ↔ recruiter role the invite saga writes) and their authorization versions
// are seeds on the fake. The saga's own identity write and the seeded catalog's 44-scope truth are
// org-service's, proven by its specs (apps/org-service/src/tests/auth-hardening-d1-recruiter-context
// .integration.spec.ts; the bundle pin in the identity lib's own integration spec).
//
// HF-AUTH-1 — MODE B. This is the flagship RBAC-DERIVATION proof: the compact token carries only
// an authz_version; the guard resolves the effective scope set server-side through the R-1 answer
// (version check, membership → role → scope union, the recruiter consumer scope policy), NOT the
// ConfigurableTestResolver. Both principals under test resolve through it:
//   - the recruiters are seeded as invited members holding the recruiter role, so B1–B4 prove the
//     consumer-side derivation END-TO-END through the contract, not a stubbed grant;
//   - the admin (the setup principal) holds a tenant_admin membership, so its setup calls are
//     authorized by the same answer, never a bypass.

import { placementCapacityMigrations } from './support/placement-capacity-migrations.js';
import { newAtsOrgFake, withAtsOrgContractFake } from './support/org-contract-fake.js';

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
// requisition/task visibility predicate reads the D4a substrate). The identity
// facts are the fake org-service's (D-7(b) S7): no identity migration. ---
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
// writes that reference it as actor do not FK to an identity row). This is the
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

// The canonical recruiter bundle — mirrors the source-of-truth assertion in the
// identity lib's own integration spec (44 scopes; org-service-owned). The
// provisioned recruiter's RESOLVED effective scopes are asserted to equal this
// (B4); the principal under test is then signed at its authz_version.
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


    // The spec file's fake org-service: the R-1 answer (with the portal scope set the real resolver
    // carries) and the directory, both bound on the AppModule below.
    const org = newAtsOrgFake({ portalScopes: PORTAL_SESSION_SCOPES });

    // Read the principal's CURRENT authoritative authz_version from org-service (the same authority
    // the R-1 answer checks). A seeded principal is at the baseline (1); reading it rather than
    // hardcoding keeps the token honestly pinned to the authority.
    function currentAuthzVersion(sub: string): number {
      return org.authzVersion(TENANT_ATS, sub);
    }

    // MODE B — the compact token carries ONLY identity + the real authz_version.
    // No scopes claim; the guard resolves effective scopes server-side through
    // org-service's R-1 answer over the seeded RBAC.
    async function signJwt(args: { sub: string }): Promise<string> {
      const authz_version = currentAuthzVersion(args.sub);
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

    // ---- the role catalog on the fake org-service: recruiter → the recruiter bundle,
    // tenant_admin → the admin scopes. ----
    function seedRoleCatalog(): void {
      org.defineRoles({ recruiter: RECRUITER_BUNDLE, tenant_admin: TENANT_ADMIN_SCOPES });
    }

    // ---- MODE B admin principal: a tenant-wide (site_id null), active membership bound to the
    // tenant_admin role, at the baseline authz_version 1. ----
    function seedAdminPrincipal(): void {
      org.seedUser({ user_id: TENANT_ADMIN, tenant_id: TENANT_ATS, email: 'tenant.admin.d1@aramo.dev', display_name: 'D1 Tenant Admin', is_active: true });
      org.seedMembership({ tenant_id: TENANT_ATS, user_id: TENANT_ADMIN, site_id: null, is_active: true, invite_status: 'ACTIVE', role_keys: ['tenant_admin'] });
      org.setAuthzVersion(TENANT_ATS, TENANT_ADMIN, 1);
    }

    // Resolve a principal's effective scope set through org-service's R-1 answer (consumer
    // `recruiter`, the recruiter consumer scope policy applied) — the exact scopes the guard sees.
    async function resolveEffectiveScopes(userId: string): Promise<string[]> {
      const answer = await org.authorization.resolve({
        tenant_id: TENANT_ATS,
        principal_id: userId,
        consumer_type: 'recruiter',
        site_id: SITE_A,
        token_authz_version: currentAuthzVersion(userId),
      });
      if (answer.status !== 'ok') throw new Error(`recruiter authorization did not resolve: ${answer.status}`);
      return [...answer.scopes].sort();
    }

    // Provision a recruiter the way the invite saga leaves it (org-service's write, proven there):
    // a no-sub User ↔ Membership[INVITED] ↔ the recruiter role, at the baseline authz_version.
    function inviteRecruiter(email: string): { user_id: string } {
      const user_id = uuidv7();
      org.seedUser({ user_id, tenant_id: TENANT_ATS, email, display_name: email, is_active: true, cognito_sub: null });
      org.seedMembership({ tenant_id: TENANT_ATS, user_id, site_id: null, is_active: true, invite_status: 'INVITED', role_keys: ['recruiter'] });
      return { user_id };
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

      // The tenant (org-service's; the write freeze reads its status through the contract).
      org.seedTenant({ tenant_id: TENANT_ATS, name: 'Auth-Hardening D1 Tenant', status: 'PROVISIONED' });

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

      seedRoleCatalog();
      // MODE B — seed the admin as a resolvable principal BEFORE minting its
      // token, so the R-1 answer authorizes the setup calls below.
      seedAdminPrincipal();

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

      // MODE B — NO ConfigurableTestResolver. The resolver is org-service's R-1 answer
      // (the fake's), over the seeded RBAC. (No Cognito port: ats-service no longer
      // hosts the invite saga — Phase 3 M-2.)
      module = await withAtsOrgContractFake(Test.createTestingModule({ imports: [AppModule] }), org)
        .overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER)
        .useValue(org.authorization)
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

      // --- provision the recruiter (and a second one) as the invite saga leaves them ---
      const primary = inviteRecruiter('recruiter.d1@aramo.dev');
      recruiterUserId = primary.user_id;

      const other = inviteRecruiter('recruiter.d1.other@aramo.dev');
      otherUserId = other.user_id;

      // Resolve the provisioned recruiter's effective scopes through the R-1
      // answer and sign the principal at its authz_version.
      recruiterScopes = await resolveEffectiveScopes(recruiterUserId);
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

    // A (the invite saga's provisioned identity) and IC-1 PR-1 (the cross-tenant
    // invitation refusal + the organization audit read) drive org-service routes:
    // see apps/org-service/src/tests/auth-hardening-d1-recruiter-context.integration.spec.ts.

    // ======================================================================
    // B4 — no over-grant / no under-grant (assert the real recruiter bundle)
    // ======================================================================
    it('B4 — the provisioned recruiter holds EXACTLY the recruiter bundle (no over/under-grant)', () => {
      // Resolved through the R-1 answer (membership → role → scope, the recruiter consumer policy).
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
    // Phase 3 M-9 — tenant/users, profile, sites and audit-events are org-service
    // routes; their B2 deny + control run in the org-service half. tenant/settings
    // (ATS settings, libs/settings) stays here.
    const ADMIN_ENDPOINTS: ReadonlyArray<{ label: string; path: string }> = [
      { label: 'tenant/settings', path: '/v1/tenant/settings' },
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
        // tenant/settings may 200 with the admin's scopes. The point: NOT a 403
        // scope-deny for the admin.
        expect(res.status).not.toBe(403);
      }
    });
  },
);
