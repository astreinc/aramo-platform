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

import { AppModule } from '../app/app.module.js';

import { withOrgCommerceFake } from './support/commerce-contract-fake.js';

// §5 Auth-Hardening Directive 1 — recruiter-context authorization, ORGANIZATION half.
//
// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-9: the invite route
// (POST /v1/tenant/users/invitations), the organization audit read
// (GET /v1/tenant/audit-events) and the admin endpoints tenant/users, profile, sites and
// audit-events are served by org-service, so the proofs that drive them run here,
// against org-service's AppModule, with their assertions unchanged:
//   A        — a recruiter is provisioned through the REAL invite saga (Cognito mocked at
//              the port): User ↔ Membership[INVITED] ↔ recruiter role + Invitation token,
//              NO ExternalIdentity yet.
//   IC-1 PR-1 — an email owned by another tenant is refused 409 EMAIL_UNAVAILABLE with
//              details {} and nothing persists; the organization audit read leaks no
//              foreign identifier.
//   B2       — the saga-provisioned recruiter is server-DENIED 403 INSUFFICIENT_PERMISSIONS
//              (the scope gate; the tenant is entitled to `core`) at the four organization
//              admin endpoints, and the admin token is NOT denied there (control).
// B1/B3 (My requisitions / My tasks), B4 (the exact recruiter bundle) and B2 at
// tenant/settings drive ATS routes and stay in
// apps/ats-service/src/tests/auth-hardening-d1-recruiter-context.integration.spec.ts.
//
// HF-AUTH-1 — MODE B: the REAL identity-backed EffectiveAuthorizationResolver (bound by the
// app root) against SEEDED RBAC, NOT the ConfigurableTestResolver. The compact token carries
// only an authz_version; the guard resolves the effective scope set server-side from the
// UserTenantMembership→role→scope join. The admin (the invite-authorizing principal) is
// seeded with a real admin membership + role + scopes below.

type SignKey = CryptoKey | KeyObject;

const ROOT = resolve(__dirname, '../../../..');

// --- Migrations: identity (the invite saga, audit, membership chain) + entitlement
// (the entitlement guard's read). ---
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

const ISSUER = 'Aramo Core Auth';
const AUDIENCE = 'aramo-auth-hardening-d1-org-spec';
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

// The recruiter role's scopes. This is the canonical recruiter bundle (pinned verbatim by
// the ats-service half's B4 and by libs/identity/src/tests/identity.integration.spec.ts)
// minus its one selection-domain send scope: that scope gates no organization route, and
// its key is a vocabulary-gated token outside the files exempted in
// scripts/verify-vocabulary.sh. B2 here needs only a principal holding recruiter scopes and
// none of the admin scopes (the ats-service half's B4 asserts the full bundle carries none).
const RECRUITER_ROLE_SCOPES = [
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

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  '§5 Auth-Hardening D1 — recruiter context, organization routes (org-service, real Postgres 17)',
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
    let recruiterJwt = '';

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
      for (const key of RECRUITER_ROLE_SCOPES) {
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

      // MODE B — NO resolver override. org-service's AppModule must bind the real
      // IdentityEffectiveAuthorizationResolver; only the Cognito port is mocked
      // (no AWS/SSO), exactly as the invite saga requires.
      module = await withOrgCommerceFake(Test.createTestingModule({ imports: [AppModule] }))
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

      // --- A: provision the recruiter via the real saga ---
      const primary = await inviteRecruiter('recruiter.d1@aramo.dev');
      recruiterUserId = primary.user_id;
      recruiterMembershipId = primary.membership_id;
      recruiterInvitationId = primary.invitation_id;

      recruiterJwt = await signJwt({ sub: recruiterUserId });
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
    // tenant-tier HTTP surface (apps/org-service since Phase 3, real Postgres): an email already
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
    // B2 — the admin section is server-DENIED (403 INSUFFICIENT_PERMISSIONS,
    //      the scope gate — the tenant IS entitled to `core`)
    // ======================================================================
    // Phase 3 M-9 — the four organization admin endpoints (org-service). The fifth,
    // tenant/settings (ATS settings), is proven in the ats-service half.
    const ADMIN_ENDPOINTS: ReadonlyArray<{ label: string; path: string }> = [
      { label: 'tenant/users', path: '/v1/tenant/users' },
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
