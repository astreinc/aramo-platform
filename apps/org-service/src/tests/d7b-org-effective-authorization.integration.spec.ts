import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import {
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_KEY_ENV,
  buildOrgEffectiveAuthorizationRequest,
  isOrgEffectiveAuthorizationResponseV1,
  type OrgEffectiveAuthorizationRequestV1,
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

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — ONE org-service DB-backed spec for
// the authorization endpoint (POST /internal/org/authorization/effective), against real Postgres 17
// with every repo migration applied, over HTTP through the STRICT production OrgS2sRequestGuard:
//   (1) ok — the RBAC union of the principal's roles, filtered by the consumer scope policy;
//   (2) stale — a token minted at an older revision; the current revision resolves;
//   (3) Sign custom roles — consumer `sign` adds the principal's custom Sign role scopes;
//   (4) entitlement — consumer `sign` gets NO Sign scope until the tenant holds the `sign`
//       capability, read live (no revision bump needed);
//   (5) token_authz_version null (D7B-S1-DV-1) — the current revision, caller `sign` only;
//   (6) unresolvable — the revision store cannot be read ⇒ the endpoint answers unresolvable;
//   (7) the caller list — ats / auth / documents / platform / sign pass; the org → ATS direction 403.
// The JWT guards' EFFECTIVE_AUTHORIZATION_RESOLVER token is bound to the ConfigurableTestResolver (no
// JWT route is called here); the endpoint injects the real IdentityEffectiveAuthorizationResolver class.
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

const TENANT = '01900000-0000-7000-8000-0000000d7b01';
const HOLDER = '01900000-0000-7000-8000-0000000d7b11';
const MOVED = '01900000-0000-7000-8000-0000000d7b12';
const SIGNER = '01900000-0000-7000-8000-0000000d7b13';
const HOLDER_MEMBERSHIP = '01900000-0000-7000-8000-0000000d7b21';
const SIGNER_MEMBERSHIP = '01900000-0000-7000-8000-0000000d7b23';
const ROLE = '01900000-0000-7000-8000-0000000d7b31';
const CUSTOM_ROLE = '01900000-0000-7000-8000-0000000d7b41';

// TEST-ONLY per-caller keys (one distinct value each).
const KEYS: Readonly<Record<OrgS2sCaller, string>> = {
  sign: 'd7b-itest-org-s2s-key-sign',
  ats: 'd7b-itest-org-s2s-key-ats',
  documents: 'd7b-itest-org-s2s-key-documents',
  auth: 'd7b-itest-org-s2s-key-auth',
  platform: 'd7b-itest-org-s2s-key-platform',
  // COMMERCE-OWNER-1 S6b — commerce-service is an org caller (roles/replace, region-lock, account holders).
  commerce: 'd7b-itest-org-s2s-key-commerce',
  org: 'd7b-itest-org-to-ats-key',
};

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) R-1 — org-service authorization endpoint (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let owner: Client;
  let app: INestApplication;
  let module: TestingModule;
  let base = '';
  const savedEnv: Record<string, string | undefined> = {};
  const now = (): number => Math.floor(Date.now() / 1000);

  async function ask(caller: OrgS2sProductCaller, request: OrgEffectiveAuthorizationRequestV1): Promise<{ status: number; body: unknown }> {
    const r = buildOrgEffectiveAuthorizationRequest({ baseUrl: base, request, caller, secret: KEYS[caller], nowSec: now() });
    const res = await fetch(r.url, { method: r.method, headers: r.headers, body: r.body });
    return { status: res.status, body: await res.json() };
  }

  function recruiter(principal: string, version: number | null): OrgEffectiveAuthorizationRequestV1 {
    return { tenant_id: TENANT, principal_id: principal, consumer_type: 'recruiter', actor_kind: 'user', token_authz_version: version };
  }

  function sign(principal: string, version: number | null): OrgEffectiveAuthorizationRequestV1 {
    return { ...recruiter(principal, version), consumer_type: 'sign' };
  }

  async function seedUser(id: string, membershipId: string): Promise<void> {
    await owner.query(`INSERT INTO identity."User" (id, email, display_name, tenant_id, updated_at) VALUES ($1, $2, 'D7b', $3, NOW())`, [id, `${id}@d7b.example`, TENANT]);
    await owner.query(`INSERT INTO identity."UserTenantMembership" (id, user_id, tenant_id, updated_at) VALUES ($1, $2, $3, NOW())`, [membershipId, id, TENANT]);
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    owner = new Client({ connectionString: url });
    await owner.connect();
    for (const p of allMigrations()) await owner.query(readFileSync(p, 'utf8'));

    await owner.query(`INSERT INTO identity."Tenant" (id, name, updated_at) VALUES ($1, 'D7b Org', NOW())`, [TENANT]);
    await seedUser(HOLDER, HOLDER_MEMBERSHIP);
    await seedUser(SIGNER, SIGNER_MEMBERSHIP);
    // One role holding a recruiter scope, a platform scope (never a recruiter's) and a Sign scope.
    await owner.query(`INSERT INTO identity."Role" (id, key, updated_at) VALUES ($1, 'd7b_mixed', NOW())`, [ROLE]);
    for (const key of ['requisition:read', 'platform:tenant:read', 'sign:envelope:read']) {
      await owner.query(`INSERT INTO identity."Scope" (id, key) VALUES (gen_random_uuid(), $1) ON CONFLICT (key) DO NOTHING`, [key]);
      await owner.query(
        `INSERT INTO identity."RoleScope" (id, role_id, scope_id) SELECT gen_random_uuid(), $1, s.id FROM identity."Scope" s WHERE s.key = $2`,
        [ROLE, key],
      );
    }
    for (const m of [HOLDER_MEMBERSHIP, SIGNER_MEMBERSHIP]) {
      await owner.query(`INSERT INTO identity."UserTenantMembershipRole" (id, membership_id, role_id) VALUES (gen_random_uuid(), $1, $2)`, [m, ROLE]);
    }
    // The signer also holds a custom Sign role (Sign Feature-Parity §1.21).
    await owner.query(
      `INSERT INTO identity."SignCustomRole" (id, tenant_id, name, scope_keys, created_by) VALUES ($1, $2, 'Reporter', ARRAY['sign:report:read']::text[], $3)`,
      [CUSTOM_ROLE, TENANT, HOLDER],
    );
    await owner.query(
      `INSERT INTO identity."SignCustomRoleAssignment" (id, tenant_id, custom_role_id, membership_id, created_by) VALUES (gen_random_uuid(), $1, $2, $3, $4)`,
      [TENANT, CUSTOM_ROLE, SIGNER_MEMBERSHIP, HOLDER],
    );
    // MOVED's revision moved on to 2.
    await owner.query(`INSERT INTO identity."AuthorizationVersion" (id, tenant_id, principal_id, version, updated_at) VALUES (gen_random_uuid(), $1, $2, 2, NOW())`, [TENANT, MOVED]);

    const kp = await generateKeyPair('RS256');
    const env: Record<string, string> = {
      DATABASE_URL: url,
      AUTH_AUDIENCE: 'aramo-d7b-org-authorization-spec',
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
    delete process.env['REDIS_URL']; // the in-memory scope cache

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

  it('(1) ok — the RBAC union, filtered for the recruiter consumer (no platform, no Sign scope)', async () => {
    const r = await ask('auth', recruiter(HOLDER, 1));
    expect(r.status).toBe(200);
    expect(isOrgEffectiveAuthorizationResponseV1(r.body)).toBe(true);
    expect(r.body).toEqual({ status: 'ok', scopes: ['requisition:read'] });
    const platform = await ask('platform', { ...recruiter(HOLDER, 1), consumer_type: 'platform' });
    expect(platform.body).toEqual({ status: 'ok', scopes: ['platform:tenant:read'] });
  });

  it('(2) stale — a token minted before the revision moved on; the current revision resolves', async () => {
    expect((await ask('ats', recruiter(MOVED, 1))).body).toEqual({ status: 'stale' });
    expect((await ask('ats', recruiter(MOVED, 2))).body).toEqual({ status: 'ok', scopes: [] });
  });

  it('(4) entitlement — no Sign scope until the tenant holds `sign`; read live', async () => {
    // COMMERCE-OWNER-1 S2 R-4 — caller `sign` also receives the tenant's capabilities (read from commerce).
    expect((await ask('sign', sign(SIGNER, 1))).body).toEqual({ status: 'ok', scopes: [], capabilities: [] });
    await owner.query(`INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source) VALUES ($1::uuid, 'sign', 'PROVISIONING') ON CONFLICT DO NOTHING`, [TENANT]);
    const after = await ask('sign', sign(SIGNER, 1));
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({ status: 'ok' });
    expect((after.body as { scopes: string[] }).scopes).toContain('sign:envelope:read');
    expect((after.body as { capabilities: string[] }).capabilities).toContain('sign');
  });

  it('(3) Sign custom roles — consumer `sign` adds the custom role scopes; the holder without one does not get them', async () => {
    const signer = (await ask('sign', sign(SIGNER, 1))).body as { scopes: string[] };
    expect(signer.scopes).toEqual(expect.arrayContaining(['sign:envelope:read', 'sign:report:read']));
    const holder = (await ask('documents', sign(HOLDER, 1))).body as { scopes: string[] };
    expect(holder.scopes).toContain('sign:envelope:read');
    expect(holder.scopes).not.toContain('sign:report:read');
    // A custom role never reaches a recruiter consumer.
    expect((await ask('auth', recruiter(SIGNER, 1))).body).toEqual({ status: 'ok', scopes: ['requisition:read'] });
  });

  it('(5) token_authz_version null — the current revision, from caller `sign` only', async () => {
    expect((await ask('sign', sign(MOVED, null))).body).toMatchObject({ status: 'ok', scopes: [] });
    const signer = await ask('sign', sign(SIGNER, null));
    expect((signer.body as { scopes: string[] }).scopes).toContain('sign:report:read');
    for (const caller of ['ats', 'auth', 'documents', 'platform'] as const) {
      const r = await ask(caller, recruiter(HOLDER, null));
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ error: { details: { reason: 'invalid_authorization_request', field: 'token_authz_version' } } });
    }
  });

  it('(7) the caller list — every listed caller passes; the org → ATS direction is refused 403', async () => {
    for (const caller of ['ats', 'auth', 'documents', 'platform', 'sign'] as const) {
      expect((await ask(caller, recruiter(HOLDER, 1))).status).toBe(200);
    }
    const r = buildOrgEffectiveAuthorizationRequest({ baseUrl: base, request: recruiter(HOLDER, 1), caller: 'sign', secret: KEYS.sign, nowSec: now() });
    const res = await fetch(r.url, { method: r.method, headers: { ...r.headers, [ORG_S2S_CALLER_HEADER]: 'org' }, body: r.body });
    expect(res.status).toBe(403);
    const wrongKey = buildOrgEffectiveAuthorizationRequest({ baseUrl: base, request: recruiter(HOLDER, 1), caller: 'auth', secret: KEYS.platform, nowSec: now() });
    expect((await fetch(wrongKey.url, { method: wrongKey.method, headers: wrongKey.headers, body: wrongKey.body })).status).toBe(401);
  });

  it('(6) unresolvable — the revision store cannot be read', async () => {
    await owner.query(`ALTER TABLE identity."AuthorizationVersion" RENAME TO "AuthorizationVersion_d7b_hidden"`);
    try {
      const r = await ask('auth', recruiter(HOLDER, 1));
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ status: 'unresolvable' });
      expect((await ask('sign', sign(SIGNER, null))).body).toEqual({ status: 'unresolvable' });
    } finally {
      await owner.query(`ALTER TABLE identity."AuthorizationVersion_d7b_hidden" RENAME TO "AuthorizationVersion"`);
    }
  });
});
