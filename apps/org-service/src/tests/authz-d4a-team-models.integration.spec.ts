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
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';

import { AppModule } from '../app/app.module.js';

import { ConfigurableTestResolver } from './support/test-auth-harness.js';
import { ensureWriteFreezeTenant } from './write-freeze-tenant.js';
import { withOrgCommerceFake } from './support/commerce-contract-fake.js';

// HF-AUTH-1 — compact tokens carry no scopes; guard resolves via this resolver.
const __authzTestResolver = new ConfigurableTestResolver();

// AUTHZ-D4a — the team-model substrate integration proofs, ORGANIZATION half.
//
// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-9: the management-line and
// team routes (POST /v1/management/edges, POST /v1/teams, POST /v1/teams/:id/members —
// D4aController in libs/identity) are served by org-service, so the D4a proofs that drive
// those routes run here, against org-service's AppModule, with their assertions unchanged:
//   3. org:manage many-to-many — a user reports to 2 managers; both edges stored.
//   4. Cycle prevention — self-loop / simple cycle / transitive cycle all rejected
//      MANAGEMENT_CYCLE_REJECTED 409.
//   5. team:manage — the AM creates 2 pods (AM-anchored owner_user_id); a user belongs to
//      both (the pod-OWNS-clients half, /v1/teams/:id/clients, is a libs/company route and
//      stays in apps/ats-service/src/tests/authz-d4a-team-models.integration.spec.ts).
//   6. Mechanism guard sweep, organization routes — a Recruiter is refused on
//      /v1/management/edges and /v1/teams; the AM (no org:manage) is refused on
//      /v1/management/edges. (The company:assign refusals stay in the ats-service half.)
// Proofs 1, 2 and 7 (tables, company:assign, the visibility boundary) are ATS routes / ATS
// tables and stay in the ats-service half.

type SignKey = CryptoKey | KeyObject;

const ROOT = resolve(__dirname, '../../../..');

// Migrations applied to the testcontainer: identity (incl. the D4a identity tables) +
// entitlement (the entitlement guard's read — D4aController is @RequireCapability('ats')).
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
// IC-4 PR-9 — Tenant.kind (additive, defaulted); the client SELECTs it on every Tenant read.
const IDENTITY_IC4_TENANT_KIND = resolve(ROOT, 'libs/identity/prisma/migrations/20261015000002_ic4_tenant_kind/migration.sql');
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
// Settings Rebuild D3 — additive tenant-profile columns (Prisma SELECTs them).
const IDENTITY_PROFILE = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260619000000_add_tenant_profile/migration.sql',
);
const IDENTITY_SITE_HIERARCHY = resolve(
  ROOT,
  'libs/identity/prisma/migrations/20260620000000_add_site_hierarchy/migration.sql',
);
// CCP-A7 — the full entitlement set (the shared helper; the repository reads A7 columns).
const ENTITLEMENT_MIGRATIONS = resolveEntitlementMigrations(ROOT);

const ISSUER = 'Aramo Core Auth';
const AUDIENCE = 'aramo-authz-d4a-org-spec';
const ALG = 'RS256';

const TENANT_ATS = '01900000-0000-7000-8000-000000000001';
const SITE_A = '33333333-3333-7333-8333-3333333333aa';

// Principals.
const TENANT_ADMIN = '00000000-0000-7000-8000-000000000aa1';
const ACCOUNT_MANAGER = '00000000-0000-7000-8000-000000000aa2';
const RECRUITING_MANAGER = '00000000-0000-7000-8000-000000000aa3';
const RECRUITER = '00000000-0000-7000-8000-000000000bb1';
const LEAD_RECRUITER = '00000000-0000-7000-8000-000000000bb2';
const RECRUITER_B = '00000000-0000-7000-8000-000000000bb3';

const TENANT_ADMIN_SCOPES = [
  'company:read',
  'company:create',
  'company:edit',
  'company:assign',
  'org:manage',
  'team:manage',
  'company:read:all',
];
const ACCOUNT_MANAGER_SCOPES = ['company:read', 'company:assign', 'team:manage'];
const RECRUITING_MANAGER_SCOPES = ['company:read', 'org:manage'];
const RECRUITER_SCOPES = ['company:read', 'company:create', 'company:edit'];

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'AUTHZ-D4a — team-model substrate proofs, organization routes (org-service, real Postgres 17)',
  () => {
    let container: StartedPostgreSqlContainer;
    let app: INestApplication;
    let module: TestingModule;
    let port = 0;
    let savedEnv: Partial<Record<string, string | undefined>> = {};
    let setupClient: Client;

    let accountManagerJwt: string;
    let recruitingManagerJwt: string;
    let tenantAdminJwt: string;
    let recruiterJwt: string;

    async function signJwt(
      privateKey: SignKey,
      args: { sub: string; tenant_id: string; site_id?: string; scopes: string[] },
    ): Promise<string> {
      const builder = new SignJWT({
        sub: args.sub,
        consumer_type: 'recruiter',
        actor_kind: 'user',
        tenant_id: args.tenant_id,
        authz_version: __authzTestResolver.grant(args.tenant_id, args.sub, args.scopes),
        ...(args.site_id === undefined ? {} : { site_id: args.site_id }),
      })
        .setProtectedHeader({ alg: ALG })
        .setIssuedAt()
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setExpirationTime('1h');
      return builder.sign(privateKey);
    }

    // Seed identity.User rows for the management-edge mechanism (intra-
    // schema FKs require the User rows to exist).
    async function seedIdentityUser(userId: string): Promise<void> {
      await setupClient.query(
        `INSERT INTO identity."User" (id, email, display_name, is_active, updated_at)
         VALUES ($1::uuid, $2, $3, true, CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO NOTHING`,
        [userId, `${userId.slice(-8)}@d4a.test`, `User ${userId.slice(-4)}`],
      );
    }

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();

      setupClient = new Client({ connectionString: url });
      await setupClient.connect();

      for (const p of [
        IDENTITY_INIT,
        IDENTITY_ALLOWED_DOMAIN, IDENTITY_DOMAIN_VERIFICATION, IDENTITY_SLUG, IDENTITY_IDP, IDENTITY_IDP_LC, IDENTITY_IC4_TENANT_KIND,
        IDENTITY_INVITATION_MIG,
        IDENTITY_SITE_AXIS,
        IDENTITY_D4A,
        IDENTITY_PROFILE,
        IDENTITY_SITE_HIERARCHY,
        ...ENTITLEMENT_MIGRATIONS,
      ]) {
        await setupClient.query(readFileSync(p, 'utf8'));
      }

      // Inc-3 PR-3.7 — the global write-freeze interceptor reads identity.Tenant
      // status on every mutation; seed an ACTIVE tenant for each forged tenant_id.
      await ensureWriteFreezeTenant((s) => setupClient.query(s), TENANT_ATS);

      await setupClient.query(
        `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source)
         VALUES ($1::uuid, 'ats', 'PROVISIONING')
         ON CONFLICT (tenant_id, capability) DO NOTHING`,
        [TENANT_ATS],
      );

      // Pre-seed the User rows the D4a mechanisms reference (intra-schema
      // FKs on ManagementEdge / Team / TeamMembership require these).
      for (const u of [
        TENANT_ADMIN,
        ACCOUNT_MANAGER,
        RECRUITING_MANAGER,
        RECRUITER,
        LEAD_RECRUITER,
        RECRUITER_B,
      ]) {
        await seedIdentityUser(u);
      }

      const kp = await generateKeyPair(ALG);
      const publicPem = await exportSPKI(kp.publicKey as never);
      const privateKey: SignKey = kp.privateKey as SignKey;

      savedEnv = {
        DATABASE_URL: process.env['DATABASE_URL'],
        AUTH_AUDIENCE: process.env['AUTH_AUDIENCE'],
        AUTH_PUBLIC_KEY: process.env['AUTH_PUBLIC_KEY'],
      };
      process.env['DATABASE_URL'] = url;
      process.env['AUTH_AUDIENCE'] = AUDIENCE;
      process.env['AUTH_PUBLIC_KEY'] = publicPem;

      tenantAdminJwt = await signJwt(privateKey, {
        sub: TENANT_ADMIN,
        tenant_id: TENANT_ATS,
        site_id: SITE_A,
        scopes: TENANT_ADMIN_SCOPES,
      });
      accountManagerJwt = await signJwt(privateKey, {
        sub: ACCOUNT_MANAGER,
        tenant_id: TENANT_ATS,
        site_id: SITE_A,
        scopes: ACCOUNT_MANAGER_SCOPES,
      });
      recruitingManagerJwt = await signJwt(privateKey, {
        sub: RECRUITING_MANAGER,
        tenant_id: TENANT_ATS,
        site_id: SITE_A,
        scopes: RECRUITING_MANAGER_SCOPES,
      });
      recruiterJwt = await signJwt(privateKey, {
        sub: RECRUITER,
        tenant_id: TENANT_ATS,
        site_id: SITE_A,
        scopes: RECRUITER_SCOPES,
      });

      module = await withOrgCommerceFake(Test.createTestingModule({ imports: [AppModule] }))
        .overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER)
        .useValue(__authzTestResolver)
        .compile();
      app = module.createNestApplication();
      app.use(cookieParser());
      app.useGlobalPipes(
        new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true }),
      );
      await app.init();
      const server = await app.listen(0);
      port = (server.address() as AddressInfo).port;
    }, 240_000);

    afterAll(async () => {
      await app?.close();
      await setupClient?.end();
      await container?.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }, 60_000);

    // -----------------------------------------------------------------------
    // Proof 3 — org:manage many-to-many + transitive walk.
    // -----------------------------------------------------------------------

    it('proof 3 — org:manage many-to-many: a user reports to 2 managers; both edges stored', async () => {
      // RECRUITER_B reports to BOTH RECRUITING_MANAGER and LEAD_RECRUITER.
      for (const manager of [RECRUITING_MANAGER, LEAD_RECRUITER]) {
        const res = await fetch(
          `http://127.0.0.1:${port}/v1/management/edges?site_id=${SITE_A}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${recruitingManagerJwt}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              manager_user_id: manager,
              report_user_id: RECRUITER_B,
            }),
          },
        );
        expect(res.status).toBe(201);
      }

      // Both edges should now exist; the unique constraint is on
      // (manager_user_id, report_user_id) so two managers managing the
      // same report is allowed.
      const rows = await setupClient.query(
        `SELECT manager_user_id FROM identity."ManagementEdge"
         WHERE tenant_id = $1::uuid AND report_user_id = $2::uuid
         ORDER BY manager_user_id`,
        [TENANT_ATS, RECRUITER_B],
      );
      expect(rows.rowCount).toBe(2);
      const managers = rows.rows.map((r) => r.manager_user_id as string).sort();
      expect(managers).toContain(RECRUITING_MANAGER);
      expect(managers).toContain(LEAD_RECRUITER);
    });

    // -----------------------------------------------------------------------
    // Proof 4 — cycle prevention (the load-bearing graph check).
    // -----------------------------------------------------------------------

    it('proof 4 — cycle prevention: self-loop / simple cycle / transitive cycle all rejected', async () => {
      const userA = uuidv7();
      const userB = uuidv7();
      const userC = uuidv7();
      for (const u of [userA, userB, userC]) await seedIdentityUser(u);

      // Case 1: self-loop A → A (degenerate cycle).
      const r1 = await fetch(
        `http://127.0.0.1:${port}/v1/management/edges?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tenantAdminJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ manager_user_id: userA, report_user_id: userA }),
        },
      );
      expect(r1.status).toBe(409);
      const e1 = (await r1.json()) as { error: { code: string; details: { reason: string } } };
      expect(e1.error.code).toBe('MANAGEMENT_CYCLE_REJECTED');
      expect(e1.error.details.reason).toBe('self_loop');

      // Case 2: simple cycle A → B, then attempt B → A.
      const r2a = await fetch(
        `http://127.0.0.1:${port}/v1/management/edges?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tenantAdminJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ manager_user_id: userA, report_user_id: userB }),
        },
      );
      expect(r2a.status).toBe(201);

      const r2b = await fetch(
        `http://127.0.0.1:${port}/v1/management/edges?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tenantAdminJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ manager_user_id: userB, report_user_id: userA }),
        },
      );
      expect(r2b.status).toBe(409);
      const e2 = (await r2b.json()) as { error: { code: string; details: { reason: string } } };
      expect(e2.error.code).toBe('MANAGEMENT_CYCLE_REJECTED');
      expect(e2.error.details.reason).toBe('cycle');

      // Case 3: transitive cycle A → B → C, then attempt C → A.
      const r3a = await fetch(
        `http://127.0.0.1:${port}/v1/management/edges?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tenantAdminJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ manager_user_id: userB, report_user_id: userC }),
        },
      );
      expect(r3a.status).toBe(201);

      // Now A → B → C exists. Attempt C → A: would close the loop.
      const r3b = await fetch(
        `http://127.0.0.1:${port}/v1/management/edges?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tenantAdminJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ manager_user_id: userC, report_user_id: userA }),
        },
      );
      expect(r3b.status).toBe(409);
      const e3 = (await r3b.json()) as { error: { code: string } };
      expect(e3.error.code).toBe('MANAGEMENT_CYCLE_REJECTED');
    });

    // -----------------------------------------------------------------------
    // Proof 5 — team:manage: create team + 2 pods per user + AM-anchor.
    //           (Multi-client ownership — /v1/teams/:id/clients — is a
    //           libs/company route: see the ats-service half.)
    // -----------------------------------------------------------------------

    it('proof 5 — team:manage: AM creates 2 pods; a user belongs to both', async () => {
      // AM creates two pods, AM-anchored via owner_user_id.
      const podAlphaRes = await fetch(
        `http://127.0.0.1:${port}/v1/teams?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accountManagerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: 'Pod Alpha', owner_user_id: ACCOUNT_MANAGER }),
        },
      );
      expect(podAlphaRes.status).toBe(201);
      const podAlpha = (await podAlphaRes.json()) as { id: string; owner_user_id: string };
      expect(podAlpha.owner_user_id).toBe(ACCOUNT_MANAGER);

      const podBetaRes = await fetch(
        `http://127.0.0.1:${port}/v1/teams?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accountManagerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: 'Pod Beta', owner_user_id: ACCOUNT_MANAGER }),
        },
      );
      expect(podBetaRes.status).toBe(201);
      const podBeta = (await podBetaRes.json()) as { id: string };

      // RECRUITER joins BOTH pods (many-to-many membership).
      for (const podId of [podAlpha.id, podBeta.id]) {
        const res = await fetch(
          `http://127.0.0.1:${port}/v1/teams/${podId}/members?site_id=${SITE_A}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accountManagerJwt}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ user_id: RECRUITER }),
          },
        );
        expect(res.status).toBe(201);
      }
      const memberships = await setupClient.query(
        `SELECT team_id FROM identity."TeamMembership"
         WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
        [TENANT_ATS, RECRUITER],
      );
      expect(memberships.rowCount).toBe(2);
    });

    // -----------------------------------------------------------------------
    // Proof 6 — mechanism guard sweep (organization routes).
    // -----------------------------------------------------------------------

    it('proof 6 — mechanism guard sweep: each scope gates its mechanism; unauthorized rejected (org routes)', async () => {
      // Recruiter (no org:manage / team:manage) is rejected on each
      // organization mechanism endpoint.
      const refusals = [
        {
          method: 'POST',
          path: `/v1/management/edges`,
          body: { manager_user_id: RECRUITING_MANAGER, report_user_id: RECRUITER_B },
        },
        {
          method: 'POST',
          path: `/v1/teams`,
          body: { name: 'Recruiter-Created Pod', owner_user_id: RECRUITER },
        },
      ];
      for (const r of refusals) {
        const res = await fetch(
          `http://127.0.0.1:${port}${r.path}?site_id=${SITE_A}`,
          {
            method: r.method,
            headers: {
              Authorization: `Bearer ${recruiterJwt}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(r.body),
          },
        );
        expect(res.status, `recruiter expected 403 on ${r.method} ${r.path}`).toBe(403);
      }

      // AM has company:assign + team:manage (not org:manage).
      const r2 = await fetch(
        `http://127.0.0.1:${port}/v1/management/edges?site_id=${SITE_A}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accountManagerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            manager_user_id: RECRUITING_MANAGER,
            report_user_id: RECRUITER,
          }),
        },
      );
      expect(r2.status).toBe(403); // AM does NOT have org:manage.
    });
  },
);
