import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION } from '@aramo/common';

import { PrismaService } from '../lib/prisma/prisma.service.js';
import { SignInLinkRepository } from '../lib/sign-in-link.repository.js';

// D-7(b) (LOCKED) R-2 / R-5, PO ruling H1 — S4b part 2: auth-service's sign-in link operations on REAL PostgreSQL 17
// over auth_storage (moved here from libs/identity d7b-sign-in-link-retirement and auth-signin-1-idp-policy with
// the tables): the retirement removal (every link, its provider record and the pending links naming the user, in
// one transaction, idempotently) and facts; the provider records (idempotent, CHECKed, the W2 C1 returning
// record); the email proof and the verified-email lookup's link evidence; a link is never re-pointed.
// Only the sign-in link tables are created (CREATE SCHEMA + the move migration on a database without identity):
// no foreign key leaves auth_storage, so no identity row is needed.

const ROOT = resolve(__dirname, '../../../..');

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('SignInLinkRepository (real Postgres 17, auth_storage)', () => {
  let container: StartedPostgreSqlContainer;
  let prisma: PrismaService;
  let repo: SignInLinkRepository;
  const user = randomUUID();
  const other = randomUUID();
  let googleLink = '';

  const insertLink = async (a: { user_id: string; provider: string; subject: string; email: string | null; idp?: string; at?: string }): Promise<string> => {
    const id = randomUUID();
    await prisma.$executeRawUnsafe(
      `INSERT INTO auth_storage."ExternalIdentity" (id, provider, provider_subject, user_id, email_snapshot, created_at, updated_at) VALUES ($1::uuid, $2, $3, $4::uuid, $5, $6::timestamptz, now())`,
      id,
      a.provider,
      a.subject,
      a.user_id,
      a.email,
      a.at ?? new Date().toISOString(),
    );
    if (a.idp !== undefined) await prisma.$executeRawUnsafe(`INSERT INTO auth_storage."ExternalIdentityIdp" (external_identity_id, idp) VALUES ($1::uuid, $2)`, id, a.idp);
    return id;
  };

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    prisma = new PrismaService(container.getConnectionUri());
    await prisma.$connect();
    await prisma.$executeRawUnsafe('CREATE SCHEMA IF NOT EXISTS auth_storage');
    const sql = readFileSync(resolve(ROOT, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION), 'utf8');
    for (const stmt of sql.replace(/--[^\n]*$/gm, '').split(/;\s*\n/)) if (stmt.trim().length > 0) await prisma.$executeRawUnsafe(stmt.trim());
    repo = new SignInLinkRepository(prisma);
    await insertLink({ user_id: user, provider: 'cognito', subject: 'sub-ada', email: 'ada@example.com', idp: 'google', at: '2026-01-02T03:04:05.000Z' });
    googleLink = await insertLink({ user_id: user, provider: 'google', subject: 'g-ada', email: 'ada@example.com' });
    // Another user with a provider-recorded link for the same email: (c) shared identity.
    await insertLink({ user_id: other, provider: 'cognito', subject: 'sub-other', email: 'ADA@example.com', idp: 'microsoft' });
    await prisma.$executeRawUnsafe(
      `INSERT INTO auth_storage."PendingIdentityLink" (id, handle_hash, provider, provider_subject, idp, reason, matched_user_id, expires_at) VALUES ($1::uuid, 'h1', 'apple', 'a1', 'apple', 'idp_identity_conflict', $2::uuid, now() + interval '10 minutes')`,
      randomUUID(),
      user,
    );
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await container?.stop();
  });

  it('resolution and link: a subject resolves to its user; an existing (provider, subject) is never re-pointed', async () => {
    expect(await repo.userIdBySubject({ provider: 'cognito', provider_subject: 'sub-ada' })).toBe(user);
    expect(await repo.userIdBySubject({ provider: 'cognito', provider_subject: 'nobody' })).toBeNull();
    const again = await repo.link({ user_id: other, provider: 'cognito', provider_subject: 'sub-ada', email_snapshot: null });
    expect(again).toMatchObject({ user_id: user, created: false });
    const fresh = await repo.link({ user_id: other, provider: 'cognito', provider_subject: 'sub-new', email_snapshot: 'o@example.com' });
    expect(fresh).toMatchObject({ user_id: other, created: true });
  });

  it('email proof and matches: only a provider-recorded link whose snapshot equals the email (normalized)', async () => {
    expect((await repo.emailProvenAt(user, ' ADA@Example.com '))?.toISOString()).toBe('2026-01-02T03:04:05.000Z');
    expect(await repo.emailProvenAt(user, 'eve@example.com')).toBeNull();
    expect((await repo.usersWithFederatedEmailLink([user, other, randomUUID()], 'ada@example.com')).sort()).toEqual([user, other].sort());
    expect(await repo.usersWithFederatedEmailLink([user], 'eve@example.com')).toEqual([]);
  });

  it('provider records: idempotent, CHECKed at the database; a returning legacy link is recorded once for its own user only', async () => {
    await repo.recordLinkIdp(googleLink, 'google');
    await repo.recordLinkIdp(googleLink, 'google');
    expect(await repo.recordedIdps(user)).toEqual(['google']);
    await expect(prisma.$executeRawUnsafe(`INSERT INTO auth_storage."ExternalIdentityIdp" (external_identity_id, idp) VALUES ($1::uuid, 'facebook')`, randomUUID())).rejects.toThrow();
    const legacyUser = randomUUID();
    await insertLink({ user_id: legacyUser, provider: 'cognito', subject: `legacy-${legacyUser}`, email: null });
    expect(await repo.recordReturningLinkIdp({ user_id: other, provider: 'cognito', provider_subject: `legacy-${legacyUser}`, idp: 'microsoft' })).toBe(false);
    expect(await repo.hasUnrecordedLink(legacyUser)).toBe(true);
    expect(await repo.recordReturningLinkIdp({ user_id: legacyUser, provider: 'cognito', provider_subject: `legacy-${legacyUser}`, idp: 'microsoft' })).toBe(true);
    expect(await repo.hasUnrecordedLink(legacyUser)).toBe(false);
    expect(await repo.recordReturningLinkIdp({ user_id: legacyUser, provider: 'cognito', provider_subject: `legacy-${legacyUser}`, idp: 'google' })).toBe(false);
    expect(await repo.recordedIdps(legacyUser)).toEqual(['microsoft']);
  });

  it('retirement facts and removal: every link, provider record and pending link of the user, never another user’s; a repeat answers zeros', async () => {
    await expect(repo.retirementFacts(user, ['ada@example.com'])).resolves.toEqual({ cognito_sub: 'sub-ada', links: 2, shared_identity_users: 1 });
    await expect(repo.retirementFacts(randomUUID(), [])).resolves.toEqual({ cognito_sub: null, links: 0, shared_identity_users: 0 });
    await expect(repo.removeAllForUser(user)).resolves.toEqual({ external_identities: 2, external_identity_idps: 2, pending_links: 1 });
    expect(await repo.userIdBySubject({ provider: 'cognito', provider_subject: 'sub-ada' })).toBeNull();
    expect(await repo.userIdBySubject({ provider: 'cognito', provider_subject: 'sub-other' })).toBe(other);
    await expect(repo.removeAllForUser(user)).resolves.toEqual({ external_identities: 0, external_identity_idps: 0, pending_links: 0 });
  });
});
