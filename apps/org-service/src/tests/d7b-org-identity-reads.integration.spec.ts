import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import {
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_KEY_ENV,
  ORG_TENANT_BY_ID_PATH,
  OrgIdentityDirectoryHttpClient,
  buildOrgDirectoryGet,
  listAllOrgTenantUsers,
  type OrgS2sCaller,
  type OrgS2sProductCaller,
} from '@aramo/org-connections';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { exportSPKI, generateKeyPair } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../app/app.module.js';

import { ConfigurableTestResolver } from './support/test-auth-harness.js';
import { withOrgCommerceFake } from './support/commerce-contract-fake.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — ONE org-service DB-backed spec for the
// read contracts, against real Postgres 17 with every repo migration applied, over HTTP through the STRICT
// production OrgS2sRequestGuard, read with the production OrgIdentityDirectoryHttpClient of each caller:
//   (1) users by id / batch — the owning tenant only (a user of another tenant is 404 / omitted);
//   (2) users by email — cross-tenant by purpose (D7B-S2-DV-4); an unknown requested tenant is 404;
//   (3) tenants by id / by slug — kind, status, names, slug, legal hold, owner, profile; by-slug active only;
//   (4) memberships — role keys and the live scope union (empty while the membership is disabled);
//   (5) tenant roster (paged), Sign seats, visibility, teams, /me, account holders;
//   (6) the caller lists — a caller not on a route's list is 403; the org → ATS direction 403;
//       re-pointing the signed tenant ⇒ 401.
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

const TENANT = '01900000-0000-7000-8000-0000000d7c01';
const OTHER_TENANT = '01900000-0000-7000-8000-0000000d7c02';
const OWNER = '01900000-0000-7000-8000-0000000d7c11';
const MEMBER = '01900000-0000-7000-8000-0000000d7c12';
const DISABLED = '01900000-0000-7000-8000-0000000d7c13';
const FOREIGN = '01900000-0000-7000-8000-0000000d7c14';
const OWNER_ROLE_ID = '01900000-0000-7000-8000-0000000d7c31';
const SENDER_ROLE_ID = '01900000-0000-7000-8000-0000000d7c32';
const TEAM = '01900000-0000-7000-8000-0000000d7c41';
// D-7(b) sign-service unwire — a PERSONAL tenant whose provisioned signup declared residence IN (billing_country).
const PERSONAL_TENANT = '01900000-0000-7000-8000-0000000d7c03';
const PERSONAL_SIGNUP = '01900000-0000-7000-8000-0000000d7c51';

const KEYS: Readonly<Record<OrgS2sCaller, string>> = {
  sign: 'd7b-s2-itest-key-sign',
  ats: 'd7b-s2-itest-key-ats',
  documents: 'd7b-s2-itest-key-documents',
  auth: 'd7b-s2-itest-key-auth',
  platform: 'd7b-s2-itest-key-platform',
  commerce: 'd7b-s2-itest-key-commerce',
  org: 'd7b-s2-itest-org-to-ats-key',
};

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) R-3 — org-service read contracts (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let owner: Client;
  let app: INestApplication;
  let module: TestingModule;
  let base = '';
  const savedEnv: Record<string, string | undefined> = {};

  const dir = (caller: OrgS2sProductCaller): OrgIdentityDirectoryHttpClient =>
    new OrgIdentityDirectoryHttpClient({ caller, env: { ORG_SERVICE_URL: base, [ORG_S2S_KEY_ENV[caller]]: KEYS[caller] } as NodeJS.ProcessEnv });

  async function seedUser(id: string, tenant: string, name: string | null, membership: { active: boolean; roles: string[] }): Promise<void> {
    await owner.query(`INSERT INTO identity."User" (id, email, display_name, tenant_id, updated_at) VALUES ($1, $2, $3, $4, NOW())`, [id, `${id}@d7c.example`, name, tenant]);
    const m = `${id.slice(0, -4)}aa${id.slice(-2)}`;
    await owner.query(
      `INSERT INTO identity."UserTenantMembership" (id, user_id, tenant_id, is_active, invite_status, updated_at) VALUES ($1, $2, $3, $4, 'ACTIVE', NOW())`,
      [m, id, tenant, membership.active],
    );
    for (const role of membership.roles) {
      await owner.query(`INSERT INTO identity."UserTenantMembershipRole" (id, membership_id, role_id) VALUES (gen_random_uuid(), $1, $2)`, [m, role]);
    }
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    owner = new Client({ connectionString: url });
    await owner.connect();
    for (const p of allMigrations()) await owner.query(readFileSync(p, 'utf8'));

    await owner.query(
      `INSERT INTO identity."Tenant" (id, name, display_name, legal_name, slug, status, country_code, legal_hold, updated_at)
       VALUES ($1, 'd7c org', 'D7c Display', 'D7c Legal LLC', 'd7c-org', 'ACTIVE', 'US', true, NOW())`,
      [TENANT],
    );
    await owner.query(`INSERT INTO identity."Tenant" (id, name, slug, is_active, updated_at) VALUES ($1, 'd7c other', 'd7c-other', false, NOW())`, [OTHER_TENANT]);
    // billing_country (R-3) + domain_authoritative (SU-DV-2): the business tenant's domain claim is AUTHORITATIVE.
    await owner.query(`INSERT INTO identity."TenantDomainClaim" (tenant_id, domain, claim) VALUES ($1, 'd7c.example', 'AUTHORITATIVE')`, [TENANT]);
    await owner.query(`INSERT INTO identity."Tenant" (id, name, kind, status, updated_at) VALUES ($1, 'd7c personal', 'PERSONAL', 'ACTIVE', NOW())`, [PERSONAL_TENANT]);
    await owner.query(
      `INSERT INTO identity."PersonalSignupRequest" (id, email, canonical_email, display_name, phone_e164, declared_residence, decision, expires_at, status, provisioned_at, tenant_id)
       VALUES ($1, 'p@d7c.example', 'p@d7c.example', 'P', '+15555550100', 'IN', 'allow', NOW() + interval '1 day', 'PROVISIONED', NOW(), $2)`,
      [PERSONAL_SIGNUP, PERSONAL_TENANT],
    );
    // The roles (the seeded catalog may already carry tenant_owner / sign_sender: reuse them by key).
    await owner.query(`INSERT INTO identity."Role" (id, key, updated_at) VALUES ($1, 'tenant_owner', NOW()) ON CONFLICT (key) DO NOTHING`, [OWNER_ROLE_ID]);
    await owner.query(`INSERT INTO identity."Role" (id, key, updated_at) VALUES ($1, 'sign_sender', NOW()) ON CONFLICT (key) DO NOTHING`, [SENDER_ROLE_ID]);
    const roleId = async (key: string): Promise<string> => (await owner.query<{ id: string }>(`SELECT id FROM identity."Role" WHERE key = $1`, [key])).rows[0]?.id ?? '';
    const ownerRole = await roleId('tenant_owner');
    const senderRole = await roleId('sign_sender');
    await owner.query(`INSERT INTO identity."Scope" (id, key) VALUES (gen_random_uuid(), 'document_template:manage') ON CONFLICT (key) DO NOTHING`);
    await owner.query(
      `INSERT INTO identity."RoleScope" (id, role_id, scope_id) SELECT gen_random_uuid(), $1, s.id FROM identity."Scope" s WHERE s.key = 'document_template:manage' ON CONFLICT (role_id, scope_id) DO NOTHING`,
      [ownerRole],
    );
    await seedUser(OWNER, TENANT, 'Avery Owner', { active: true, roles: [ownerRole] });
    await seedUser(MEMBER, TENANT, 'Blake Member', { active: true, roles: [senderRole] });
    await seedUser(DISABLED, TENANT, null, { active: false, roles: [ownerRole] });
    await seedUser(FOREIGN, OTHER_TENANT, 'Foreign', { active: true, roles: [] });
    await owner.query(`INSERT INTO identity."ManagementEdge" (id, tenant_id, manager_user_id, report_user_id) VALUES (gen_random_uuid(), $1, $2, $3)`, [TENANT, OWNER, MEMBER]);
    await owner.query(`INSERT INTO identity."Team" (id, tenant_id, name, owner_user_id, is_active, updated_at) VALUES ($1, $2, 'Pod', $3, true, NOW())`, [TEAM, TENANT, OWNER]);
    await owner.query(`INSERT INTO identity."TeamMembership" (id, tenant_id, team_id, user_id) VALUES (gen_random_uuid(), $1, $2, $3)`, [TENANT, TEAM, MEMBER]);

    const kp = await generateKeyPair('RS256');
    const env: Record<string, string> = {
      DATABASE_URL: url,
      AUTH_AUDIENCE: 'aramo-d7b-org-reads-spec',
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

    module = await withOrgCommerceFake(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER)
      .useValue(new ConfigurableTestResolver())
      .compile();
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

  it('(1) users by id and batch answer the owning tenant only', async () => {
    const u = await dir('sign').user({ tenant_id: TENANT, user_id: OWNER });
    expect(u).toEqual({ user_id: OWNER, tenant_id: TENANT, email: `${OWNER}@d7c.example`, display_name: 'Avery Owner', is_active: true, deactivated_at: null });
    await expect(dir('ats').user({ tenant_id: TENANT, user_id: FOREIGN })).resolves.toBeNull();
    const batch = await dir('ats').users({ tenant_id: TENANT, user_ids: [OWNER, MEMBER, FOREIGN] });
    expect(batch.map((x) => x.user_id).sort()).toEqual([OWNER, MEMBER].sort());
  });

  it('(2) users by email — any tenant (D7B-S2-DV-4, narrowed per PO ruling 2026-12-15 to { user_id, is_active }); the requested tenant must exist', async () => {
    await expect(dir('sign').userByEmail({ tenant_id: TENANT, email: `${FOREIGN}@d7c.example` })).resolves.toEqual({ user_id: FOREIGN, is_active: true });
    await expect(dir('sign').userByEmail({ tenant_id: '01900000-0000-7000-8000-0000000d7cff', email: `${OWNER}@d7c.example` })).resolves.toBeNull();
    await expect(dir('sign').userByEmail({ tenant_id: TENANT, email: 'nobody@d7c.example' })).resolves.toBeNull();
  });

  it('(3) tenants by id and by slug', async () => {
    const t = await dir('sign').tenant({ tenant_id: TENANT });
    expect(t).toMatchObject({
      tenant_id: TENANT,
      kind: 'BUSINESS',
      status: 'ACTIVE',
      is_active: true,
      name: 'd7c org',
      display_name: 'D7c Display',
      legal_name: 'D7c Legal LLC',
      organization_name: 'D7c Display',
      slug: 'd7c-org',
      legal_hold: true,
      owner_user_id: OWNER,
      profile: { country_code: 'US' },
      // BUSINESS: the registered country; the AUTHORITATIVE domain claim.
      billing_country: 'US',
      domain_authoritative: true,
    });
    expect(Number.isNaN(Date.parse(t?.created_at ?? ''))).toBe(false);
    // PERSONAL: the latest PROVISIONED signup's declared residence (trimmed, upper-cased); no claim ⇒ false.
    await expect(dir('sign').tenant({ tenant_id: PERSONAL_TENANT })).resolves.toMatchObject({ kind: 'PERSONAL', billing_country: 'IN', domain_authoritative: false });
    await expect(dir('sign').tenant({ tenant_id: OTHER_TENANT })).resolves.toMatchObject({ billing_country: null, domain_authoritative: false });
    await expect(dir('ats').tenantBySlug({ slug: 'd7c-org' })).resolves.toMatchObject({ tenant_id: TENANT });
    await expect(dir('ats').tenantBySlug({ slug: 'd7c-other' })).resolves.toBeNull();
    await expect(dir('ats').tenant({ tenant_id: '01900000-0000-7000-8000-0000000d7cff' })).resolves.toBeNull();
  });

  it('(4) memberships carry role keys and the live scope union (none while disabled)', async () => {
    const m = await dir('documents').membership({ tenant_id: TENANT, user_id: OWNER });
    expect(m).toMatchObject({ user_id: OWNER, tenant_id: TENANT, is_active: true, invite_status: 'ACTIVE', role_keys: ['tenant_owner'] });
    expect(m?.scopes).toContain('document_template:manage');
    const off = await dir('sign').membership({ tenant_id: TENANT, user_id: DISABLED });
    expect(off).toMatchObject({ is_active: false, role_keys: ['tenant_owner'], scopes: [] });
    await expect(dir('ats').membership({ tenant_id: TENANT, user_id: FOREIGN })).resolves.toBeNull();
  });

  it('(5) roster (paged), seats, visibility, teams, me, account holders', async () => {
    const page1 = await dir('sign').tenantUsers({ tenant_id: TENANT, limit: 2 });
    expect(page1.items.map((i) => i.display_name)).toEqual(['Avery Owner', 'Blake Member']);
    expect(page1.next_cursor).not.toBeNull();
    const all = await listAllOrgTenantUsers(dir('ats'), TENANT);
    expect(all.map((i) => i.user_id)).toEqual([OWNER, MEMBER, DISABLED]);
    await expect(dir('commerce').seats({ tenant_id: TENANT, product: 'sign' })).resolves.toEqual({ tenant_id: TENANT, product: 'sign', used: 2 });
    await expect(dir('ats').visibility({ tenant_id: TENANT, principal_id: OWNER, max_depth: 3 })).resolves.toEqual({ tenant_id: TENANT, principal_id: OWNER, report_user_ids: [MEMBER], team_ids: [] });
    await expect(dir('ats').visibility({ tenant_id: TENANT, principal_id: MEMBER, max_depth: 3 })).resolves.toMatchObject({ report_user_ids: [], team_ids: [TEAM] });
    await expect(dir('ats').teams({ tenant_id: TENANT })).resolves.toEqual({ tenant_id: TENANT, teams: [{ team_id: TEAM, name: 'Pod', is_active: true, member_user_ids: [MEMBER] }] });
    const me = await dir('ats').me({ tenant_id: TENANT, principal_id: OWNER });
    expect(me.me).toMatchObject({ user: { display_name: 'Avery Owner' }, tenant: { display_name: 'D7c Display', status: 'ACTIVE' } });
    expect(me.products.products.map((p) => p.key)).toContain('ats');
    await expect(dir('ats').me({ tenant_id: TENANT, principal_id: FOREIGN })).resolves.toMatchObject({ me: null });
    const holders = await dir('platform').accountHolders({ audience: 'ALL', after_user_id: null, limit: 1000 });
    expect(holders.items.map((h) => h.user_id)).toEqual(expect.arrayContaining([OWNER, MEMBER]));
    expect(holders.items.map((h) => h.user_id)).not.toContain(DISABLED);
  });

  it('(6) caller lists — a caller not on the route is 403; the org direction 403; a re-pointed tenant 401', async () => {
    await expect(dir('documents').tenant({ tenant_id: TENANT })).rejects.toMatchObject({ reason: 'status_403' });
    await expect(dir('ats').seats({ tenant_id: TENANT, product: 'sign' })).rejects.toMatchObject({ reason: 'status_403' });
    await expect(dir('sign').accountHolders({ audience: 'ALL', after_user_id: null, limit: 10 })).rejects.toMatchObject({ reason: 'status_403' });
    const r = buildOrgDirectoryGet({ baseUrl: base, path: ORG_TENANT_BY_ID_PATH, query: { tenant_id: TENANT }, caller: 'sign', secret: KEYS.sign, nowSec: Math.floor(Date.now() / 1000) });
    expect((await fetch(r.url, { headers: { ...r.headers, [ORG_S2S_CALLER_HEADER]: 'org' } })).status).toBe(403);
    expect((await fetch(r.url.replace(TENANT, OTHER_TENANT), { headers: r.headers })).status).toBe(401);
  });
});
