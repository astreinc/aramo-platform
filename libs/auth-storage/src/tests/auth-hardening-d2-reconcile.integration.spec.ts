import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION } from '@aramo/common';

import { PrismaService } from '../lib/prisma/prisma.service.js';
import { SignInLinkRepository } from '../lib/sign-in-link.repository.js';

// §5 Auth-Hardening Directive 2 — reconcile-spine, the SECURITY-CRITICAL core. Moved from libs/identity with the
// sign-in link tables (Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5, S4b part 2): the link
// primitive is now auth-service's SignInLinkRepository.link over auth_storage.
//
// Federated login reconciles a verified email to its existing Aramo account by LINKING the federated Cognito `sub`
// to that user. The failure mode is ACCOUNT-TAKEOVER: if the link primitive RE-POINTS an already-linked sub to a
// different user, an attacker could hijack an existing identity. Against real Postgres 17:
//   1. CREATE path — linking an ABSENT sub creates the mapping; the sub then resolves to the user.
//   2. ★ TAKEOVER-CLOSED — linking an ALREADY-LINKED sub to a DIFFERENT user is a NO-OP: the existing mapping is
//      UNCHANGED (sub still → original user, email_snapshot not rewritten), and the caller is told whose it is.
//   3. IDEMPOTENT re-link — re-linking the same (sub → user) pair is a clean no-op.

const ROOT = resolve(__dirname, '../../../..');
const PROVIDER = 'cognito';
const SUB_X = 'federated-sub-x-0001';
const USER_A = '01900000-0000-7000-8000-0000000000a1';
const USER_B = '01900000-0000-7000-8000-0000000000b2';
const EMAIL_A = 'owner.a@aramo.test';
const EMAIL_B = 'attacker.b@aramo.test';

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('Auth-Hardening D2 — the link primitive never re-points (real Postgres 17, auth_storage)', () => {
  let container: StartedPostgreSqlContainer;
  let prisma: PrismaService;
  let repo: SignInLinkRepository;

  const raw = async (sub: string) =>
    (await prisma.$queryRawUnsafe<Array<{ user_id: string; email_snapshot: string | null }>>(
      `SELECT user_id::text, email_snapshot FROM auth_storage."ExternalIdentity" WHERE provider = $1 AND provider_subject = $2`,
      PROVIDER,
      sub,
    ))[0] ?? null;

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    prisma = new PrismaService(container.getConnectionUri());
    await prisma.$connect();
    await prisma.$executeRawUnsafe('CREATE SCHEMA IF NOT EXISTS auth_storage');
    const sql = readFileSync(resolve(ROOT, AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION), 'utf8');
    for (const stmt of sql.replace(/--[^\n]*$/gm, '').split(/;\s*\n/)) if (stmt.trim().length > 0) await prisma.$executeRawUnsafe(stmt.trim());
    repo = new SignInLinkRepository(prisma);
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await container?.stop();
  }, 60_000);

  it('1 — links an absent sub to the user (create), then resolves by sub', async () => {
    expect(await repo.userIdBySubject({ provider: PROVIDER, provider_subject: SUB_X })).toBeNull();
    expect(await repo.link({ user_id: USER_A, provider: PROVIDER, provider_subject: SUB_X, email_snapshot: EMAIL_A })).toMatchObject({ user_id: USER_A, created: true });
    expect(await repo.userIdBySubject({ provider: PROVIDER, provider_subject: SUB_X })).toBe(USER_A);
  });

  it('2 — ★ refuses to re-point an already-linked sub to a different user (takeover-closed)', async () => {
    expect((await raw(SUB_X))?.user_id).toBe(USER_A);
    const attempt = await repo.link({ user_id: USER_B, provider: PROVIDER, provider_subject: SUB_X, email_snapshot: EMAIL_B });
    expect(attempt).toMatchObject({ user_id: USER_A, created: false });
    expect(await repo.userIdBySubject({ provider: PROVIDER, provider_subject: SUB_X })).toBe(USER_A);
    const after = await raw(SUB_X);
    expect(after?.user_id).toBe(USER_A);
    expect(after?.email_snapshot).toBe(EMAIL_A);
  });

  it('3 — re-linking the same sub→user pair is an idempotent no-op', async () => {
    expect(await repo.link({ user_id: USER_A, provider: PROVIDER, provider_subject: SUB_X, email_snapshot: EMAIL_A })).toMatchObject({ user_id: USER_A, created: false });
    expect(await repo.userIdBySubject({ provider: PROVIDER, provider_subject: SUB_X })).toBe(USER_A);
  });
});
