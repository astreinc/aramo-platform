import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import { ORG_S2S_KEY_ENV, OrgSignInDirectoryHttpClient, OrgSignInUnavailableError, type OrgS2sCaller } from '@aramo/org-connections';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { exportSPKI, generateKeyPair } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../app/app.module.js';

import { ConfigurableTestResolver } from './support/test-auth-harness.js';
import { withOrgCommerceFake } from './support/commerce-contract-fake.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 — ONE org-service DB-backed spec for the
// sign-in contracts, against real Postgres 17 with every repo migration applied, over HTTP through the STRICT
// production OrgS2sRequestGuard, called with the production OrgSignInDirectoryHttpClient (caller auth):
//   (1) users by id / email, tenants of a user, host by slug — the minter's former reads;
//   (2) mint — platform (exempt) answers scopes + the CURRENT AuthorizationVersion; sign with no
//       entitlement is not_entitled; a user of another tenant is 404 (tenant isolation);
//   (3) activate-accepted flips an ACCEPTED membership ACTIVE;
//   (4) the owner's first session takes a PROVISIONED tenant ACTIVE (system actor); a non-owner is refused;
//   (5) the provider decision for a tenant the user is not a member of is refused (fail closed client).
// CI runs it (ARAMO_RUN_INTEGRATION=1); never against production.

const ROOT = resolve(__dirname, '../../../..');

function allMigrations(): string[] {
  const out: Array<{ ts: string; path: string }> = [];
  for (const lib of readdirSync(resolve(ROOT, 'libs'))) {
    let entries: string[];
    try {
      entries = readdirSync(resolve(ROOT, 'libs', lib, 'prisma', 'migrations'));
    } catch {
      continue;
    }
    for (const d of entries) if (/^\d{14}_/.test(d)) out.push({ ts: d, path: resolve(ROOT, 'libs', lib, 'prisma', 'migrations', d, 'migration.sql') });
  }
  return out.sort((a, b) => a.ts.localeCompare(b.ts)).map((m) => m.path);
}

const TENANT = '01900000-0000-7000-8000-0000000d7e01';
const OTHER_TENANT = '01900000-0000-7000-8000-0000000d7e02';
const OWNER = '01900000-0000-7000-8000-0000000d7e11';
const MEMBER = '01900000-0000-7000-8000-0000000d7e12';
const INVITED = '01900000-0000-7000-8000-0000000d7e13';
const FOREIGN = '01900000-0000-7000-8000-0000000d7e14';

const KEYS: Readonly<Record<OrgS2sCaller, string>> = {
  sign: 'd7b-s4-itest-key-sign',
  ats: 'd7b-s4-itest-key-ats',
  documents: 'd7b-s4-itest-key-documents',
  auth: 'd7b-s4-itest-key-auth',
  platform: 'd7b-s4-itest-key-platform',
  // COMMERCE-OWNER-1 S6b — commerce-service is an org caller (roles/replace, region-lock, account holders).
  commerce: 'd7b-s4-itest-key-commerce',
  org: 'd7b-s4-itest-org-to-ats-key',
};

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) R-2 — org-service sign-in contracts (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let owner: Client;
  let app: INestApplication;
  let module: TestingModule;
  let base = '';
  const resolver = new ConfigurableTestResolver();
  const savedEnv: Record<string, string | undefined> = {};

  const auth = (): OrgSignInDirectoryHttpClient => new OrgSignInDirectoryHttpClient({ env: { ORG_SERVICE_URL: base, [ORG_S2S_KEY_ENV.auth]: KEYS.auth } as NodeJS.ProcessEnv });
  const membershipOf = (id: string): string => `${id.slice(0, -4)}aa${id.slice(-2)}`;

  async function roleId(key: string): Promise<string> {
    await owner.query(`INSERT INTO identity."Role" (id, key, updated_at) VALUES (gen_random_uuid(), $1, NOW()) ON CONFLICT (key) DO NOTHING`, [key]);
    return (await owner.query<{ id: string }>(`SELECT id FROM identity."Role" WHERE key = $1`, [key])).rows[0]?.id ?? '';
  }

  async function seedUser(id: string, tenant: string, roles: string[], invite_status = 'ACTIVE'): Promise<void> {
    await owner.query(`INSERT INTO identity."User" (id, email, display_name, tenant_id, updated_at) VALUES ($1, $2, NULL, $3, NOW())`, [id, `${id}@d7e.example`, tenant]);
    await owner.query(
      `INSERT INTO identity."UserTenantMembership" (id, user_id, tenant_id, is_active, invite_status, updated_at) VALUES ($1, $2, $3, $4, $5, NOW())`,
      // An invited membership is created is_active (schema default); accept only stamps ACCEPTED, the first session ACTIVE.
      [membershipOf(id), id, tenant, invite_status === 'ACTIVE' || invite_status === 'ACCEPTED', invite_status],
    );
    for (const key of roles) {
      await owner.query(`INSERT INTO identity."UserTenantMembershipRole" (id, membership_id, role_id) VALUES (gen_random_uuid(), $1, $2)`, [membershipOf(id), await roleId(key)]);
    }
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    owner = new Client({ connectionString: url });
    await owner.connect();
    for (const p of allMigrations()) await owner.query(readFileSync(p, 'utf8'));
    await owner.query(`INSERT INTO identity."Tenant" (id, name, slug, status, identity_provider, updated_at) VALUES ($1, 'd7e org', 'd7e-org', 'PROVISIONED', 'google', NOW())`, [TENANT]);
    await owner.query(`INSERT INTO identity."Tenant" (id, name, slug, status, updated_at) VALUES ($1, 'd7e other', 'd7e-other', 'ACTIVE', NOW())`, [OTHER_TENANT]);
    await seedUser(OWNER, TENANT, ['tenant_owner']);
    await seedUser(MEMBER, TENANT, ['tenant_admin']);
    await seedUser(INVITED, TENANT, [], 'ACCEPTED');
    await seedUser(FOREIGN, OTHER_TENANT, ['tenant_admin']);
    await owner.query(
      `INSERT INTO identity."AuthorizationVersion" (id, tenant_id, principal_id, version, updated_at) VALUES (gen_random_uuid(), $1, $2, 4, NOW())`,
      [TENANT, OWNER],
    );

    const kp = await generateKeyPair('RS256');
    const env: Record<string, string> = {
      DATABASE_URL: url,
      AUTH_AUDIENCE: 'aramo-d7b-org-sign-in-spec',
      AUTH_PUBLIC_KEY: await exportSPKI(kp.publicKey as never),
      MAILER_PROVIDER: 'stub',
      ARAMO_ENV: 'test',
    };
    for (const caller of Object.keys(KEYS) as OrgS2sCaller[]) env[ORG_S2S_KEY_ENV[caller]] = KEYS[caller];
    for (const [k, v] of Object.entries(env)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
    savedEnv['REDIS_URL'] = process.env['REDIS_URL'];
    delete process.env['REDIS_URL'];

    module = await withOrgCommerceFake(Test.createTestingModule({ imports: [AppModule] })).overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER).useValue(resolver).compile();
    app = module.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    const server = await app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 600_000);

  afterAll(async () => {
    await app?.close();
    await owner?.end();
    await container?.stop();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }, 120_000);

  it('(1) users, tenants of a user, host by slug', async () => {
    await expect(auth().userById(OWNER)).resolves.toEqual({ user_id: OWNER, email: `${OWNER}@d7e.example`, is_active: true });
    await expect(auth().userByEmail(`${OWNER.toUpperCase()}@D7E.EXAMPLE`)).resolves.toMatchObject({ user_id: OWNER });
    await expect(auth().userById('01900000-0000-7000-8000-0000000d7eff')).resolves.toBeNull();
    const t = await auth().tenantsOfUser(OWNER);
    expect(t.tenants.map((x) => x.tenant_id)).toEqual([TENANT]);
    await expect(auth().hostBySlug('d7e-org')).resolves.toEqual({ tenant_id: TENANT, identity_provider: 'google' });
    await expect(auth().hostBySlug('d7e-missing')).resolves.toBeNull();
  });

  it('(2) mint: scopes + the current version; no entitlement → not_entitled; a foreign user → null (404)', async () => {
    const m = await auth().mint({ tenant_id: TENANT, user_id: OWNER, consumer: 'platform' });
    expect(m).toMatchObject({ status: 'ok', tenant_id: TENANT, user_id: OWNER, site_id: null, authz_version: 4 });
    await expect(auth().mint({ tenant_id: TENANT, user_id: OWNER, consumer: 'sign' })).resolves.toEqual({ status: 'not_entitled', tenant_id: TENANT, user_id: OWNER });
    await expect(auth().mint({ tenant_id: TENANT, user_id: FOREIGN, consumer: 'platform' })).resolves.toBeNull();
  });

  it('(3) activate-accepted flips the accepted membership active', async () => {
    await expect(auth().activateAccepted({ user_id: INVITED, request_id: 'itest-activate' })).resolves.toEqual({ user_id: INVITED, activated: 1 });
    const row = await owner.query<{ invite_status: string; is_active: boolean }>(`SELECT invite_status, is_active FROM identity."UserTenantMembership" WHERE id = $1`, [membershipOf(INVITED)]);
    expect(row.rows[0]).toEqual({ invite_status: 'ACTIVE', is_active: true });
  });

  it('(4) the owner\'s first session activates the tenant; a non-owner is refused; a replay changes nothing', async () => {
    const req = { tenant_id: TENANT, to: 'ACTIVE', source: 'owner_first_session' };
    await expect(auth().transitionTenantStatus({ ...req, user_id: MEMBER, request_id: 'itest-t1' })).rejects.toBeInstanceOf(OrgSignInUnavailableError);
    await expect(auth().transitionTenantStatus({ ...req, user_id: OWNER, request_id: 'itest-t2' })).resolves.toEqual({ tenant_id: TENANT, status: 'ACTIVE', changed: true });
    await expect(auth().transitionTenantStatus({ ...req, user_id: OWNER, request_id: 'itest-t3' })).resolves.toEqual({ tenant_id: TENANT, status: 'ACTIVE', changed: false });
    const t = await owner.query<{ status: string }>(`SELECT status FROM identity."Tenant" WHERE id = $1`, [TENANT]);
    expect(t.rows[0]?.status).toBe('ACTIVE');
  });

  it('(5) the provider decision: a tenant the user is not a member of is refused', async () => {
    const body = { user_id: FOREIGN, tenant_id: TENANT, idp: 'google', linking: false, recorded_idps: ['google'], has_unrecorded_link: false, request_id: 'itest-idp' };
    await expect(auth().idpPolicy(body)).rejects.toBeInstanceOf(OrgSignInUnavailableError);
    await expect(auth().idpPolicy({ ...body, user_id: OWNER })).resolves.toEqual({ ok: true, pinned_now: false });
  });
});
