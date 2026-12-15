import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import { ORG_S2S_KEY_ENV, OrgTenantCapabilitiesHttpClient, OrgTenantCapabilitiesUnavailableError, type OrgS2sCaller } from '@aramo/org-connections';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { exportSPKI, generateKeyPair } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../app/app.module.js';

import { ConfigurableTestResolver } from './support/test-auth-harness.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + D-4 — PO ruling 2026-12-15 (the Sign API token
// plan check). ONE org-service DB-backed spec, against real Postgres 17 with every repo migration applied, over HTTP
// through the STRICT production OrgS2sRequestGuard, called with the production OrgTenantCapabilitiesHttpClient
// (caller sign):
//   (1) the answer is the tenant's granted, non-revoked capabilities, sorted (the former EntitlementRepository read);
//   (2) a tenant with no rows answers an empty list (the Sign API call is then refused by sign-service);
//   (3) a request not signed with Sign's key is refused (the client fails closed).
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

const PLAN = '01900000-0000-7000-8000-0000000cab01';
const NONE = '01900000-0000-7000-8000-0000000cab02';

const KEYS: Readonly<Record<OrgS2sCaller, string>> = {
  sign: 'd7b-caps-itest-key-sign',
  ats: 'd7b-caps-itest-key-ats',
  documents: 'd7b-caps-itest-key-documents',
  auth: 'd7b-caps-itest-key-auth',
  platform: 'd7b-caps-itest-key-platform',
  org: 'd7b-caps-itest-org-to-ats-key',
};

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) R-3 + D-4 — org-service tenants/capabilities (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let owner: Client;
  let app: INestApplication;
  let module: TestingModule;
  let base = '';
  const resolver = new ConfigurableTestResolver();
  const savedEnv: Record<string, string | undefined> = {};

  const sign = (key = KEYS.sign): OrgTenantCapabilitiesHttpClient =>
    new OrgTenantCapabilitiesHttpClient({ env: { ORG_SERVICE_URL: base, [ORG_S2S_KEY_ENV.sign]: key } as NodeJS.ProcessEnv });

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    owner = new Client({ connectionString: url });
    await owner.connect();
    for (const p of allMigrations()) await owner.query(readFileSync(p, 'utf8'));
    await owner.query(`INSERT INTO identity."Tenant" (id, name, status, updated_at) VALUES ($1, 'caps plan', 'ACTIVE', NOW()), ($2, 'caps none', 'ACTIVE', NOW())`, [PLAN, NONE]);
    await owner.query(
      `INSERT INTO entitlement."TenantEntitlement" (tenant_id, capability, granted_source) VALUES ($1, 'sign', 'PROVISIONING'), ($1, 'core', 'PROVISIONING')`,
      [PLAN],
    );

    const kp = await generateKeyPair('RS256');
    const env: Record<string, string> = {
      DATABASE_URL: url,
      AUTH_AUDIENCE: 'aramo-d7b-org-tenant-capabilities-spec',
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

    module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER).useValue(resolver).compile();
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

  it('(1) the granted capabilities, sorted', async () => {
    expect([...(await sign().capabilities(PLAN))]).toEqual(['core', 'sign']);
  });

  it('(2) a tenant with no entitlement rows answers no capability', async () => {
    expect((await sign().capabilities(NONE)).size).toBe(0);
  });

  it('(3) a request not signed with Sign\'s key is refused (fail closed)', async () => {
    await expect(sign(KEYS.ats).capabilities(PLAN)).rejects.toBeInstanceOf(OrgTenantCapabilitiesUnavailableError);
  });
});
