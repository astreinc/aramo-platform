import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { APP_FILTER } from '@nestjs/core';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import cookieParser from 'cookie-parser';
import { SignJWT, importPKCS8 } from 'jose';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import {
  ARAMO_POSTGRES_TEST_IMAGE,
  AramoExceptionFilter,
  CommonModule,
  RequestIdMiddleware,
  ENTITLEMENT_PROVENANCE_MIGRATION,
  type InMemoryOrgService,
} from '@aramo/common';
import { AuthModule, EFFECTIVE_AUTHORIZATION_RESOLVER, PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { EntitlementModule } from '@aramo/entitlement';
import { Client } from 'pg';

import { CognitoAdminService } from '../app/platform/cognito/cognito-admin.service.js';
import { PlatformController } from '../app/platform/platform.controller.js';
import { PlatformInvitationService } from '../app/platform/platform-invitation.service.js';
import { TenantPolicyProvisioningService } from '../app/platform/tenant-policy-provisioning.service.js';

import { ConfigurableAuthzResolver } from './support/configurable-authz-resolver.js';
import { newPlatformOrgFake, platformOrgFakeProviders } from './support/org-contract-fake.js';
import { generateTestKeyPair } from './test-keys.js';

// Inc-3 PR-3.8 Workstream A — the operator dashboard endpoint HTTP integration
// spec. Drives GET /platform/dashboard end-to-end through the real JwtAuthGuard +
// RolesGuard + controller.
//
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-8 (S7) — the
// dashboard is org-service's operator-console read (ORG_PLATFORM_CONSOLE dashboard,
// caller platform). platform-admin forwards the request and returns org-service's
// answer unchanged; the aggregation itself (sentinel excluded from status_counts,
// zero-fill, PROVISIONED oldest-first, the invited flag derived from the
// tenant.owner_invite.sent audit row, reason codes lifted from the payload) is
// org-service's and is covered by its own specs. Here the organization facts are
// seeded on the shared contract fake, and the spec proves the consumer half: the
// answer passes through unchanged (status_counts, onboarding with the invited flag,
// recent_activity with tenant names and reason codes) and the scope gate (missing
// platform:tenant:read → 403, org-service never asked). Docker-gated
// (ARAMO_RUN_INTEGRATION): the entitlement store PlatformInvitationService needs is
// real Postgres.

const ENTITLEMENT_DDL_STATEMENTS: ReadonlyArray<string> = [
  'CREATE SCHEMA IF NOT EXISTS entitlement',
  `CREATE TYPE entitlement."Capability" AS ENUM ('core', 'ats', 'portal', 'sourcing')`,
  `CREATE TABLE IF NOT EXISTS entitlement."TenantEntitlement" (
     tenant_id   uuid NOT NULL,
     capability  entitlement."Capability" NOT NULL,
     granted_at  timestamptz(6) NOT NULL DEFAULT now(),
     PRIMARY KEY (tenant_id, capability)
   )`,
];

function splitDdl(sql: string): string[] {
  return sql.replace(/--[^\n]*$/gm, '').split(/;\s*\n/);
}

const READ_ONLY_SCOPES = ['platform:tenant:read'];
const NON_READ_SCOPES = ['platform:tenant:provision'];

async function signJwt(args: {
  privatePem: string;
  audience: string;
  sub: string;
  scopes: string[];
}): Promise<string> {
  const key = await importPKCS8(args.privatePem, 'RS256');
  // Fixed iat/exp (the harness forbids argless Date.now via other tools, but a
  // spec runs under Node — still, pin the window explicitly for determinism).
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    consumer_type: 'platform',
    actor_kind: 'user',
    tenant_id: PLATFORM_TENANT_SENTINEL_ID,
    authz_version: __authzResolver.grant(PLATFORM_TENANT_SENTINEL_ID, args.sub, args.scopes),
  })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer('Aramo Core Auth')
    .setAudience(args.audience)
    .setSubject(args.sub)
    .setIssuedAt(now)
    .setExpirationTime(now + 900)
    .sign(key);
}

// HF-AUTH-1 — MODE A resolver: each token declares its scopes via grant().
const __authzResolver = new ConfigurableAuthzResolver();

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'apps/platform-admin — operator dashboard HTTP surface (real Postgres)',
  () => {
    let container: StartedPostgreSqlContainer;
    let module: TestingModule;
    let app: INestApplication;
    let org: InMemoryOrgService;
    let savedEnv: Partial<Record<string, string | undefined>> = {};
    const audience = 'aramo-platform-test';
    let privatePem: string;
    let publicPem: string;
    const SUPER_ADMIN_USER_ID = uuidv7();

    function seedTenant(args: {
      name: string;
      status: string;
      created_at?: Date;
      owner_invite_sent?: boolean;
    }): string {
      const id = uuidv7();
      org.seedTenant({
        tenant_id: id,
        name: args.name,
        status: args.status,
        owner_invite_sent: args.owner_invite_sent ?? false,
        ...(args.created_at === undefined ? {} : { created_at: args.created_at }),
      });
      return id;
    }

    function seedAudit(args: {
      tenant_id: string;
      event_type: string;
      payload: Record<string, unknown>;
      created_at: Date;
    }): void {
      org.auditEvents.push({
        id: uuidv7(),
        caller: 'platform',
        tenant_id: args.tenant_id,
        actor_id: SUPER_ADMIN_USER_ID,
        actor_type: 'user',
        event_type: args.event_type,
        subject_id: args.tenant_id,
        event_payload: args.payload,
        request_id: null,
        created_at: args.created_at,
      });
    }

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();

      // Only the entitlement store is a database here; the organization facts are org-service's (the fake).
      const setup = new Client({ connectionString: url });
      await setup.connect();
      for (const stmt of [...ENTITLEMENT_DDL_STATEMENTS, ...splitDdl(readFileSync(resolve(__dirname, '../../../..', ENTITLEMENT_PROVENANCE_MIGRATION), 'utf8'))]) {
        const t = stmt.trim();
        if (t.length === 0) continue;
        await setup.query(t);
      }
      await setup.end();

      const keys = generateTestKeyPair();
      privatePem = keys.privatePem;
      publicPem = keys.publicPem;
      savedEnv = {
        DATABASE_URL: process.env['DATABASE_URL'],
        AUTH_AUDIENCE: process.env['AUTH_AUDIENCE'],
        AUTH_PUBLIC_KEY: process.env['AUTH_PUBLIC_KEY'],
      };
      process.env['DATABASE_URL'] = url;
      process.env['AUTH_AUDIENCE'] = audience;
      process.env['AUTH_PUBLIC_KEY'] = publicPem;

      org = newPlatformOrgFake();
      org.seedTenant({ tenant_id: PLATFORM_TENANT_SENTINEL_ID, name: 'Aramo Platform', status: 'ACTIVE' });

      // Status spread (non-sentinel): 3 PROVISIONED, 2 ACTIVE, 1 SUSPENDED, 1 CLOSED.
      const oldest = new Date('2026-01-01T00:00:00.000Z');
      const mid = new Date('2026-03-01T00:00:00.000Z');
      const newest = new Date('2026-05-01T00:00:00.000Z');
      seedTenant({ name: 'Onboarding Oldest Co', status: 'PROVISIONED', created_at: oldest, owner_invite_sent: true });
      seedTenant({ name: 'Onboarding Mid Co', status: 'PROVISIONED', created_at: mid });
      seedTenant({ name: 'Onboarding Newest Co', status: 'PROVISIONED', created_at: newest });
      seedTenant({ name: 'Active One Co', status: 'ACTIVE' });
      const activeTwo = seedTenant({ name: 'Active Two Co', status: 'ACTIVE' });
      const suspendedCo = seedTenant({ name: 'Suspended Co', status: 'SUSPENDED' });
      seedTenant({ name: 'Closed Co', status: 'CLOSED' });

      // Recent activity across the estate (oldest first; the fake answers newest-first).
      seedAudit({
        tenant_id: suspendedCo,
        event_type: 'tenant.suspended',
        payload: { reason_code: 'ops_hold' },
        created_at: new Date('2026-06-10T00:00:00.000Z'),
      });
      seedAudit({
        tenant_id: activeTwo,
        event_type: 'tenant.activated',
        payload: {},
        created_at: new Date('2026-06-11T00:00:00.000Z'),
      });

      module = await Test.createTestingModule({
        imports: [
          CommonModule,
          AuthModule,
          AuthorizationModule,
          EntitlementModule,
        ],
        controllers: [PlatformController],
        providers: [
          PlatformInvitationService,
          // ADR-0024 PR-4a-2 — stub the template-copy dep; this spec does not
          // provision, so no PolicyStore/template is exercised.
          {
            provide: TenantPolicyProvisioningService,
            useValue: { publishDefaultLifecyclePackage: async () => undefined },
          },
          CognitoAdminService,
          // HF-AUTH-1 — bind the MODE A resolver so the guard hydrates scopes.
          { provide: EFFECTIVE_AUTHORIZATION_RESOLVER, useValue: __authzResolver },
          { provide: APP_FILTER, useClass: AramoExceptionFilter },
          // D-7(b) (LOCKED) R-3 + R-4 — the organization reads and writes are org-service's contracts, bound to
          // the shared contract fake (the token scopes stay this spec's ConfigurableAuthzResolver).
          ...platformOrgFakeProviders(org, { authorization: false }),
        ],
      })
        .overrideProvider(CognitoAdminService)
        .useValue({
          adminCreateUser: async () => ({ cognito_sub: 'x' }),
          adminGetUser: async () => null,
          adminDeleteUser: async () => undefined,
          adminResendInvite: async () => undefined,
        })
        .compile();

      app = module.createNestApplication();
      app.use(cookieParser());
      app.use(
        (req: { headers: Record<string, string> }, _res: unknown, next: () => void) => {
          const mw = new RequestIdMiddleware();
          mw.use(req as never, _res as never, next);
        },
      );
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
        }),
      );
      await app.init();
    }, 120_000);

    afterAll(async () => {
      await app.close();
      await container.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }, 30_000);

    function jwt(scopes: string[]): Promise<string> {
      return signJwt({ privatePem, audience, sub: SUPER_ADMIN_USER_ID, scopes });
    }

    const server = (): ReturnType<INestApplication['getHttpServer']> =>
      app.getHttpServer();

    const dashboardCalls = (): number =>
      org.calls.filter((c) => c.port === 'platformConsole' && c.method === 'dashboard').length;

    it("status_counts — org-service's counts are returned unchanged (one console read)", async () => {
      const token = await jwt(READ_ONLY_SCOPES);
      const before = dashboardCalls();
      const res = await request(server())
        .get('/platform/dashboard')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      expect(dashboardCalls()).toBe(before + 1);

      const by = new Map(
        (res.body.status_counts as { status: string; count: number }[]).map((c) => [c.status, c.count]),
      );
      // The fake counts every seeded tenant (the sentinel included); org-service's own
      // specs cover the sentinel exclusion and the zero-fill.
      expect(by.get('PROVISIONED')).toBe(3);
      expect(by.get('ACTIVE')).toBe(3);
      expect(by.get('SUSPENDED')).toBe(1);
      expect(by.get('CLOSED')).toBe(1);
    });

    it('onboarding — PROVISIONED tenants with the invited flag, as org-service answers', async () => {
      const token = await jwt(READ_ONLY_SCOPES);
      const res = await request(server())
        .get('/platform/dashboard')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);

      const onboarding: {
        tenant_id: string;
        name: string;
        created_at: string;
        invited: boolean;
      }[] = res.body.onboarding;
      expect(onboarding.map((o) => [o.name, o.invited, o.created_at])).toEqual([
        ['Onboarding Oldest Co', true, '2026-01-01T00:00:00.000Z'],
        ['Onboarding Mid Co', false, '2026-03-01T00:00:00.000Z'],
        ['Onboarding Newest Co', false, '2026-05-01T00:00:00.000Z'],
      ]);
    });

    it('recent_activity — tenant names and reason codes pass through, newest-first', async () => {
      const token = await jwt(READ_ONLY_SCOPES);
      const res = await request(server())
        .get('/platform/dashboard')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);

      const activity: {
        event_type: string;
        tenant_name: string | null;
        actor_type: string;
        reason_code: string | null;
        created_at: string;
      }[] = res.body.recent_activity;
      expect(activity.map((a) => [a.event_type, a.tenant_name, a.actor_type, a.reason_code, a.created_at])).toEqual([
        ['tenant.activated', 'Active Two Co', 'user', null, '2026-06-11T00:00:00.000Z'],
        ['tenant.suspended', 'Suspended Co', 'user', 'ops_hold', '2026-06-10T00:00:00.000Z'],
      ]);
    });

    it('scope gate — a platform token without platform:tenant:read is refused 403 before any org-service read', async () => {
      const token = await jwt(NON_READ_SCOPES);
      const before = dashboardCalls();
      const res = await request(server())
        .get('/platform/dashboard')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(403);
      // Refused at the gate: org-service is never asked.
      expect(dashboardCalls()).toBe(before);
    });
  },
);
