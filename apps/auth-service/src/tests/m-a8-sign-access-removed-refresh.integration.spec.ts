import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Test, type TestingModule } from '@nestjs/testing';
import { ARAMO_POSTGRES_TEST_IMAGE, CommonModule, resolveAuthStorageMigrations } from '@aramo/common';
import { AuthStorageModule } from '@aramo/auth-storage';
import { AUDIT_SINK, JwtIssuerService, PRINCIPAL_DIRECTORY, RefreshOrchestratorService } from '@aramo/auth-core';
import { Client } from 'pg';

import { IdentityAuditSinkAdapter } from '../app/auth/identity-audit-sink.adapter.js';
import { IdentityPrincipalDirectoryAdapter } from '../app/auth/identity-principal-directory.adapter.js';

import { authOrgContractFake } from './support/org-contract-fake.js';
import { generateTestKeyPair } from './test-keys.js';

// Aramo-Sign-Mobile-Amendment-M-A8 §2.4 on real Postgres 17 (auth_storage): the REAL refresh path
// (RefreshOrchestratorService → IdentityPrincipalDirectoryAdapter → org-service's sign-in mint → the real
// RefreshTokenService) after an administrator removed the member's Sign access.
// D-7(b) R-8 (S7): the organization is the shared org contract fake (support/org-contract-fake.ts); the
// removal is org-service's (TenantUserLifecycleService.removeSignAccess — its role change, the revocation of
// the member's Sign refresh tokens and its result are owner coverage in org-service's specs). Here the fake
// takes the Sign role away; auth-service's half is proven:
//   - before removal the Sign session refreshes;
//   - defence in depth: a Sign token that escaped revocation is refused (sign_access_removed) and revoked by
//     the refresh itself — after which it is explicitly_revoked;
//   - the member's ATS (recruiter) session keeps refreshing — ATS access is preserved.

const ROOT = resolve(__dirname, '../../../..');
const sha = (s: string): string => createHash('sha256').update(s).digest('base64url');

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('M-A8 §2.4 — Sign refresh after an administrator removed Sign access (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let db: Client;
  let module: TestingModule;
  const saved: Record<string, string | undefined> = {};
  const TENANT = randomUUID();
  const OWNER = randomUUID();
  const MEMBER = randomUUID();

  const fake = authOrgContractFake();
  const org = fake.org;
  const member = (user: string, roles: string[]): void => {
    org.seedMember({ tenant_id: TENANT, user_id: user, role_keys: roles, email: `u-${user}@acme.test`, display_name: 'Pat' });
  };

  async function token(consumer: string): Promise<string> {
    const plain = randomBytes(32).toString('base64url');
    await db.query(`INSERT INTO auth_storage."RefreshToken" (id, user_id, tenant_id, consumer_type, token_hash, updated_at, expires_at) VALUES ($1,$2,$3,$4,$5, now(), now() + interval '30 days')`, [
      randomUUID(),
      MEMBER,
      TENANT,
      consumer,
      sha(plain),
    ]);
    return plain;
  }

  const refresh = (consumer: 'sign' | 'recruiter', refreshCookie: string) => module.get(RefreshOrchestratorService).handleRefresh({ consumer, refreshCookie });
  const revoked = async (plain: string): Promise<boolean> =>
    (await db.query(`SELECT revoked_at IS NOT NULL AS r FROM auth_storage."RefreshToken" WHERE token_hash = $1`, [sha(plain)])).rows[0]?.r === true;

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    db = new Client({ connectionString: url });
    await db.connect();
    // Only auth-service's own schema: the organization is the contract fake (no identity schema).
    for (const m of resolveAuthStorageMigrations(ROOT)) await db.query(readFileSync(m, 'utf8'));
    org.defineRoles({
      tenant_owner: ['sign:envelope:read', 'tenant:admin:user-manage'],
      recruiter: ['talent:read'],
      sign_sender: ['sign:envelope:read', 'sign:envelope:send'],
    });
    org.seedTenant({ tenant_id: TENANT, name: 'Acme', status: 'ACTIVE', kind: 'BUSINESS', capabilities: ['core', 'sign', 'ats'] });
    member(OWNER, ['tenant_owner']);
    member(MEMBER, ['recruiter', 'sign_sender']);

    const { privatePem, publicPem } = generateTestKeyPair();
    const env: Record<string, string> = {
      DATABASE_URL: url,
      AUTH_AUDIENCE: 'aramo-m-a8-int',
      AUTH_PRIVATE_KEY: privatePem,
      AUTH_PUBLIC_KEY: publicPem,
      AUTH_REFRESH_GRACE_SECONDS: '0',
    };
    for (const k of [...Object.keys(env), 'AUTH_HOST_TENANT_BINDING', 'REDIS_URL']) saved[k] = process.env[k];
    Object.assign(process.env, env);
    // Host binding in its default `log` mode: the refresh carries no host here.
    delete process.env['AUTH_HOST_TENANT_BINDING'];
    delete process.env['REDIS_URL'];

    module = await Test.createTestingModule({
      imports: [CommonModule, AuthStorageModule, ...fake.imports],
      providers: [
        JwtIssuerService,
        RefreshOrchestratorService,
        { provide: PRINCIPAL_DIRECTORY, useClass: IdentityPrincipalDirectoryAdapter },
        { provide: AUDIT_SINK, useClass: IdentityAuditSinkAdapter },
        // D-7(b) R-2 / R-8 — ORG_SIGN_IN_DIRECTORY → the contract fake; SIGN_IN_LINK_STORE → auth_storage.
        ...fake.providers,
      ],
    }).compile();
    await module.init();
  }, 300_000);

  afterAll(async () => {
    await module?.close();
    await db?.end();
    await container?.stop();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }, 60_000);

  it('before removal a Sign session refreshes; after org-service removes Sign access a Sign token that escaped revocation is refused and revoked; the ATS session keeps refreshing', async () => {
    const before = await token('sign');
    const ok = await refresh('sign', before);
    expect(ok.kind).toBe('success');

    const atsPlain = await token('recruiter');
    // org-service's removal (the fake's state): the member keeps recruiter, loses sign_sender.
    org.seedMembership({ tenant_id: TENANT, user_id: MEMBER, role_keys: ['recruiter'] });
    org.bumpAuthzVersion(TENANT, MEMBER);
    expect(org.roleKeysOf(TENANT, MEMBER)).toEqual(['recruiter']);

    // Defence in depth (§2.4): a Sign token issued outside the removal transaction.
    const escaped = await token('sign');
    expect(await refresh('sign', escaped)).toEqual({ kind: 'token_invalid', reason: 'sign_access_removed' });
    expect(await revoked(escaped)).toBe(true);
    expect(await refresh('sign', escaped)).toEqual({ kind: 'token_invalid', reason: 'explicitly_revoked' });
    // auth-service asked org-service for the Sign mint of the member (the consumer half of the removal).
    expect(org.calls.some((c) => c.port === 'signIn' && c.method === 'mint' && (c.args as { consumer: string }).consumer === 'sign')).toBe(true);

    const ats = await refresh('recruiter', atsPlain);
    expect(ats.kind).toBe('success');
  });
});
