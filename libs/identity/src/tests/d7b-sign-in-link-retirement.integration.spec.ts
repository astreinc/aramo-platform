import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, resolveIdentityMigrations } from '@aramo/common';

import { IdentityRepository } from '../lib/identity.repository.js';
import { PrismaService } from '../lib/prisma/prisma.service.js';

// D-7(b) (LOCKED) R-2 / R-5, PO ruling H1 — auth-service's account-retirement link operations (reached only
// through its SIGN_IN_LINK_STORE) on REAL PostgreSQL 17 with the identity migrations: the removal takes every
// link, its provider record and the pending links naming the user, in one transaction, idempotently; the facts
// reproduce the retired inspector's (c) check.

const ROOT = resolve(__dirname, '../../../..');
const splitDdl = (sql: string) => sql.replace(/--[^\n]*$/gm, '').split(/;\s*\n/);

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) sign-in link retirement (real Postgres 17)', () => {
  let container: StartedPostgreSqlContainer;
  let prisma: PrismaService;
  let repo: IdentityRepository;
  const tenant = randomUUID();
  const user = randomUUID();
  const other = randomUUID();

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    prisma = new PrismaService(container.getConnectionUri());
    await prisma.$connect();
    for (const p of resolveIdentityMigrations(ROOT)) {
      for (const stmt of splitDdl(readFileSync(p, 'utf8'))) if (stmt.trim().length > 0) await prisma.$executeRawUnsafe(stmt.trim());
    }
    repo = new IdentityRepository(prisma);
    await prisma.$executeRawUnsafe(`INSERT INTO identity."Tenant" (id, name, kind, updated_at) VALUES ('${tenant}', 'T', 'PERSONAL', now())`);
    for (const [id, email] of [
      [user, 'ada@example.com'],
      [other, 'other@example.com'],
    ] as const) {
      await prisma.$executeRawUnsafe(`INSERT INTO identity."User" (id, email, tenant_id, updated_at) VALUES ('${id}', '${email}', '${tenant}', now())`);
    }
    const link = randomUUID();
    await prisma.externalIdentity.create({ data: { id: link, provider: 'cognito', provider_subject: 'sub-ada', user_id: user, email_snapshot: 'ada@example.com' } });
    await prisma.externalIdentityIdp.create({ data: { external_identity_id: link, idp: 'google' } });
    await prisma.externalIdentity.create({ data: { id: randomUUID(), provider: 'google', provider_subject: 'g-ada', user_id: user, email_snapshot: 'ada@example.com' } });
    // Another user with a provider-recorded link for the same email: (c) shared identity.
    const otherLink = randomUUID();
    await prisma.externalIdentity.create({ data: { id: otherLink, provider: 'cognito', provider_subject: 'sub-other', user_id: other, email_snapshot: 'ADA@example.com' } });
    await prisma.externalIdentityIdp.create({ data: { external_identity_id: otherLink, idp: 'microsoft' } });
    await prisma.pendingIdentityLink.create({
      data: { id: randomUUID(), handle_hash: 'h1', provider: 'apple', provider_subject: 'a1', idp: 'apple', reason: 'idp_identity_conflict', matched_user_id: user, expires_at: new Date(Date.now() + 600_000) },
    });
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await container?.stop();
  });

  it('facts: the Cognito subject, the link count and the shared-identity users', async () => {
    await expect(repo.signInLinkFacts(user, ['ada@example.com'])).resolves.toEqual({ cognito_sub: 'sub-ada', links: 2, shared_identity_users: 1 });
    await expect(repo.signInLinkFacts(randomUUID(), [])).resolves.toEqual({ cognito_sub: null, links: 0, shared_identity_users: 0 });
  });

  it('removal: every link, provider record and pending link of the user, never another user’s; a repeat answers zeros', async () => {
    await expect(repo.removeSignInLinksOfUser(user)).resolves.toEqual({ external_identities: 2, external_identity_idps: 1, pending_links: 1 });
    expect(await prisma.externalIdentity.count({ where: { user_id: user } })).toBe(0);
    expect(await prisma.externalIdentity.count({ where: { user_id: other } })).toBe(1);
    expect(await prisma.externalIdentityIdp.count()).toBe(1);
    await expect(repo.removeSignInLinksOfUser(user)).resolves.toEqual({ external_identities: 0, external_identity_idps: 0, pending_links: 0 });
  });
});
