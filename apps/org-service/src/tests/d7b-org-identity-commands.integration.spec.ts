import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import {
  ORG_S2S_KEY_ENV,
  OrgCommandRefusedError,
  OrgIdentityCommandsHttpClient,
  buildOrgAuditEventRequest,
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

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 — ONE org-service DB-backed spec for the
// command contracts, against real Postgres 17 with every repo migration applied, over HTTP through the
// STRICT production OrgS2sRequestGuard, called with the production OrgIdentityCommandsHttpClient:
//   (1) roles/replace — commerce (COMMERCE-OWNER-1 S4a; was sign) may make a tenant admin the owner: the membership roles change, the
//       AuthorizationVersion moves on, the IdentityAuditEvent rows are written; a replay is changed:false;
//   (2) roles/replace refusals — a user of another tenant is 404 (no cross-tenant act); a role outside
//       sign's policy is 403; a caller with no policy (ats) is 403;
//   (3) Sign custom roles — create/assign/list/members/unassign/delete with the actor's scopes resolved
//       by org-service; an actor lacking sign:member:manage is 403;
//   (4) audit-events — ats may record an allowlisted event; one outside its allowlist is 400.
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

const TENANT = '01900000-0000-7000-8000-0000000d7d01';
const OTHER_TENANT = '01900000-0000-7000-8000-0000000d7d02';
const ADMIN = '01900000-0000-7000-8000-0000000d7d11';
const MANAGER = '01900000-0000-7000-8000-0000000d7d12';
const MEMBER = '01900000-0000-7000-8000-0000000d7d13';
const FOREIGN = '01900000-0000-7000-8000-0000000d7d14';
const PLAIN = '01900000-0000-7000-8000-0000000d7d15';

const KEYS: Readonly<Record<OrgS2sCaller, string>> = {
  sign: 'd7b-s3-itest-key-sign',
  ats: 'd7b-s3-itest-key-ats',
  documents: 'd7b-s3-itest-key-documents',
  auth: 'd7b-s3-itest-key-auth',
  platform: 'd7b-s3-itest-key-platform',
  commerce: 'd7b-s3-itest-key-commerce',
  org: 'd7b-s3-itest-org-to-ats-key',
};

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) R-4 — org-service command contracts (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let owner: Client;
  let app: INestApplication;
  let module: TestingModule;
  let base = '';
  const resolver = new ConfigurableTestResolver();
  const savedEnv: Record<string, string | undefined> = {};

  const cmd = (caller: OrgS2sProductCaller): OrgIdentityCommandsHttpClient =>
    new OrgIdentityCommandsHttpClient({ caller, env: { ORG_SERVICE_URL: base, [ORG_S2S_KEY_ENV[caller]]: KEYS[caller] } as NodeJS.ProcessEnv });

  const membershipOf = (id: string): string => `${id.slice(0, -4)}aa${id.slice(-2)}`;

  async function roleId(key: string): Promise<string> {
    await owner.query(`INSERT INTO identity."Role" (id, key, updated_at) VALUES (gen_random_uuid(), $1, NOW()) ON CONFLICT (key) DO NOTHING`, [key]);
    return (await owner.query<{ id: string }>(`SELECT id FROM identity."Role" WHERE key = $1`, [key])).rows[0]?.id ?? '';
  }

  async function seedUser(id: string, tenant: string, roles: string[]): Promise<void> {
    await owner.query(`INSERT INTO identity."User" (id, email, display_name, tenant_id, updated_at) VALUES ($1, $2, NULL, $3, NOW())`, [id, `${id}@d7d.example`, tenant]);
    await owner.query(
      `INSERT INTO identity."UserTenantMembership" (id, user_id, tenant_id, is_active, invite_status, updated_at) VALUES ($1, $2, $3, true, 'ACTIVE', NOW())`,
      [membershipOf(id), id, tenant],
    );
    for (const key of roles) {
      await owner.query(`INSERT INTO identity."UserTenantMembershipRole" (id, membership_id, role_id) VALUES (gen_random_uuid(), $1, $2)`, [membershipOf(id), await roleId(key)]);
    }
  }

  async function grantAtVersion(tenant: string, principal: string, scopes: string[]): Promise<void> {
    const version = resolver.grant(tenant, principal, scopes);
    await owner.query(
      `INSERT INTO identity."AuthorizationVersion" (id, tenant_id, principal_id, version, updated_at) VALUES (gen_random_uuid(), $1, $2, $3, NOW())
       ON CONFLICT (tenant_id, principal_id) DO UPDATE SET version = EXCLUDED.version`,
      [tenant, principal, version],
    );
  }

  const versionOf = async (principal: string): Promise<number> =>
    (await owner.query<{ version: number }>(`SELECT version FROM identity."AuthorizationVersion" WHERE tenant_id = $1 AND principal_id = $2`, [TENANT, principal])).rows[0]?.version ?? 1;

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    owner = new Client({ connectionString: url });
    await owner.connect();
    for (const p of allMigrations()) await owner.query(readFileSync(p, 'utf8'));

    await owner.query(`INSERT INTO identity."Tenant" (id, name, slug, status, updated_at) VALUES ($1, 'd7d org', 'd7d-org', 'ACTIVE', NOW())`, [TENANT]);
    await owner.query(`INSERT INTO identity."Tenant" (id, name, slug, status, updated_at) VALUES ($1, 'd7d other', 'd7d-other', 'ACTIVE', NOW())`, [OTHER_TENANT]);
    await roleId('tenant_owner');
    await seedUser(ADMIN, TENANT, ['tenant_admin']);
    await seedUser(MANAGER, TENANT, []);
    await seedUser(MEMBER, TENANT, []);
    await seedUser(PLAIN, TENANT, []);
    await seedUser(FOREIGN, OTHER_TENANT, ['tenant_admin']);
    await grantAtVersion(TENANT, MANAGER, ['sign:member:manage', 'sign:envelope:read']);
    await grantAtVersion(TENANT, PLAIN, ['sign:envelope:read']);

    const kp = await generateKeyPair('RS256');
    const env: Record<string, string> = {
      DATABASE_URL: url,
      AUTH_AUDIENCE: 'aramo-d7b-org-commands-spec',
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
      .useValue(resolver)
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

  const replace = (user_id: string, tenant_id: string, role_keys: string[]) => ({
    tenant_id,
    user_id,
    role_keys,
    actor: { actor_type: 'system' as const, actor_id: null },
    request_id: `itest-${user_id.slice(-2)}`,
  });

  it('(1) roles/replace makes a tenant admin the owner, moves the authorization version on and audits it', async () => {
    const before = await versionOf(ADMIN);
    const r = await cmd('commerce').replaceRoles(replace(ADMIN, TENANT, ['tenant_admin', 'tenant_owner']));
    expect(r).toMatchObject({ tenant_id: TENANT, user_id: ADMIN, membership_id: membershipOf(ADMIN), before_role_keys: ['tenant_admin'], changed: true });
    expect([...r.role_keys].sort()).toEqual(['tenant_admin', 'tenant_owner']);
    expect(await versionOf(ADMIN)).toBeGreaterThan(before);
    const audit = await owner.query(`SELECT event_type FROM identity."IdentityAuditEvent" WHERE tenant_id = $1 AND subject_id = $2`, [TENANT, ADMIN]);
    expect(audit.rows.map((x) => x['event_type'])).toContain('identity.tenant_user.role_assigned');
    await expect(cmd('commerce').replaceRoles(replace(ADMIN, TENANT, ['tenant_admin', 'tenant_owner']))).resolves.toMatchObject({ changed: false });
  });

  it('(2) roles/replace refuses another tenant, a role outside the policy and a caller with no policy', async () => {
    await expect(cmd('commerce').replaceRoles(replace(FOREIGN, TENANT, ['tenant_admin', 'tenant_owner']))).rejects.toMatchObject({ refusal: { status: 404 } });
    await expect(cmd('commerce').replaceRoles(replace(MEMBER, TENANT, ['tenant_owner']))).rejects.toBeInstanceOf(OrgCommandRefusedError);
    await expect(cmd('commerce').replaceRoles(replace(ADMIN, TENANT, ['tenant_owner']))).rejects.toMatchObject({ refusal: { status: 403 } });
    await expect(cmd('ats').replaceRoles(replace(ADMIN, TENANT, ['tenant_admin']))).rejects.toThrow();
    const roles = await owner.query(
      `SELECT r.key FROM identity."UserTenantMembershipRole" mr JOIN identity."Role" r ON r.id = mr.role_id WHERE mr.membership_id = $1`,
      [membershipOf(FOREIGN)],
    );
    expect(roles.rows.map((x) => x['key'])).toEqual(['tenant_admin']);
  });

  it('(3) Sign custom roles: the actor scopes are resolved by org-service', async () => {
    const created = await cmd('sign').createSignCustomRole({ tenant_id: TENANT, actor_user_id: MANAGER, request_id: 'itest-c', name: 'Readers', scope_keys: ['sign:envelope:read'] });
    expect(created.role).toMatchObject({ name: 'Readers', scope_keys: ['sign:envelope:read'], member_count: 0 });
    const id = created.role.id;
    await expect(cmd('sign').assignSignCustomRole({ tenant_id: TENANT, actor_user_id: MANAGER, request_id: 'itest-a', custom_role_id: id, user_id: MEMBER })).resolves.toMatchObject({ assigned: true });
    const list = await cmd('sign').signCustomRoles({ tenant_id: TENANT });
    expect(list.roles.map((x) => [x.id, x.member_count])).toEqual([[id, 1]]);
    const members = await cmd('sign').signCustomRoleMembers({ tenant_id: TENANT });
    expect(members.members.find((m) => m.user_id === MEMBER)?.custom_role_ids).toEqual([id]);
    await expect(cmd('sign').createSignCustomRole({ tenant_id: TENANT, actor_user_id: PLAIN, request_id: 'itest-p', name: 'Nope', scope_keys: ['sign:envelope:read'] })).rejects.toMatchObject({ refusal: { status: 403 } });
    await expect(cmd('sign').unassignSignCustomRole({ tenant_id: TENANT, actor_user_id: MANAGER, request_id: 'itest-u', custom_role_id: id, user_id: MEMBER })).resolves.toMatchObject({ unassigned: true });
    await expect(cmd('sign').deleteSignCustomRole({ tenant_id: TENANT, actor_user_id: MANAGER, request_id: 'itest-d', custom_role_id: id })).resolves.toMatchObject({ deleted: true });
    // The other tenant's view never sees this tenant's roles.
    await expect(cmd('sign').signCustomRoles({ tenant_id: OTHER_TENANT })).resolves.toEqual({ tenant_id: OTHER_TENANT, roles: [] });
  });

  it('(4) audit-events: ats records an allowlisted event; anything else is refused', async () => {
    const post = async (event_type: string): Promise<number> => {
      const req = buildOrgAuditEventRequest({
        baseUrl: base,
        event: { tenant_id: TENANT, actor_type: 'user', actor_id: ADMIN, event_type, subject_id: MEMBER, event_payload: {} },
        caller: 'ats',
        secret: KEYS.ats,
        nowSec: Math.floor(Date.now() / 1000),
      });
      return (await fetch(req.url, { method: req.method, headers: req.headers, body: req.body })).status;
    };
    expect(await post('identity.contact.deleted')).toBe(201);
    expect(await post('identity.tenant_user.role_assigned')).toBe(400);
  });

  it('(5) tenants/billing-region/lock: commerce holds a tenant once (kept, never moved), audits the hold; outside the policy is refused', async () => {
    const lock = (tenant_id: string, region: string, request_id: string) => ({ tenant_id, region, request_id });
    await expect(cmd('commerce').lockBillingRegion(lock(TENANT, 'US', 'itest-l1'))).resolves.toEqual({ tenant_id: TENANT, region: 'US', changed: true });
    await expect(cmd('commerce').lockBillingRegion(lock(TENANT, 'IN', 'itest-l2'))).resolves.toEqual({ tenant_id: TENANT, region: 'US', changed: false });
    const held = await owner.query(`SELECT region FROM identity."TenantBillingRegionPolicy" WHERE tenant_id = $1`, [TENANT]);
    expect(held.rows.map((x) => x['region'])).toEqual(['US']);
    const audit = await owner.query(`SELECT event_payload FROM identity."IdentityAuditEvent" WHERE tenant_id = $1 AND event_type = 'identity.tenant.billing_region_locked'`, [TENANT]);
    expect(audit.rows.map((x) => x['event_payload'])).toEqual([{ region: 'US', source: 'commerce', request_id: 'itest-l1' }]);
    await expect(cmd('commerce').lockBillingRegion(lock(OTHER_TENANT, 'GB', 'itest-l3'))).rejects.toMatchObject({ refusal: { status: 403 } });
    await expect(cmd('commerce').lockBillingRegion(lock('01900000-0000-7000-8000-0000000d7dff', 'US', 'itest-l4'))).rejects.toMatchObject({ refusal: { status: 404 } });
    await expect(cmd('ats').lockBillingRegion(lock(OTHER_TENANT, 'US', 'itest-l5'))).rejects.toThrow();
    const other = await owner.query(`SELECT 1 FROM identity."TenantBillingRegionPolicy" WHERE tenant_id = $1`, [OTHER_TENANT]);
    expect(other.rowCount).toBe(0);
  });
});
