import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import { ORG_S2S_KEY_ENV, OrgDirectoryUnavailableError, OrgSignRetentionDirectoryHttpClient, type OrgS2sCaller } from '@aramo/org-connections';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { exportSPKI, generateKeyPair } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../app/app.module.js';

import { ConfigurableTestResolver } from './support/test-auth-harness.js';
import { withOrgCommerceFake } from './support/commerce-contract-fake.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — ONE org-service DB-backed spec for Sign's
// batch-job reads, against real Postgres 17 with every repo migration applied, over HTTP through the STRICT
// production OrgS2sRequestGuard, called with the production OrgSignRetentionDirectoryHttpClient (caller sign):
//   (1) tenants/legal-holds answers exactly the held tenants;
//   (2) users/lifecycle answers the three E-1 predicates at the instant asked for — a closed tenant (closed_at,
//       else status_changed_at), an inactive membership (deactivated_at, else updated_at), an inactive account
//       (deactivated_at, else updated_at) — each only when that time is at or before as_of; a user is matched only
//       inside the tenant named in the pair; an unknown pair is three false values; request order is kept;
//   (3) any other caller is refused (the client, signed with another key, fails closed).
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

const OPEN = '01900000-0000-7000-8000-0000000d5e01';
const HELD = '01900000-0000-7000-8000-0000000d5e02';
const CLOSED = '01900000-0000-7000-8000-0000000d5e03';
const ACTIVE_U = '01900000-0000-7000-8000-0000000d5e11';
const REMOVED_U = '01900000-0000-7000-8000-0000000d5e12';
const DEACT_U = '01900000-0000-7000-8000-0000000d5e13';
const LATE_U = '01900000-0000-7000-8000-0000000d5e14';
const CLOSED_U = '01900000-0000-7000-8000-0000000d5e15';
const UNKNOWN = '01900000-0000-7000-8000-0000000d5eff';

const CUTOFF = new Date('2026-06-01T00:00:00.000Z');
const BEFORE = '2026-05-01T00:00:00Z';
const AFTER = '2026-07-01T00:00:00Z';

const KEYS: Readonly<Record<OrgS2sCaller, string>> = {
  sign: 'd7b-s5-itest-key-sign',
  ats: 'd7b-s5-itest-key-ats',
  documents: 'd7b-s5-itest-key-documents',
  auth: 'd7b-s5-itest-key-auth',
  platform: 'd7b-s5-itest-key-platform',
  // COMMERCE-OWNER-1 S6b — commerce-service is an org caller (roles/replace, region-lock, account holders).
  commerce: 'd7b-s5-itest-key-commerce',
  org: 'd7b-s5-itest-org-to-ats-key',
};

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) R-6 — org-service Sign batch-job reads (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let owner: Client;
  let app: INestApplication;
  let module: TestingModule;
  let base = '';
  const resolver = new ConfigurableTestResolver();
  const savedEnv: Record<string, string | undefined> = {};

  const sign = (): OrgSignRetentionDirectoryHttpClient => new OrgSignRetentionDirectoryHttpClient({ env: { ORG_SERVICE_URL: base, [ORG_S2S_KEY_ENV.sign]: KEYS.sign } as NodeJS.ProcessEnv });

  async function seedUser(id: string, tenant: string, user: { active: boolean; at: string | null }, membership: { active: boolean; at: string | null }): Promise<void> {
    await owner.query(`INSERT INTO identity."User" (id, email, tenant_id, is_active, deactivated_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)`, [
      id,
      `${id}@d5e.example`,
      tenant,
      user.active,
      user.at,
      user.at ?? BEFORE,
    ]);
    await owner.query(
      `INSERT INTO identity."UserTenantMembership" (id, user_id, tenant_id, is_active, deactivated_at, invite_status, updated_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'ACTIVE', $5)`,
      [id, tenant, membership.active, membership.at, membership.at ?? BEFORE],
    );
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    owner = new Client({ connectionString: url });
    await owner.connect();
    for (const p of allMigrations()) await owner.query(readFileSync(p, 'utf8'));
    await owner.query(`INSERT INTO identity."Tenant" (id, name, status, updated_at) VALUES ($1, 'd5e open', 'ACTIVE', NOW())`, [OPEN]);
    await owner.query(`INSERT INTO identity."Tenant" (id, name, status, legal_hold, updated_at) VALUES ($1, 'd5e held', 'ACTIVE', true, NOW())`, [HELD]);
    // Closed before the cutoff, with no closed_at: the status change time applies.
    await owner.query(`INSERT INTO identity."Tenant" (id, name, status, closed_at, status_changed_at, updated_at) VALUES ($1, 'd5e closed', 'CLOSED', NULL, $2, NOW())`, [CLOSED, BEFORE]);
    await seedUser(ACTIVE_U, OPEN, { active: true, at: null }, { active: true, at: null });
    await seedUser(REMOVED_U, OPEN, { active: true, at: null }, { active: false, at: BEFORE });
    // Deactivated with no deactivated_at: updated_at applies.
    await seedUser(DEACT_U, OPEN, { active: false, at: null }, { active: true, at: null });
    await seedUser(LATE_U, OPEN, { active: false, at: AFTER }, { active: false, at: AFTER });
    await seedUser(CLOSED_U, CLOSED, { active: true, at: null }, { active: true, at: null });

    const kp = await generateKeyPair('RS256');
    const env: Record<string, string> = {
      DATABASE_URL: url,
      AUTH_AUDIENCE: 'aramo-d7b-org-sign-retention-spec',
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

  it('(1) legal holds: exactly the held tenants', async () => {
    await expect(sign().tenantsUnderLegalHold()).resolves.toEqual([HELD]);
  });

  it('(2) lifecycle: the three predicates at the cutoff, tenant-matched, unknown = false, in request order', async () => {
    const pairs = [
      { tenant_id: OPEN, user_id: ACTIVE_U },
      { tenant_id: OPEN, user_id: REMOVED_U },
      { tenant_id: OPEN, user_id: DEACT_U },
      { tenant_id: OPEN, user_id: LATE_U },
      { tenant_id: CLOSED, user_id: CLOSED_U },
      { tenant_id: HELD, user_id: DEACT_U },
      { tenant_id: OPEN, user_id: UNKNOWN },
    ];
    const out = await sign().usersLifecycle({ as_of: CUTOFF, pairs });
    expect(out.map((i) => [i.user_id, i.tenant_closed, i.membership_inactive, i.user_inactive])).toEqual([
      [ACTIVE_U, false, false, false],
      [REMOVED_U, false, true, false],
      [DEACT_U, false, false, true],
      [LATE_U, false, false, false],
      [CLOSED_U, true, false, false],
      // DEACT_U is OPEN's user: asked under HELD, nothing matches.
      [DEACT_U, false, false, false],
      [UNKNOWN, false, false, false],
    ]);
    const later = await sign().usersLifecycle({ as_of: new Date('2026-08-01T00:00:00.000Z'), pairs: [{ tenant_id: OPEN, user_id: LATE_U }] });
    expect(later[0]).toMatchObject({ membership_inactive: true, user_inactive: true });
  });

  it('(3) a request not signed with Sign\'s key is refused (fail closed)', async () => {
    const asAts = new OrgSignRetentionDirectoryHttpClient({ env: { ORG_SERVICE_URL: base, [ORG_S2S_KEY_ENV.sign]: KEYS.ats } as NodeJS.ProcessEnv });
    await expect(asAts.tenantsUnderLegalHold()).rejects.toBeInstanceOf(OrgDirectoryUnavailableError);
  });
});
