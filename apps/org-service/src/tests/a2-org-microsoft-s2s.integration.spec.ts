import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import {
  ORG_MICROSOFT_CONNECTION_PATH,
  ORG_MICROSOFT_TOKEN_PATH,
  ORG_S2S_KEY_ENV,
  ORG_S2S_BODY_DIGEST_PARAM,
  buildOrgMicrosoftConnectionRequest,
  buildOrgMicrosoftTokenRequest,
  isOrgMicrosoftConnectionV1,
  isOrgMicrosoftTokenResponseV1,
  orgS2sBodyDigest,
  signOrgServiceRequest,
  type OrgS2sCaller,
} from '@aramo/org-connections';
import { Test, type TestingModule } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { exportSPKI, generateKeyPair } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../app/app.module.js';
import { ORG_MICROSOFT_APP_CREDENTIAL_SOURCE } from '../app/microsoft/microsoft-app-credential.source.js';
import { ORG_MICROSOFT_FETCH } from '../app/microsoft/microsoft-http.js';

import { ConfigurableTestResolver } from './support/test-auth-harness.js';
import { withOrgCommerceFake } from './support/commerce-contract-fake.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED D-5 (a) — ONE org-service
// DB-backed spec, limited to what A2-1 / A2-2 / A2-3 touch, against real Postgres 17 with every repo
// migration and deploy/db-roles/aramo-domain-roles.sql applied:
//   (1) A2-2 — GET /internal/org/microsoft/connection reads a real org_integration: the v1 shape with
//       the granted and revoked sites, REVOKED as stored, 404 not_connected without a row;
//   (2) A2-1 — the route caller lists over HTTP on the token and connection routes: only `sign`
//       passes; ats / documents are refused 403 before the signature is checked; a v1 request (no
//       caller) and a sign request signed with another caller's key are 401; the token is minted
//       from the real connection row (Microsoft faked at the fetch port);
//   (3) A2-3 — the role script leaves aramo_sign_rw nothing on org_integration (a login granted it is
//       refused 42501), converges from the pre-A2 SELECT grant, and aramo_org_rw keeps full DML.
// CI runs it (ARAMO_RUN_INTEGRATION=1); never against production.

const ROOT = resolve(__dirname, '../../../..');
const ROLES_SQL = readFileSync(resolve(ROOT, 'deploy/db-roles/aramo-domain-roles.sql'), 'utf8');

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

const CONNECTED = '01900000-0000-7000-8000-0000000a2d51';
const REVOKED = '01900000-0000-7000-8000-0000000a2d52';
const SIGN_OFF = '01900000-0000-7000-8000-0000000a2d53';
const NONE = '01900000-0000-7000-8000-0000000a2d54';
// ms_tenant_id is UNIQUE: one Microsoft tenant per seeded connection.
const MS_TENANT = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const MS_TENANT_BY_TENANT: Readonly<Record<string, string>> = {
  [CONNECTED]: MS_TENANT,
  [REVOKED]: '72f988bf-86f1-41af-91ab-2d7cd011db48',
  [SIGN_OFF]: '72f988bf-86f1-41af-91ab-2d7cd011db49',
};
const GRANTED_BY = '01900000-0000-7000-8000-0000000a2d5f';

// TEST-ONLY per-caller keys (one distinct value each).
const KEYS: Readonly<Record<OrgS2sCaller, string>> = {
  sign: 'a2-itest-org-s2s-key-sign',
  ats: 'a2-itest-org-s2s-key-ats',
  documents: 'a2-itest-org-s2s-key-documents',
  auth: 'a2-itest-org-s2s-key-auth',
  platform: 'a2-itest-org-s2s-key-platform',
  // COMMERCE-OWNER-1 S6b — commerce-service is an org caller (roles/replace, region-lock, account holders).
  commerce: 'a2-itest-org-s2s-key-commerce',
  org: 'a2-itest-org-to-ats-key',
};

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('Org Phase 3 Amendment A2 — organization S2S and Sign connection read (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let owner: Client;
  let app: INestApplication;
  let module: TestingModule;
  let base = '';
  const savedEnv: Record<string, string | undefined> = {};
  const now = (): number => Math.floor(Date.now() / 1000);

  const code = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'ok';
    } catch (e) {
      return (e as { code?: string }).code ?? 'error';
    }
  };

  async function seedConnection(tenantId: string, status: 'CONNECTED' | 'REVOKED', signEnabled: boolean): Promise<string> {
    const r = await owner.query<{ id: string }>(
      `INSERT INTO org_integration."MicrosoftConnection" (id, tenant_id, ms_tenant_id, status, app, sign_enabled, consented_at, updated_at)
       VALUES (gen_random_uuid(), $1::uuid, $2, $3, 'aramo', $4, NOW(), NOW()) RETURNING id::text`,
      [tenantId, MS_TENANT_BY_TENANT[tenantId] ?? MS_TENANT, status, signEnabled],
    );
    return r.rows[0]?.id ?? '';
  }

  async function seedSite(connectionId: string, siteId: string, name: string, grantedAt: string, revokedAt: string | null): Promise<void> {
    await owner.query(
      `INSERT INTO org_integration."SharePointSite"
         (id, connection_id, site_id, site_url, display_name, granted_role, permission_id, granted_by, granted_at, revoked_at, updated_at)
       VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, 'write', 'itest-permission', $5::uuid, $6::timestamptz, $7::timestamptz, NOW())`,
      [connectionId, siteId, `https://contoso.sharepoint.com/sites/${name.toLowerCase()}`, name, GRANTED_BY, grantedAt, revokedAt],
    );
  }

  function connectionUrl(tenantId: string): string {
    return `${base}${ORG_MICROSOFT_CONNECTION_PATH}?tenant_id=${tenantId}`;
  }

  async function getAs(caller: OrgS2sCaller, url: string, key = KEYS[caller]): Promise<Response> {
    return fetch(url, { headers: { ...signOrgServiceRequest({ method: 'GET', url, caller, secret: key, nowSec: now() }), accept: 'application/json' } });
  }

  async function tokenAs(caller: OrgS2sCaller, tenantId: string, key = KEYS[caller]): Promise<Response> {
    const body = { tenant_id: tenantId, product: 'sign' };
    const url = `${base}${ORG_MICROSOFT_TOKEN_PATH}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(body)}`;
    const headers = signOrgServiceRequest({ method: 'POST', url, caller, secret: key, nowSec: now() });
    return fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  async function reason(res: Response): Promise<unknown> {
    const j = (await res.json()) as { error?: { details?: { reason?: unknown } } };
    return j.error?.details?.reason;
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    owner = new Client({ connectionString: url });
    await owner.connect();
    for (const p of allMigrations()) await owner.query(readFileSync(p, 'utf8'));
    await owner.query(ROLES_SQL);

    const c1 = await seedConnection(CONNECTED, 'CONNECTED', true);
    await seedSite(c1, 'contoso.sharepoint.com,1,2', 'Legal', '2026-12-14T10:00:00Z', null);
    await seedSite(c1, 'contoso.sharepoint.com,3,4', 'Archive', '2026-12-13T10:00:00Z', '2026-12-14T09:00:00Z');
    await seedConnection(REVOKED, 'REVOKED', true);
    await seedConnection(SIGN_OFF, 'CONNECTED', false);

    const kp = await generateKeyPair('RS256');
    const env: Record<string, string> = {
      DATABASE_URL: url,
      AUTH_AUDIENCE: 'aramo-a2-org-s2s-spec',
      AUTH_PUBLIC_KEY: await exportSPKI(kp.publicKey as never),
      MAILER_PROVIDER: 'stub',
      ORG_MICROSOFT_ENABLED: '1',
      ORG_MICROSOFT_CLIENT_ID: '11111111-2222-3333-4444-555555555555',
      ARAMO_ENV: 'test',
      [ORG_S2S_KEY_ENV.sign]: KEYS.sign,
      [ORG_S2S_KEY_ENV.ats]: KEYS.ats,
      [ORG_S2S_KEY_ENV.documents]: KEYS.documents,
      [ORG_S2S_KEY_ENV.org]: KEYS.org,
      ORG_S2S_SIGNING_SECRET: KEYS.sign, // the retired shared key configures nothing
    };
    for (const [k, v] of Object.entries(env)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }

    // Nothing reaches Microsoft or Secrets Manager: the Graph token endpoint answers a fixed
    // app-only token and the "Aramo" app credential is a key generated for this run.
    const testKey = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
    module = await withOrgCommerceFake(Test.createTestingModule({ imports: [AppModule] }))
      .overrideProvider(EFFECTIVE_AUTHORIZATION_RESOLVER)
      .useValue(new ConfigurableTestResolver())
      .overrideProvider(ORG_MICROSOFT_FETCH)
      .useValue(async (u: string) => ({
        ok: u.startsWith('https://login.microsoftonline.com/'),
        status: u.startsWith('https://login.microsoftonline.com/') ? 200 : 599,
        json: async () => ({ access_token: 'eyJ0eXAiOiJKV1QifQ.a2.token', expires_in: 3600, token_type: 'Bearer' }),
      }))
      .overrideProvider(ORG_MICROSOFT_APP_CREDENTIAL_SOURCE)
      .useValue({ get: async () => ({ private_key_pem: testKey, x5t: Buffer.from('ab'.repeat(20), 'hex').toString('base64url') }) })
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
  }, 60_000);

  // ── (1) A2-2 — the connection read against org_integration ──
  it('(1) a connected organization: the v1 shape, both sites (granted and revoked) as stored, no-store', async () => {
    const r = buildOrgMicrosoftConnectionRequest({ baseUrl: base, tenant_id: CONNECTED, secret: KEYS.sign, nowSec: now() });
    const res = await fetch(r.url, { headers: r.headers });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const body = (await res.json()) as unknown;
    expect(isOrgMicrosoftConnectionV1(body)).toBe(true);
    const conn = body as { status: string; ms_tenant_id: string; sign_enabled: boolean; ats_enabled: boolean; sites: Array<{ display_name: string; granted: boolean; revoked_at: string | null }> };
    expect(conn).toMatchObject({ status: 'CONNECTED', ms_tenant_id: MS_TENANT, sign_enabled: true, ats_enabled: false });
    const byName = Object.fromEntries(conn.sites.map((s) => [s.display_name, s]));
    expect(byName['Legal']).toMatchObject({ granted: true, revoked_at: null });
    expect(byName['Archive']).toMatchObject({ granted: false });
    expect(byName['Archive']?.revoked_at).not.toBeNull();
  });

  it('(1) a revoked connection is answered as stored; no row ⇒ 404 not_connected', async () => {
    const revoked = await getAs('sign', connectionUrl(REVOKED));
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as { status: string }).status).toBe('REVOKED');
    const none = await getAs('sign', connectionUrl(NONE));
    expect(none.status).toBe(404);
    expect(await reason(none)).toBe('not_connected');
  });

  // ── (2) A2-1 — the caller lists over HTTP ──
  it.each(['ats', 'documents', 'org'] as const)('(2) caller %s on the connection and token routes ⇒ 403 caller_not_allowed', async (caller) => {
    const read = await getAs(caller, connectionUrl(CONNECTED));
    expect(read.status).toBe(403);
    expect(await reason(read)).toBe('caller_not_allowed');
    const token = await tokenAs(caller, CONNECTED);
    expect(token.status).toBe(403);
    expect(await reason(token)).toBe('caller_not_allowed');
  });

  it('(2) a v1 request (no caller header) and a sign request signed with the ats key ⇒ 401', async () => {
    const url = connectionUrl(CONNECTED);
    const signed = signOrgServiceRequest({ method: 'GET', url, caller: 'sign', secret: KEYS.sign, nowSec: now() });
    const noCaller = Object.fromEntries(Object.entries(signed).filter(([k]) => k !== 'x-aramo-org-s2s-caller'));
    expect((await fetch(url, { headers: noCaller })).status).toBe(401);
    expect((await getAs('sign', url, KEYS.ats)).status).toBe(401);
    expect((await getAs('sign', url, 'the-retired-shared-key')).status).toBe(401);
  });

  it('(2) sign mints a token from the real connection row; Sign not enabled ⇒ 409 product_not_enabled', async () => {
    const r = buildOrgMicrosoftTokenRequest({ baseUrl: base, tenant_id: CONNECTED, secret: KEYS.sign, nowSec: now() });
    const ok = await fetch(r.url, { method: r.method, headers: r.headers, body: r.body });
    expect(ok.status).toBe(200);
    expect(isOrgMicrosoftTokenResponseV1(await ok.json())).toBe(true);
    const off = await tokenAs('sign', SIGN_OFF);
    expect(off.status).toBe(409);
    expect(await reason(off)).toBe('product_not_enabled');
  });

  // ── (3) A2-3 — the role script ──
  it('(3) aramo_sign_rw has nothing on org_integration (converging from the pre-A2 SELECT grant); aramo_org_rw keeps full DML', async () => {
    // The pre-A2 state: the Phase 3 R-4 SELECT grant. A re-run of the script must revoke it.
    await owner.query('GRANT USAGE ON SCHEMA org_integration TO aramo_sign_rw');
    await owner.query('GRANT SELECT ON ALL TABLES IN SCHEMA org_integration TO aramo_sign_rw');
    await owner.query('ALTER DEFAULT PRIVILEGES IN SCHEMA org_integration GRANT SELECT ON TABLES TO aramo_sign_rw');
    await owner.query(ROLES_SQL);

    await owner.query(`CREATE ROLE a2_sign_login LOGIN PASSWORD 'a2_sign_login'`);
    await owner.query('GRANT aramo_sign_rw TO a2_sign_login');
    await owner.query(`CREATE ROLE a2_org_login LOGIN PASSWORD 'a2_org_login'`);
    await owner.query('GRANT aramo_org_rw TO a2_org_login');
    const login = (user: string) => new Client({ host: container.getHost(), port: container.getPort(), database: container.getDatabase(), user, password: user });
    const sign = login('a2_sign_login');
    const org = login('a2_org_login');
    await sign.connect();
    await org.connect();
    try {
      const tables = (await owner.query<{ t: string }>(`SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'org_integration' ORDER BY 1`)).rows;
      expect(tables.length, 'org_integration must have tables (no vacuous proof)').toBeGreaterThanOrEqual(3);
      expect((await sign.query(`SELECT has_schema_privilege(current_user, 'org_integration', 'USAGE') AS u`)).rows[0].u).toBe(false);
      for (const { t } of tables) {
        expect(await code(sign.query(`SELECT 1 FROM ${t} LIMIT 1`)), t).toBe('42501');
        expect(await code(org.query(`SELECT 1 FROM ${t} LIMIT 1`)), t).toBe('ok');
      }
      const acl = await owner.query(
        `SELECT count(*)::int AS n FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
           CROSS JOIN LATERAL aclexplode(d.defaclacl) a
          WHERE n.nspname = 'org_integration' AND a.grantee = 'aramo_sign_rw'::regrole`,
      );
      expect(acl.rows[0].n).toBe(0);
      expect(await code(org.query(`UPDATE org_integration."MicrosoftConnection" SET updated_at = NOW() WHERE tenant_id = $1::uuid`, [CONNECTED]))).toBe('ok');
    } finally {
      await sign.end().catch(() => undefined);
      await org.end().catch(() => undefined);
    }
  });
});
