import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import {
  ORG_S2S_KEY_ENV,
  OrgCommandRefusedError,
  OrgCommandUnavailableError,
  OrgIdentityDirectoryHttpClient,
  OrgPlatformConsoleHttpClient,
  type OrgS2sCaller,
} from '@aramo/org-connections';
import type { CommercialOrgDirectory } from '@aramo/commerce-contracts';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { exportSPKI, generateKeyPair } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// eslint-disable-next-line @nx/enforce-module-boundaries -- test-only: commerce-service's commercial directory over the org wire (COMMERCE-OWNER-1 S7)
import { commerceCommercialOrgDirectory } from '../../../commerce-service/src/app/org/commerce-org-directory.module.js';
import { AppModule } from '../app/app.module.js';

import { ConfigurableTestResolver } from './support/test-auth-harness.js';
import { withOrgCommerceFake } from './support/commerce-contract-fake.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-6 + D-7 (a) — ONE org-service DB-backed spec for
// the operator console's organization reads, against real Postgres 17 with every repo migration applied, over HTTP
// through the STRICT production OrgS2sRequestGuard, called with the production OrgPlatformConsoleHttpClient (caller
// platform):
//   (1) the keyed reads: /platform/me, tenant detail (with its slug), the owner-invite context; an unknown tenant is null;
//   (2) the batch reads: tenants and users in ANY tenant (an unknown id omitted), and the live operator roster (an
//       inactive membership or user excluded; the role keys and every scope of the active roles);
//   (3) the provisioning pre-check answers its first refusal re-raised (a taken name; a registered owner email, details
//       {}); a clean request passes and writes nothing;
//   (4) commerce-service's commercial directory (over this org wire, caller `commerce`) answers the same tenants, users and roster;
//   (5) any other caller is refused (the client, signed with another key, fails closed).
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

const PLATFORM = '01900000-0000-7000-8000-0000000dc001';
const ACME = '01900000-0000-7000-8000-0000000dc002';
const OPERATOR = '01900000-0000-7000-8000-0000000dc011';
const RETIRED = '01900000-0000-7000-8000-0000000dc012';
const OWNER = '01900000-0000-7000-8000-0000000dc013';
const UNKNOWN = '01900000-0000-7000-8000-0000000dcfff';

const KEYS: Readonly<Record<OrgS2sCaller, string>> = {
  sign: 'd7b-pc-itest-key-sign',
  ats: 'd7b-pc-itest-key-ats',
  documents: 'd7b-pc-itest-key-documents',
  auth: 'd7b-pc-itest-key-auth',
  platform: 'd7b-pc-itest-key-platform',
  // COMMERCE-OWNER-1 S6b — commerce-service is an org caller (roles/replace, region-lock, account holders).
  commerce: 'd7b-pc-itest-key-commerce',
  org: 'd7b-pc-itest-org-to-ats-key',
};

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) R-3 — org-service operator-console reads (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let owner: Client;
  let app: INestApplication;
  let module: TestingModule;
  let base = '';
  const resolver = new ConfigurableTestResolver();
  const savedEnv: Record<string, string | undefined> = {};

  const console_ = (key: string = KEYS.platform): OrgPlatformConsoleHttpClient =>
    new OrgPlatformConsoleHttpClient({ env: { ORG_SERVICE_URL: base, [ORG_S2S_KEY_ENV.platform]: key } as NodeJS.ProcessEnv });

  const membershipOf = (id: string): string => `${id.slice(0, -4)}aa${id.slice(-2)}`;

  async function roleWithScopes(key: string, scopes: string[]): Promise<string> {
    await owner.query(`INSERT INTO identity."Role" (id, key, updated_at) VALUES (gen_random_uuid(), $1, NOW()) ON CONFLICT (key) DO NOTHING`, [key]);
    const roleId = (await owner.query<{ id: string }>(`SELECT id FROM identity."Role" WHERE key = $1`, [key])).rows[0]?.id ?? '';
    for (const s of scopes) {
      await owner.query(`INSERT INTO identity."Scope" (id, key) VALUES (gen_random_uuid(), $1) ON CONFLICT (key) DO NOTHING`, [s]);
      await owner.query(
        `INSERT INTO identity."RoleScope" (id, role_id, scope_id) SELECT gen_random_uuid(), $1, id FROM identity."Scope" WHERE key = $2 ON CONFLICT DO NOTHING`,
        [roleId, s],
      );
    }
    return roleId;
  }

  async function seedUser(id: string, tenant: string, roles: string[], opts: { userActive?: boolean; membershipActive?: boolean } = {}): Promise<void> {
    await owner.query(`INSERT INTO identity."User" (id, email, display_name, tenant_id, is_active, updated_at) VALUES ($1, $2, $3, $4, $5, NOW())`, [
      id,
      `${id}@dc.example`,
      `User ${id.slice(-3)}`,
      tenant,
      opts.userActive ?? true,
    ]);
    await owner.query(
      `INSERT INTO identity."UserTenantMembership" (id, user_id, tenant_id, is_active, invite_status, updated_at) VALUES ($1, $2, $3, $4, 'ACTIVE', NOW())`,
      [membershipOf(id), id, tenant, opts.membershipActive ?? true],
    );
    for (const key of roles) {
      const roleId = (await owner.query<{ id: string }>(`SELECT id FROM identity."Role" WHERE key = $1`, [key])).rows[0]?.id;
      await owner.query(`INSERT INTO identity."UserTenantMembershipRole" (id, membership_id, role_id) VALUES (gen_random_uuid(), $1, $2)`, [membershipOf(id), roleId]);
    }
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    owner = new Client({ connectionString: url });
    await owner.connect();
    for (const p of allMigrations()) await owner.query(readFileSync(p, 'utf8'));

    await owner.query(`INSERT INTO identity."Tenant" (id, name, slug, status, updated_at) VALUES ($1, 'dc platform', NULL, 'ACTIVE', NOW())`, [PLATFORM]);
    await owner.query(`INSERT INTO identity."Tenant" (id, name, slug, status, updated_at) VALUES ($1, 'dc acme', 'dc-acme', 'PROVISIONED', NOW())`, [ACME]);
    // A test-only role with test-only scopes (the migrations' seeded roles carry their own scope sets).
    await roleWithScopes('dc_operator', ['dc:test:read', 'dc:test:write']);
    await roleWithScopes('tenant_owner', []);
    await seedUser(OPERATOR, PLATFORM, ['dc_operator']);
    await seedUser(RETIRED, PLATFORM, ['dc_operator'], { membershipActive: false });
    await seedUser(OWNER, ACME, ['tenant_owner']);

    const kp = await generateKeyPair('RS256');
    const env: Record<string, string> = {
      DATABASE_URL: url,
      AUTH_AUDIENCE: 'aramo-d7b-org-platform-console-spec',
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

  it('(1) the keyed reads; an unknown tenant or membership is null', async () => {
    await expect(console_().me({ tenant_id: PLATFORM, user_id: OPERATOR })).resolves.toMatchObject({ user_id: OPERATOR, tenant_id: PLATFORM, tenant_name: 'dc platform', role_keys: ['dc_operator'] });
    await expect(console_().me({ tenant_id: ACME, user_id: OPERATOR })).resolves.toBeNull();
    await expect(console_().tenantDetail({ tenant_id: ACME })).resolves.toMatchObject({ tenant: { id: ACME, name: 'dc acme', status: 'PROVISIONED', slug: 'dc-acme' } });
    await expect(console_().tenantDetail({ tenant_id: UNKNOWN })).resolves.toBeNull();
    await expect(console_().ownerInvite({ tenant_id: ACME })).resolves.toEqual({
      tenant_id: ACME,
      status: 'PROVISIONED',
      owner: { user_id: OWNER, email: `${OWNER}@dc.example` },
      owner_invite_sent: false,
    });
  });

  it('(2) the batch reads cross tenants by purpose; the roster keeps only live operators', async () => {
    const tenants = await console_().tenantsByIds([PLATFORM, ACME, UNKNOWN]);
    expect(tenants.map((t) => t.tenant_id).sort()).toEqual([PLATFORM, ACME].sort());
    const users = await console_().usersByIds([OPERATOR, OWNER, UNKNOWN]);
    expect(users.map((u) => u.user_id).sort()).toEqual([OPERATOR, OWNER].sort());
    const roster = await console_().operators({ tenant_id: PLATFORM, user_ids: null });
    expect(roster.operators).toEqual([{ user_id: OPERATOR, role_keys: ['dc_operator'], scope_keys: ['dc:test:read', 'dc:test:write'] }]);
    await expect(console_().operators({ tenant_id: PLATFORM, user_ids: [RETIRED] })).resolves.toEqual({ tenant_id: PLATFORM, operators: [] });
  });

  it('(3) the provisioning pre-check re-raises its first refusal; a clean request passes and writes nothing', async () => {
    // PERSONAL: the provider-domain and domain-claim steps do not apply (the name and email steps run for both kinds).
    const base_ = { owner_email: 'new.owner@dc-new.example', slug: null, kind: 'PERSONAL', request_id: 'req-pc-1' };
    await expect(console_().provisionPrecheck({ ...base_, name: 'DC ACME' })).rejects.toMatchObject({ refusal: { code: 'TENANT_ALREADY_EXISTS', status: 409 } });
    const taken = console_().provisionPrecheck({ ...base_, name: 'dc brand new', owner_email: `${OWNER}@dc.example` });
    await expect(taken).rejects.toBeInstanceOf(OrgCommandRefusedError);
    await expect(taken).rejects.toMatchObject({ refusal: { code: 'EMAIL_UNAVAILABLE', details: {} } });
    const before = (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM identity."Tenant"`)).rows[0]?.n;
    await expect(console_().provisionPrecheck({ ...base_, name: 'dc brand new' })).resolves.toEqual({ passed: true });
    expect((await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM identity."Tenant"`)).rows[0]?.n).toBe(before);
  });

  // COMMERCE-OWNER-1 S6b/S7 — the commercial directory is commerce-service's (CommerceOrgDirectoryModule), reading
  // org-service over the signed wire as caller `commerce`; org-service no longer binds one in-process.
  it("(4) commerce-service's commercial directory answers the same rows over org-service's signed wire", async () => {
    const env = { ORG_SERVICE_URL: base, [ORG_S2S_KEY_ENV.commerce]: KEYS.commerce } as NodeJS.ProcessEnv;
    const dir: CommercialOrgDirectory = commerceCommercialOrgDirectory(
      new OrgIdentityDirectoryHttpClient({ caller: 'commerce', env }),
      new OrgPlatformConsoleHttpClient({ caller: 'commerce', env }),
    );
    expect([...(await dir.tenants([ACME, UNKNOWN])).keys()]).toEqual([ACME]);
    expect((await dir.users([OWNER])).get(OWNER)).toMatchObject({ email: `${OWNER}@dc.example` });
    await expect(dir.operators({ platform_tenant_id: PLATFORM, user_ids: null, lock: false })).resolves.toEqual([
      { user_id: OPERATOR, role_keys: ['dc_operator'], scope_keys: ['dc:test:read', 'dc:test:write'] },
    ]);
  });

  it("(5) a request not signed with the platform key is refused (fail closed)", async () => {
    await expect(console_(KEYS.ats).tenantDetail({ tenant_id: ACME })).rejects.toBeInstanceOf(OrgCommandUnavailableError);
  });
});
