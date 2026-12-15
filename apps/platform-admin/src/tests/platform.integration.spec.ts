import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { APP_FILTER } from '@nestjs/core';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import cookieParser from 'cookie-parser';
import { SignJWT, importPKCS8 } from 'jose';
import { Client } from 'pg';
import request from 'supertest';
import { v7 as uuidv7 } from 'uuid';
import {
  ARAMO_POSTGRES_TEST_IMAGE,
  AramoExceptionFilter,
  CommonModule,
  RequestIdMiddleware,
  ENTITLEMENT_PROVENANCE_MIGRATION,
  orgFakeRefusal,
} from '@aramo/common';
import { AuthModule, EFFECTIVE_AUTHORIZATION_RESOLVER, PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { EntitlementModule, EntitlementRepository } from '@aramo/entitlement';
import {
  ORG_PLATFORM_COMMANDS,
  ORG_PLATFORM_CONSOLE,
  type OrgPlatformCommands,
  type OrgPlatformConsole,
} from '@aramo/org-connections';

import { CognitoAdminService } from '../app/platform/cognito/cognito-admin.service.js';
import { PlatformController } from '../app/platform/platform.controller.js';
import { PlatformInvitationService } from '../app/platform/platform-invitation.service.js';
import { TenantPolicyProvisioningService } from '../app/platform/tenant-policy-provisioning.service.js';

import { ConfigurableAuthzResolver } from './support/configurable-authz-resolver.js';
import { newPlatformOrgFake, platformOrgFakeProviders } from './support/org-contract-fake.js';
import { generateTestKeyPair } from './test-keys.js';

// AUTHZ-2 §5 integration proofs (the HTTP surface, real entitlement store, mocked
// Cognito): proofs 1, 2, 3, 4, 5, 6 (tier-separation directions + provisioning +
// Cognito-failure + Tenant-Owner-first + multi-role + idempotency), IC-1 / IC-2 /
// IC-3 / IC-4 and D-AUTHZ-PLATFORM-INVITE-1 at the console surface.
//
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-4 + R-8 (S7)
// — every organization read of the console is org-service's operator-console
// contract (ORG_PLATFORM_CONSOLE: provisionPrecheck / invitePrecheck / tenants …)
// and every organization write an org-service command (ORG_PLATFORM_COMMANDS:
// provisionTenant / createUser / rejectCrossTenantInvitation / recordOwnerInviteSent;
// ORG_IDENTITY_COMMANDS roles/replace), caller platform. Here they are bound to the
// shared contract fake (@aramo/common InMemoryOrgService); no identity schema is
// loaded. This spec proves platform-admin's half of each flow: what it asks
// org-service for, in which order relative to Cognito and the entitlement grant,
// that an org-service refusal is re-raised unchanged with no Cognito side effect
// (or with the Cognito compensation of exactly the identity this operation minted),
// and the console's own refusals (tier, scope, DTO allow-list, PERSONAL capability
// set, platform-admin email domain). The organization rules themselves — the
// owner's tenant_owner + tenant_admin role set, the allowed_domain derivation, slug
// normalization and the reserved-slug list, the personal-domain refusal, one User per
// email (EMAIL_UNAVAILABLE), the D5 invertible-union refusal, the authorization
// baseline, the identity audit events and the Sign role entitlement check — are
// org-service's and covered by its own specs (R-8 owner coverage). A refusal that
// org-service would raise is injected on the fake (orgRefusesNext) with org-service's
// envelope (code, status, details).

function splitDdl(sql: string): string[] {
  return sql.replace(/--[^\n]*$/gm, '').split(/;\s*\n/);
}

// Entitlement DDL as discrete statements (the entitlement store is the one database
// this spec still needs: PlatformInvitationService grants the capabilities itself).
const ENTITLEMENT_DDL_STATEMENTS: ReadonlyArray<string> = [
  'CREATE SCHEMA IF NOT EXISTS entitlement',
  // IC-3 PR-7 — `sign` is part of the live enum (20260923173000_add_esign_capability).
  `CREATE TYPE entitlement."Capability" AS ENUM ('core', 'ats', 'portal', 'sourcing', 'sign')`,
  `CREATE TABLE IF NOT EXISTS entitlement."TenantEntitlement" (
     tenant_id   uuid NOT NULL,
     capability  entitlement."Capability" NOT NULL,
     granted_at  timestamptz(6) NOT NULL DEFAULT now(),
     PRIMARY KEY (tenant_id, capability)
   )`,
  `CREATE INDEX IF NOT EXISTS "TenantEntitlement_tenant_id_idx" ON entitlement."TenantEntitlement" (tenant_id)`,
];

async function signJwt(args: {
  privatePem: string;
  audience: string;
  sub: string;
  consumer_type: string;
  tenant_id: string;
  scopes: string[];
  actor_kind?: 'user' | 'service_account' | 'system';
}): Promise<string> {
  const key = await importPKCS8(args.privatePem, 'RS256');
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    consumer_type: args.consumer_type,
    actor_kind: args.actor_kind ?? 'user',
    tenant_id: args.tenant_id,
    authz_version: __authzResolver.grant(args.tenant_id, args.sub, args.scopes),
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

// IC-3 PR-7 — ATS projection spies (see the providers block).
const policyPublishSpy = vi.fn(async (_tenantId: string) => undefined);

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'apps/platform-admin — integration (Pattern A invitation flow, real Postgres, mocked Cognito)',
  () => {
    let container: StartedPostgreSqlContainer;
    let module: TestingModule;
    let app: INestApplication;
    // D-7(b) (LOCKED) R-8 / S7 — org-service's answers come from the shared contract fake (no identity tables).
    const org = newPlatformOrgFake();
    let savedEnv: Partial<Record<string, string | undefined>> = {};
    const audience = 'aramo-platform-test';
    let privatePem: string;
    let publicPem: string;

    const cognitoStore = new Map<string, string>();
    const cognitoMock = {
      adminCreateUser: vi.fn(async (args: { pool: string; email: string }) => {
        if (cognitoStore.has(args.email)) {
          throw new Error('UsernameExistsException');
        }
        const sub = `cog-${args.pool}-${uuidv7()}`;
        cognitoStore.set(args.email, sub);
        return { cognito_sub: sub };
      }),
      adminGetUser: vi.fn(async (args: { pool: string; email: string }) => {
        const sub = cognitoStore.get(args.email);
        return sub === undefined ? null : { cognito_sub: sub };
      }),
      adminDeleteUser: vi.fn(async (args: { pool: string; email: string }) => {
        cognitoStore.delete(args.email);
      }),
    };

    const SUPER_ADMIN_USER_ID = uuidv7();

    // The console's organization ports (the fake's facades, as bound in the module below).
    let orgConsole: OrgPlatformConsole;
    let orgCommands: OrgPlatformCommands;

    /** org-service refuses the NEXT call of `method` with its envelope (the owner's rule is covered by its specs). */
    function orgRefusesNext(
      port: 'console' | 'commands',
      method: string,
      code: Parameters<typeof orgFakeRefusal>[0],
      status: number,
      details: Record<string, unknown> = {},
    ): { mock: { calls: unknown[][] } } {
      const target = (port === 'console' ? orgConsole : orgCommands) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      return vi.spyOn(target, method).mockRejectedValueOnce(orgFakeRefusal(code, `org-service refused (${String(code)})`, status, details));
    }

    const callsOf = (method: string) => org.calls.filter((c) => (c.port === 'platformCommands' || c.port === 'platformConsole' || c.port === 'commands') && c.method === method);
    const userByEmail = (email: string) => [...org.users.values()].find((u) => u.email.toLowerCase() === email.toLowerCase());
    const tenantByName = (name: string) => [...org.tenants.values()].find((t) => t.name === name);

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();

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
        AUTH_COGNITO_TENANT_USER_POOL_ID:
          process.env['AUTH_COGNITO_TENANT_USER_POOL_ID'],
        AUTH_COGNITO_PLATFORM_USER_POOL_ID:
          process.env['AUTH_COGNITO_PLATFORM_USER_POOL_ID'],
      };
      process.env['DATABASE_URL'] = url;
      process.env['AUTH_AUDIENCE'] = audience;
      process.env['AUTH_PUBLIC_KEY'] = publicPem;
      process.env['AUTH_COGNITO_TENANT_USER_POOL_ID'] = 'test-tenant-pool';
      process.env['AUTH_COGNITO_PLATFORM_USER_POOL_ID'] = 'test-platform-pool';

      // The sentinel platform tenant and its super_admin operator (Lead ruling 2 B1; IC-1 PR-3).
      org.seedTenant({ tenant_id: PLATFORM_TENANT_SENTINEL_ID, name: 'Aramo Platform', status: 'ACTIVE' });
      org.seedUser({ user_id: SUPER_ADMIN_USER_ID, tenant_id: PLATFORM_TENANT_SENTINEL_ID, email: 'sa@aramo.platform', display_name: 'Super Admin' });
      org.seedMembership({ tenant_id: PLATFORM_TENANT_SENTINEL_ID, user_id: SUPER_ADMIN_USER_ID, role_keys: ['super_admin'] });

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
          // IC-3 PR-7 — the ATS projection is a SPY so the Sign-only proof can
          // assert it never runs for a tenant without the ats capability.
          {
            provide: TenantPolicyProvisioningService,
            useValue: { publishDefaultLifecyclePackage: policyPublishSpy },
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
        .useValue(cognitoMock)
        .compile();
      orgConsole = module.get<OrgPlatformConsole>(ORG_PLATFORM_CONSOLE);
      orgCommands = module.get<OrgPlatformCommands>(ORG_PLATFORM_COMMANDS);

      app = module.createNestApplication();
      app.use(cookieParser());
      app.use((req: { headers: Record<string, string> }, _res: unknown, next: () => void) => {
        const mw = new RequestIdMiddleware();
        mw.use(req as never, _res as never, next);
      });
      // The production request pipe (apps/platform-admin/src/main.ts): the DTO guards (D-AUTHZ-PLATFORM-INVITE-1's
      // role_keys allow-list among them) refuse a body before the controller, so before any org-service call.
      app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
      await app.init();
    }, 120_000);

    afterAll(async () => {
      await app.close();
      await container.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }, 30_000);

    async function platformJwt(scopes?: string[]): Promise<string> {
      return signJwt({
        privatePem,
        audience,
        sub: SUPER_ADMIN_USER_ID,
        consumer_type: 'platform',
        tenant_id: PLATFORM_TENANT_SENTINEL_ID,
        scopes: scopes ?? [
          'platform:tenant:provision',
          'platform:tenant:read',
          'platform:admin:invite',
        ],
      });
    }

    async function tenantJwt(scopes: string[] = ['talent:read']): Promise<string> {
      return signJwt({
        privatePem,
        audience,
        sub: uuidv7(),
        consumer_type: 'recruiter',
        tenant_id: '01900000-0000-7000-8000-000000000001',
        scopes,
      });
    }

    // -------------------------------------------------------------------
    // Proof 1 — Tier separation tripwire (DDR §13.1), both directions.
    // -------------------------------------------------------------------
    it('proof 1.A — TENANT token at platform route returns 403 (tenant->platform tripwire)', async () => {
      const token = await tenantJwt(['talent:read', 'requisition:read']);
      const res = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Should Not Provision', owner_email: 'x@y.io' });
      expect(res.status).toBe(403);
      expect(res.body?.error?.code).toBe('INSUFFICIENT_PERMISSIONS');
    });

    it('proof 1.B — PLATFORM token without required scope is rejected at the scope guard (platform-namespace partition)', async () => {
      const token = await platformJwt([]);
      const res = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'NewCo', owner_email: 'o@new.co' });
      expect(res.status).toBe(403);
      expect(res.body?.error?.code).toBe('INSUFFICIENT_PERMISSIONS');
    });

    // -------------------------------------------------------------------
    // Proof 2 — Tenant provisioning + entitlement seed + Tenant-Owner invite.
    // -------------------------------------------------------------------
    it('proof 2 — POST /platform/tenants: org pre-check → Cognito → org provision (with the Cognito sub) → entitlements → owner-invite record', async () => {
      const token = await platformJwt();
      const res = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({
          name: 'Acme Corp',
          owner_email: 'owner@acme.corp',
          owner_display_name: 'Acme Owner',
        });
      expect(res.status).toBe(201);
      expect(res.body.tenant_id).toBeDefined();
      expect(res.body.tenant_name).toBe('Acme Corp');
      expect(res.body.owner_email).toBe('owner@acme.corp');
      expect(res.body.invitation_sent).toBe(true);
      expect(res.body.capabilities.sort()).toEqual(['ats', 'core', 'portal']);

      expect(cognitoMock.adminCreateUser).toHaveBeenCalledWith(
        expect.objectContaining({ pool: 'tenant', email: 'owner@acme.corp' }),
      );

      const tenantId = res.body.tenant_id as string;
      // org-service was asked to pre-check, then to provision with the minted Cognito sub.
      expect(callsOf('provisionPrecheck').at(-1)?.args).toMatchObject({ name: 'Acme Corp', owner_email: 'owner@acme.corp', slug: null, kind: 'BUSINESS' });
      expect(callsOf('provisionTenant').at(-1)?.args).toMatchObject({
        name: 'Acme Corp',
        owner_email: 'owner@acme.corp',
        owner_display_name: 'Acme Owner',
        provider_subject: cognitoStore.get('owner@acme.corp'),
        kind: 'BUSINESS',
        invitation_sent: true,
        actor_user_id: SUPER_ADMIN_USER_ID,
      });
      expect(org.tenants.get(tenantId)?.name).toBe('Acme Corp');
      expect(userByEmail('owner@acme.corp')?.user_id).toBe(res.body.owner_user_id);
      const entitled = await module.get(EntitlementRepository).getCapabilities(tenantId);
      expect([...entitled].sort()).toEqual(['ats', 'core', 'portal']);
      // The first owner invite is recorded on the tenant (org-service's command).
      expect(callsOf('recordOwnerInviteSent').at(-1)?.args).toMatchObject({ tenant_id: tenantId, owner_user_id: res.body.owner_user_id, reason: 'first_send' });
    });

    // IC-2 PR-4 (F-4) — optional slug at console provisioning: forwarded to org-service's
    // pre-check and provision (its gate normalizes it and refuses a reserved slug, owner
    // coverage); a refusal is raised BEFORE Cognito; omitted → null.
    it('IC-2 PR-4 (F-4) — POST /platform/tenants forwards the slug; org-service refusing it (400 reserved_slug) → no provision, no Cognito user', async () => {
      const token = await platformJwt();
      const ok = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Slugged Corp', owner_email: 'owner@slugged.corp', slug: 'slugged-corp' });
      expect(ok.status).toBe(201);
      expect(callsOf('provisionTenant').at(-1)?.args).toMatchObject({ name: 'Slugged Corp', slug: 'slugged-corp' });
      expect(org.tenants.get(ok.body.tenant_id)?.slug).toBe('slugged-corp');

      const callsBefore = cognitoMock.adminCreateUser.mock.calls.length;
      const provisionsBefore = callsOf('provisionTenant').length;
      orgRefusesNext('console', 'provisionPrecheck', 'VALIDATION_ERROR', 400, { reason: 'reserved_slug', field: 'subdomain' });
      const reserved = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Reserved Corp', owner_email: 'owner@reserved.corp', slug: 'admin' });
      expect(reserved.status).toBe(400);
      expect(reserved.body.error.code).toBe('VALIDATION_ERROR');
      expect(reserved.body.error.details.reason).toBe('reserved_slug');
      expect(cognitoMock.adminCreateUser.mock.calls.length).toBe(callsBefore);
      expect(callsOf('provisionTenant').length).toBe(provisionsBefore);
      expect(tenantByName('Reserved Corp')).toBeUndefined();

      const noSlug = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Unslugged Corp', owner_email: 'owner@unslugged.corp' });
      expect(noSlug.status).toBe(201);
      expect(callsOf('provisionTenant').at(-1)?.args).toMatchObject({ name: 'Unslugged Corp', slug: null });
      expect(org.tenants.get(noSlug.body.tenant_id)?.slug).toBeNull();
    });

    // Domain-Enforcement P1 — reject-personal at provision. The personal-domain rule is
    // org-service's pre-check (owner coverage); platform-admin runs that pre-check BEFORE
    // AdminCreateUser, so no temp-password email goes to the personal address.
    it('proof 7 — org-service refusing a personal owner email (gmail) → 400 personal_email_not_allowed; no tenant, no Cognito', async () => {
      const token = await platformJwt();
      cognitoMock.adminCreateUser.mockClear();
      orgRefusesNext('console', 'provisionPrecheck', 'VALIDATION_ERROR', 400, { reason: 'personal_email_not_allowed' });
      const res = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({
          name: 'Personal Co',
          owner_email: 'founder@gmail.com',
          owner_display_name: 'Personal Founder',
        });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details?.reason).toBe('personal_email_not_allowed');
      // No Cognito side-effect (pre-check ran BEFORE AdminCreateUser).
      expect(cognitoMock.adminCreateUser).not.toHaveBeenCalled();
      expect(tenantByName('Personal Co')).toBeUndefined();
    });

    // -------------------------------------------------------------------
    // Proof 4 — Tenant Owner first.
    // -------------------------------------------------------------------
    it("proof 4 — the provisioned tenant's first user (org-service's answer) is the response's owner and holds tenant_owner", async () => {
      const token = await platformJwt();
      const res = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Globex', owner_email: 'owner@globex.io' });
      expect(res.status).toBe(201);
      const owner = userByEmail('owner@globex.io');
      expect(owner?.user_id).toBe(res.body.owner_user_id);
      expect(org.roleKeysOf(res.body.tenant_id, res.body.owner_user_id)).toContain('tenant_owner');
      expect(org.ownerOf(res.body.tenant_id)).toBe(res.body.owner_user_id);
    });

    // -------------------------------------------------------------------
    // Proof 6 — Idempotency: same-name re-provision returns 409.
    // -------------------------------------------------------------------
    it('proof 6 — re-provisioning the same tenant name returns 409 TENANT_ALREADY_EXISTS (org-service pre-check), no Cognito call', async () => {
      const token = await platformJwt();
      cognitoMock.adminCreateUser.mockClear();
      const res = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Acme Corp', owner_email: 'other@acme.corp' });
      expect(res.status).toBe(409);
      expect(res.body?.error?.code).toBe('TENANT_ALREADY_EXISTS');
      expect(cognitoMock.adminCreateUser).not.toHaveBeenCalled();
    });

    // -------------------------------------------------------------------
    // Proof 3 — Cognito-provisioning failure surfaces COGNITO_PROVISION_FAILED.
    // -------------------------------------------------------------------
    it('proof 3 — Cognito AdminCreateUser failure surfaces COGNITO_PROVISION_FAILED 502; org-service is never asked to provision', async () => {
      cognitoMock.adminCreateUser.mockImplementationOnce(async () => {
        throw new Error('Cognito unavailable');
      });
      const provisionsBefore = callsOf('provisionTenant').length;
      const token = await platformJwt();
      const res = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Fail Co', owner_email: 'will@fail.io' });
      expect(res.status).toBe(502);
      expect(res.body?.error?.code).toBe('COGNITO_PROVISION_FAILED');
      expect(callsOf('provisionTenant').length).toBe(provisionsBefore);
      expect(tenantByName('Fail Co')).toBeUndefined();
    });

    // IC-2 PR-5 — a platform operator cannot grant platform-operator authority
    // to a non-sentinel tenant membership: super_admin is refused at the DTO
    // allow-list (400 VALIDATION_ERROR), no org-service call, no Cognito call.
    it('IC-2 PR-5 — inviting super_admin INTO a non-sentinel tenant → 400, no org-service write, zero Cognito calls', async () => {
      const provToken = await platformJwt();
      const provRes = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ name: 'NoSuperCo', owner_email: 'owner@nosuper.co' });
      expect(provRes.status).toBe(201);
      const tenantId = provRes.body.tenant_id;
      const callsBefore = cognitoMock.adminCreateUser.mock.calls.length;
      const createsBefore = callsOf('createUser').length;
      const res = await request(app.getHttpServer())
        .post(`/platform/tenants/${tenantId}/invitations`)
        .set('Authorization', `Bearer ${provToken}`)
        .send({ email: 'ops@nosuper.co', role_keys: ['recruiter', 'super_admin'] });
      expect(res.status).toBe(400);
      expect(res.body?.error?.code).toBe('VALIDATION_ERROR');
      expect(cognitoMock.adminCreateUser.mock.calls.length).toBe(callsBefore);
      expect(callsOf('createUser').length).toBe(createsBefore);
      expect(userByEmail('ops@nosuper.co')).toBeUndefined();
    });

    // IC-3 PR-7 — product-neutral provisioning: Sign-only → [core, sign] asked of
    // org-service and granted, no ATS projection. (The owner's tenant_owner +
    // tenant_admin role set and the authorization baseline are org-service's.)
    it('IC-3 PR-7 — Sign-only provisioning ([sign]): org-service provisions with [core, sign]; entitlements [core, sign]; NO ATS projection; tenant PROVISIONED', async () => {
      policyPublishSpy.mockClear();
      const token = await platformJwt();
      const res = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'SignOnly Corp', owner_email: 'owner@signonly.corp', capabilities: ['sign'] });
      expect(res.status).toBe(201);
      expect(res.body.capabilities).toEqual(['core', 'sign']);
      const tenantId = res.body.tenant_id as string;
      expect(callsOf('provisionTenant').at(-1)?.args).toMatchObject({ name: 'SignOnly Corp', capabilities: ['core', 'sign'], kind: 'BUSINESS' });
      const entitled = await module.get(EntitlementRepository).getCapabilities(tenantId);
      expect([...entitled].sort()).toEqual(['core', 'sign']);
      expect(userByEmail('owner@signonly.corp')?.tenant_id).toBe(tenantId);
      // NO ATS projection ran
      expect(policyPublishSpy).not.toHaveBeenCalled();
      expect(org.tenants.get(tenantId)?.status).toBe('PROVISIONED');
      expect(org.tenants.get(tenantId)?.is_active).toBe(true);
    });

    // IC-4 PR-9 — PERSONAL tenancy through the console graph.
    it('IC-4 PR-9 #1/#7/#10 — POST /platform/tenants kind PERSONAL + gmail owner → 201: org-service provisions kind PERSONAL with [core, sign]; entitlements [core, sign]; NO ATS projection; the list row surfaces the kind', async () => {
      policyPublishSpy.mockClear();
      cognitoMock.adminCreateUser.mockClear();
      const token = await platformJwt();
      const res = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Jane Doe', owner_email: 'jane.doe@gmail.com', owner_display_name: 'Jane Doe', kind: 'PERSONAL' });
      expect(res.status).toBe(201);
      expect(res.body.tenant_kind).toBe('PERSONAL');
      expect(res.body.capabilities).toEqual(['core', 'sign']);
      expect(cognitoMock.adminCreateUser).toHaveBeenCalledWith(expect.objectContaining({ pool: 'tenant', email: 'jane.doe@gmail.com' }));
      const tenantId = res.body.tenant_id as string;
      expect(callsOf('provisionPrecheck').at(-1)?.args).toMatchObject({ name: 'Jane Doe', kind: 'PERSONAL' });
      expect(callsOf('provisionTenant').at(-1)?.args).toMatchObject({ name: 'Jane Doe', kind: 'PERSONAL', capabilities: ['core', 'sign'] });
      expect(org.tenants.get(tenantId)?.kind).toBe('PERSONAL');
      expect(org.tenants.get(tenantId)?.status).toBe('PROVISIONED');
      const entitled = await module.get(EntitlementRepository).getCapabilities(tenantId);
      expect([...entitled].sort()).toEqual(['core', 'sign']);
      expect(org.memberships.filter((m) => m.user_id === res.body.owner_user_id)).toHaveLength(1);
      expect(policyPublishSpy).not.toHaveBeenCalled();
      // The list row (org-service's estate read) surfaces the kind.
      const list = await request(app.getHttpServer()).get('/platform/tenants').set('Authorization', `Bearer ${await platformJwt()}`);
      expect(list.status).toBe(200);
      const row = (list.body.tenants as Array<{ id: string; kind: string }>).find((t) => t.id === tenantId);
      expect(row?.kind).toBe('PERSONAL');
    });

    it('IC-4 PR-9 #4/#8 — PERSONAL with an ATS capability → 400 personal_tenant_capability_not_allowed BEFORE org-service and Cognito; unknown kind → 400 at the DTO; nothing provisioned', async () => {
      cognitoMock.adminCreateUser.mockClear();
      const prechecksBefore = callsOf('provisionPrecheck').length;
      const provisionsBefore = callsOf('provisionTenant').length;
      const token = await platformJwt();
      const ats = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Jane ATS', owner_email: 'jane.ats@gmail.com', kind: 'PERSONAL', capabilities: ['core', 'ats'] });
      expect(ats.status).toBe(400);
      expect(ats.body.error.details?.reason).toBe('personal_tenant_capability_not_allowed');
      const bad = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Jane Kind', owner_email: 'jane.kind@gmail.com', kind: 'ENTERPRISE' });
      expect(bad.status).toBe(400);
      expect(cognitoMock.adminCreateUser).not.toHaveBeenCalled();
      expect(callsOf('provisionPrecheck').length).toBe(prechecksBefore);
      expect(callsOf('provisionTenant').length).toBe(provisionsBefore);
      expect(tenantByName('Jane ATS')).toBeUndefined();
      expect(tenantByName('Jane Kind')).toBeUndefined();
    });

    it('IC-4 PR-9 #3/#9 — org-service refusing a registered personal email (409 EMAIL_UNAVAILABLE, details {}) and a personal-provider BUSINESS owner (400) → re-raised before Cognito', async () => {
      cognitoMock.adminCreateUser.mockClear();
      const token = await platformJwt();
      orgRefusesNext('console', 'provisionPrecheck', 'EMAIL_UNAVAILABLE', 409);
      const dup = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Jane Doe Again', owner_email: 'Jane.Doe@gmail.com', kind: 'PERSONAL' });
      expect(dup.status).toBe(409);
      expect(dup.body.error.code).toBe('EMAIL_UNAVAILABLE');
      expect(dup.body.error.details).toEqual({});
      orgRefusesNext('console', 'provisionPrecheck', 'VALIDATION_ERROR', 400, { reason: 'personal_email_not_allowed' });
      const biz = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Gmail Business', owner_email: 'founder2@gmail.com' });
      expect(biz.status).toBe(400);
      expect(biz.body.error.details?.reason).toBe('personal_email_not_allowed');
      expect(cognitoMock.adminCreateUser).not.toHaveBeenCalled();
      expect(tenantByName('Jane Doe Again')).toBeUndefined();
      expect(tenantByName('Gmail Business')).toBeUndefined();
    });

    it('IC-3 PR-7 — ATS + Sign provisioning: ONE org-service provision with all four capabilities, all four entitlements, ATS projection runs; an email org-service already holds → 409 EMAIL_UNAVAILABLE', async () => {
      policyPublishSpy.mockClear();
      const token = await platformJwt();
      const res = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Both Corp', owner_email: 'owner@both.corp', capabilities: ['core', 'ats', 'portal', 'sign'] });
      expect(res.status).toBe(201);
      expect(res.body.capabilities).toEqual(['core', 'ats', 'portal', 'sign']);
      const tenantId = res.body.tenant_id as string;
      expect(callsOf('provisionTenant').filter((c) => (c.args as { name: string }).name === 'Both Corp')).toHaveLength(1);
      expect([...org.users.values()].filter((u) => u.email === 'owner@both.corp')).toHaveLength(1);
      const entitled = await module.get(EntitlementRepository).getCapabilities(tenantId);
      expect([...entitled].sort()).toEqual(['ats', 'core', 'portal', 'sign']);
      expect(policyPublishSpy).toHaveBeenCalledWith(tenantId);
      // DOC-TEMPLATE-LIB-1 T-3 (§5.3) — no RTR template copy any more.
      // cross-tenant email collision still refused for the Sign-only owner's email (org-service's one-User rule)
      const precheck = orgRefusesNext('console', 'provisionPrecheck', 'EMAIL_UNAVAILABLE', 409);
      const dup = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Dup Corp', owner_email: 'owner@signonly.corp', capabilities: ['sign'] });
      expect(dup.status).toBe(409);
      expect(dup.body?.error?.code).toBe('EMAIL_UNAVAILABLE');
      expect(precheck.mock.calls.at(-1)?.[0]).toMatchObject({ owner_email: 'owner@signonly.corp' });
    });

    // -------------------------------------------------------------------
    // Proof 5 — Multi-role invite.
    // -------------------------------------------------------------------
    it('proof 5 — invite with multiple role_keys asks org-service to create the user with each role', async () => {
      const provToken = await platformJwt();
      const provRes = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ name: 'MultiCo', owner_email: 'mowner@multi.co' });
      expect(provRes.status).toBe(201);
      const tenantId = provRes.body.tenant_id;

      const res = await request(app.getHttpServer())
        .post(`/platform/tenants/${tenantId}/invitations`)
        .set('Authorization', `Bearer ${provToken}`)
        .send({
          email: 'multi@multi.co',
          role_keys: ['recruiter', 'account_manager'],
        });
      expect(res.status).toBe(201);
      expect(callsOf('invitePrecheck').at(-1)?.args).toMatchObject({ tenant_id: tenantId, email: 'multi@multi.co', role_keys: ['recruiter', 'account_manager'] });
      expect(callsOf('createUser').at(-1)?.args).toMatchObject({
        tenant_id: tenantId,
        email: 'multi@multi.co',
        role_keys: ['recruiter', 'account_manager'],
        pool: 'tenant',
        provider_subject: cognitoStore.get('multi@multi.co'),
      });
      const invitee = userByEmail('multi@multi.co');
      expect(invitee?.user_id).toBe(res.body.user_id);
      expect(org.roleKeysOf(tenantId, res.body.user_id)).toEqual(['account_manager', 'recruiter']);
    });

    // -------------------------------------------------------------------
    // D-AUTHZ-PLATFORM-INVITE-1 — the invertible-bundle refusal. The D5 rule (a union
    // of recruiter view:pay + finance view:spread:amount is invertible) is enforced
    // inside org-service's users/create command (owner coverage). platform-admin's half:
    // the refusal is re-raised unchanged, and the Cognito identity this operation minted
    // is compensated (no Cognito user retained, nothing persisted).
    // -------------------------------------------------------------------
    it('D-AUTHZ-PLATFORM-INVITE-1 — org-service refusing the invertible bundle → 400 invertible_role_union, nothing persisted, the minted Cognito user removed', async () => {
      const provToken = await platformJwt();
      const provRes = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ name: 'ExploitProbe Co', owner_email: 'owner@exploit.probe' });
      expect(provRes.status).toBe(201);
      const tenantId = provRes.body.tenant_id;

      const exploitEmail = 'exploit@victim.io';
      const membershipsBefore = org.memberships.filter((m) => m.tenant_id === tenantId).length;
      cognitoMock.adminDeleteUser.mockClear();
      orgRefusesNext('commands', 'createUser', 'VALIDATION_ERROR', 400, { reason: 'invertible_role_union' });

      const res = await request(app.getHttpServer())
        .post(`/platform/tenants/${tenantId}/invitations`)
        .set('Authorization', `Bearer ${provToken}`)
        .send({
          email: exploitEmail,
          role_keys: ['recruiter', 'finance'],
        });

      expect(res.status).toBe(400);
      expect(res.body?.error?.code).toBe('VALIDATION_ERROR');
      expect(res.body?.error?.details?.reason).toBe('invertible_role_union');
      expect(org.memberships.filter((m) => m.tenant_id === tenantId).length).toBe(membershipsBefore);
      expect(userByEmail(exploitEmail)).toBeUndefined();
      // The Cognito-rollback compensation removed the identity this operation minted.
      expect(cognitoMock.adminDeleteUser).toHaveBeenCalledWith(expect.objectContaining({ pool: 'tenant', email: exploitEmail }));
      expect(cognitoStore.has(exploitEmail)).toBe(false);
    });

    // The defense-in-depth DTO guard — an unknown role_key is rejected at
    // the DTO BEFORE any org-service call.
    it('D-AUTHZ-PLATFORM-INVITE-1 — unknown role_key rejected at the DTO (defense-in-depth, before any org-service call)', async () => {
      const provToken = await platformJwt();
      const provRes = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ name: 'DtoGuard Co', owner_email: 'owner@dto.guard' });
      expect(provRes.status).toBe(201);
      const tenantId = provRes.body.tenant_id;
      const prechecksBefore = callsOf('invitePrecheck').length;

      const res = await request(app.getHttpServer())
        .post(`/platform/tenants/${tenantId}/invitations`)
        .set('Authorization', `Bearer ${provToken}`)
        .send({
          email: 'should-not-persist@dto.guard',
          role_keys: ['nonexistent_role_key'],
        });
      // class-validator's @IsIn surfaces a 400 VALIDATION_ERROR.
      expect(res.status).toBe(400);
      expect(res.body?.error?.code).toBe('VALIDATION_ERROR');
      expect(callsOf('invitePrecheck').length).toBe(prechecksBefore);
    });

    // invitePlatformAdmin hard-fixes the see-all super_admin role at the sentinel tenant.
    it('D-AUTHZ-PLATFORM-INVITE-1 — invitePlatformAdmin (super_admin, see-all-tier) succeeds: org-service creates the user at the sentinel (platform pool)', async () => {
      const provToken = await platformJwt();
      const res = await request(app.getHttpServer())
        .post('/platform/admins/invitations')
        .set('Authorization', `Bearer ${provToken}`)
        // PLATFORM-UX-1 B-1c — an allowed operator domain (default aramo.ai).
        .send({ email: 'new-platform-admin@aramo.ai' });
      expect(res.status).toBe(201);
      expect(callsOf('createUser').at(-1)?.args).toMatchObject({
        tenant_id: PLATFORM_TENANT_SENTINEL_ID,
        email: 'new-platform-admin@aramo.ai',
        role_keys: ['super_admin'],
        pool: 'platform',
      });
      expect(userByEmail('new-platform-admin@aramo.ai')?.tenant_id).toBe(PLATFORM_TENANT_SENTINEL_ID);
    });

    // PLATFORM-UX-1 B-1c (directive R-8) — the platform-admin invite refuses a
    // domain outside PLATFORM_ADMIN_EMAIL_DOMAINS (default aramo.ai) with 400
    // VALIDATION_ERROR reason platform_admin_domain_not_allowed, and writes
    // nothing (no org-service call, no Cognito call).
    it('PLATFORM-UX-1 B-1c — invitePlatformAdmin refuses a non-allowed email domain (400, no side effect)', async () => {
      const provToken = await platformJwt();
      cognitoMock.adminCreateUser.mockClear();
      const prechecksBefore = callsOf('invitePrecheck').length;
      const res = await request(app.getHttpServer())
        .post('/platform/admins/invitations')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ email: 'outsider@example.com' });
      expect(res.status).toBe(400);
      expect(res.body?.error?.code).toBe('VALIDATION_ERROR');
      expect(res.body?.error?.details?.reason).toBe('platform_admin_domain_not_allowed');
      expect(cognitoMock.adminCreateUser).not.toHaveBeenCalled();
      expect(callsOf('invitePrecheck').length).toBe(prechecksBefore);
      expect(userByEmail('outsider@example.com')).toBeUndefined();
    });

    // -------------------------------------------------------------------
    // IC-1 PR-1 — D-AUTHZ-PLATFORM-INVITE-1 Amendment A1 (one User, one
    // tenant) at the HTTP surface, mocked Cognito.
    // -------------------------------------------------------------------
    function snapshotCounts(): Record<string, number> {
      return {
        users: org.users.size,
        memberships: org.memberships.length,
        tenants: org.tenants.size,
      };
    }

    function clearCognitoCalls(): void {
      cognitoMock.adminCreateUser.mockClear();
      cognitoMock.adminGetUser.mockClear();
      cognitoMock.adminDeleteUser.mockClear();
    }

    it('IC-1 PR-1 — inviting an email owned by ANOTHER tenant → org-service classifies other_tenant and refuses (409 EMAIL_UNAVAILABLE, details {}), no ownership detail, ZERO rows, ZERO Cognito calls', async () => {
      const provToken = await platformJwt();
      const alpha = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ name: 'Alpha Co', owner_email: 'owner@alpha.co' });
      expect(alpha.status).toBe(201);
      const alphaTenantId: string = alpha.body.tenant_id;
      const alphaOwnerUserId: string = alpha.body.owner_user_id;
      const beta = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ name: 'Beta Co', owner_email: 'owner@beta.co' });
      expect(beta.status).toBe(201);
      const betaTenantId: string = beta.body.tenant_id;

      const before = snapshotCounts();
      clearCognitoCalls();
      // org-service's governed cross-tenant refusal (its audit row, the reason it keeps, is owner coverage).
      const reject = orgRefusesNext('commands', 'rejectCrossTenantInvitation', 'EMAIL_UNAVAILABLE', 409);

      // Mixed case on purpose — the probe must normalize before the lookup.
      const res = await request(app.getHttpServer())
        .post(`/platform/tenants/${betaTenantId}/invitations`)
        .set('Authorization', `Bearer ${provToken}`)
        .send({ email: 'Owner@Alpha.CO', role_keys: ['recruiter'] });

      expect(res.status).toBe(409);
      expect(res.body?.error?.code).toBe('EMAIL_UNAVAILABLE');
      // EXACTLY `details: {}` inside the standard envelope.
      expect(res.body?.error?.details).toEqual({});
      expect(typeof res.body?.error?.request_id).toBe('string');
      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain(alphaTenantId);
      expect(serialized).not.toContain(alphaOwnerUserId);
      expect(serialized).not.toContain('Alpha Co');
      expect(serialized).not.toContain('recruiter');

      // The normalized email was classified, then refused for the ATTEMPTED tenant, as the operator.
      expect(callsOf('invitePrecheck').at(-1)?.args).toMatchObject({ tenant_id: betaTenantId, email: 'owner@alpha.co' });
      expect(reject.mock.calls.at(-1)?.[0]).toMatchObject({ tenant_id: betaTenantId, email: 'owner@alpha.co', actor_user_id: SUPER_ADMIN_USER_ID });

      // Nothing persisted; the owner still has exactly ONE membership.
      expect(snapshotCounts()).toEqual(before);
      expect(org.memberships.filter((m) => m.user_id === alphaOwnerUserId)).toHaveLength(1);
      expect(org.memberships.find((m) => m.user_id === alphaOwnerUserId && m.tenant_id === betaTenantId)).toBeUndefined();

      // No Cognito side effect of any kind (no probe, no create, no delete).
      expect(cognitoMock.adminGetUser).not.toHaveBeenCalled();
      expect(cognitoMock.adminCreateUser).not.toHaveBeenCalled();
      expect(cognitoMock.adminDeleteUser).not.toHaveBeenCalled();
    });

    it('IC-1 PR-1 — Cognito-absent / identity-present in the SAME tenant → preserved 409 INVITATION_ALREADY_EXISTS (same roles) / roles_updated through roles/replace (different roles); NEVER AdminCreateUser', async () => {
      const provToken = await platformJwt();
      const prov = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ name: 'NoSub Co', owner_email: 'owner@nosub.co' });
      expect(prov.status).toBe(201);
      const tenantId: string = prov.body.tenant_id;

      // A tenant-tier (Pattern-2, no-sub) invitee: User + INVITED membership +
      // recruiter role in org-service, NO Cognito user.
      const noSubUserId = uuidv7();
      org.seedUser({ user_id: noSubUserId, tenant_id: tenantId, email: 'nosub@nosub.co', display_name: 'No Sub' });
      const noSubMembership = org.seedMembership({ tenant_id: tenantId, user_id: noSubUserId, role_keys: ['recruiter'], invite_status: 'INVITED' });
      const before = snapshotCounts();
      clearCognitoCalls();

      // Same role set → the preserved same-tenant 409 (never EMAIL_UNAVAILABLE).
      const same = await request(app.getHttpServer())
        .post(`/platform/tenants/${tenantId}/invitations`)
        .set('Authorization', `Bearer ${provToken}`)
        .send({ email: 'NoSub@NoSub.CO', role_keys: ['recruiter'] });
      expect(same.status).toBe(409);
      expect(same.body?.error?.code).toBe('INVITATION_ALREADY_EXISTS');

      // Different role set → the preserved reconcile (roles_updated) through org-service roles/replace.
      const diff = await request(app.getHttpServer())
        .post(`/platform/tenants/${tenantId}/invitations`)
        .set('Authorization', `Bearer ${provToken}`)
        .send({ email: 'nosub@nosub.co', role_keys: ['recruiter', 'account_manager'] });
      expect(diff.status).toBe(201);
      expect(diff.body?.status).toBe('roles_updated');
      expect(diff.body?.membership_id).toBe(noSubMembership.membership_id);
      expect(callsOf('replaceRoles').at(-1)?.args).toMatchObject({
        caller: 'platform',
        tenant_id: tenantId,
        user_id: noSubUserId,
        role_keys: ['recruiter', 'account_manager'],
        actor: { actor_type: 'user', actor_id: SUPER_ADMIN_USER_ID },
      });

      // No Cognito call on either branch, no new rows, no cross-tenant refusal.
      expect(cognitoMock.adminCreateUser).not.toHaveBeenCalled();
      expect(cognitoMock.adminDeleteUser).not.toHaveBeenCalled();
      expect(snapshotCounts()).toEqual(before);
      expect(callsOf('rejectCrossTenantInvitation').filter((c) => (c.args as { tenant_id: string }).tenant_id === tenantId)).toHaveLength(0);
    });

    it('IC-1 PR-1 — provisioning a tenant whose owner email org-service already holds → 409 EMAIL_UNAVAILABLE (details {}) BEFORE Cognito; no tenant created', async () => {
      const provToken = await platformJwt();
      const before = snapshotCounts();
      clearCognitoCalls();
      orgRefusesNext('console', 'provisionPrecheck', 'EMAIL_UNAVAILABLE', 409);
      const res = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ name: 'Gamma Co', owner_email: 'Owner@Alpha.CO' });
      expect(res.status).toBe(409);
      expect(res.body?.error?.code).toBe('EMAIL_UNAVAILABLE');
      expect(res.body?.error?.details).toEqual({});
      expect(snapshotCounts()).toEqual(before);
      expect(tenantByName('Gamma Co')).toBeUndefined();
      expect(cognitoMock.adminCreateUser).not.toHaveBeenCalled();
      expect(cognitoMock.adminDeleteUser).not.toHaveBeenCalled();
    });

    // -------------------------------------------------------------------
    // IC-1 PR-1 Gate-5 FIX_NOW-2 — Cognito compensation isolation under a
    // concurrent-registration race. The race: org-service's invite pre-check
    // answers "unregistered" (the email registers concurrently), then its
    // users/create command refuses the now-taken email (409 EMAIL_UNAVAILABLE —
    // org-service's unique-email rule, owner coverage).
    // -------------------------------------------------------------------
    function forceRaceOnNextInvite(tenant_id: string): { mock: { calls: unknown[][] } } {
      vi.spyOn(orgConsole, 'invitePrecheck').mockResolvedValueOnce({ tenant_id, ownership: 'unregistered', user_id: null, membership_id: null, same_role_set: null });
      return orgRefusesNext('commands', 'createUser', 'EMAIL_UNAVAILABLE', 409);
    }

    it('FIX_NOW-2 (drift branch) — a lost race against a PRE-EXISTING Cognito identity never deletes it: 409 EMAIL_UNAVAILABLE, AdminCreateUser/AdminDeleteUser not called, identity intact', async () => {
      const provToken = await platformJwt();
      const alpha = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ name: 'Race Alpha Co', owner_email: 'owner@racealpha.co' });
      expect(alpha.status).toBe(201);
      const beta = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ name: 'Race Beta Co', owner_email: 'owner@racebeta.co' });
      expect(beta.status).toBe(201);
      const subBefore = cognitoStore.get('owner@racealpha.co');
      expect(subBefore).toBeDefined();
      const before = snapshotCounts();
      clearCognitoCalls();

      // Pre-check misses → Cognito has the user → the drift branch mirrors
      // against the EXISTING sub → org-service refuses → governed 409. No
      // compensation runs on the drift branch; the Cognito identity survives.
      const createUser = forceRaceOnNextInvite(beta.body.tenant_id);
      const res = await request(app.getHttpServer())
        .post(`/platform/tenants/${beta.body.tenant_id}/invitations`)
        .set('Authorization', `Bearer ${provToken}`)
        .send({ email: 'owner@racealpha.co', role_keys: ['recruiter'] });
      expect(res.status).toBe(409);
      expect(res.body?.error?.code).toBe('EMAIL_UNAVAILABLE');
      expect(res.body?.error?.details).toEqual({});
      expect(createUser.mock.calls.at(-1)?.[0]).toMatchObject({ email: 'owner@racealpha.co', provider_subject: subBefore });
      expect(cognitoMock.adminCreateUser).not.toHaveBeenCalled();
      expect(cognitoMock.adminDeleteUser).not.toHaveBeenCalled();
      expect(cognitoStore.get('owner@racealpha.co')).toBe(subBefore);
      expect(snapshotCounts()).toEqual(before);
    });

    it('FIX_NOW-2 (greenfield branch) — a lost race compensates ONLY the Cognito identity this operation created; the established identity of the email owner (no Cognito) is unaffected', async () => {
      const provToken = await platformJwt();
      const prov = await request(app.getHttpServer())
        .post('/platform/tenants')
        .set('Authorization', `Bearer ${provToken}`)
        .send({ name: 'Race Gamma Co', owner_email: 'owner@racegamma.co' });
      expect(prov.status).toBe(201);
      const tenantId: string = prov.body.tenant_id;
      // A tenant-tier (no-sub) user owned by ANOTHER tenant in org-service, NO Cognito identity at all.
      const ownedUserId = uuidv7();
      org.seedUser({ user_id: ownedUserId, tenant_id: PLATFORM_TENANT_SENTINEL_ID, email: 'nosub@racegamma.co', display_name: 'No Sub' });
      org.seedMembership({ tenant_id: PLATFORM_TENANT_SENTINEL_ID, user_id: ownedUserId, invite_status: 'INVITED' });
      const before = snapshotCounts();
      clearCognitoCalls();
      expect(cognitoStore.has('nosub@racegamma.co')).toBe(false);

      // Pre-check misses → Cognito absent → GREENFIELD: AdminCreateUser mints
      // a sub for this operation → org-service refuses the user → governed 409
      // → compensation deletes exactly the identity it minted.
      forceRaceOnNextInvite(tenantId);
      const res = await request(app.getHttpServer())
        .post(`/platform/tenants/${tenantId}/invitations`)
        .set('Authorization', `Bearer ${provToken}`)
        .send({ email: 'nosub@racegamma.co', role_keys: ['recruiter'] });
      expect(res.status).toBe(409);
      expect(res.body?.error?.code).toBe('EMAIL_UNAVAILABLE');
      expect(res.body?.error?.details).toEqual({});
      expect(cognitoMock.adminCreateUser).toHaveBeenCalledTimes(1);
      expect(cognitoMock.adminDeleteUser).toHaveBeenCalledTimes(1);
      expect(cognitoMock.adminDeleteUser).toHaveBeenCalledWith(
        expect.objectContaining({ pool: 'tenant', email: 'nosub@racegamma.co' }),
      );
      // The minted identity is gone; no org rows changed; the owner still holds
      // exactly one membership (elsewhere).
      expect(cognitoStore.has('nosub@racegamma.co')).toBe(false);
      expect(snapshotCounts()).toEqual(before);
      expect(org.memberships.filter((m) => m.user_id === ownedUserId)).toHaveLength(1);
      // Every other Cognito identity in the store is untouched.
      expect(cognitoStore.get('owner@racegamma.co')).toBeDefined();
    });
  },
);
