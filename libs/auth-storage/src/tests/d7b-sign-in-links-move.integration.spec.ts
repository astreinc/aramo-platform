import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { Client } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5 / R-8 (S4b part 2) — the migration spec of the
// sign-in link move (identity → auth_storage), on real Postgres, applied as production applies it (prod-order:
// every identity migration, then every auth_storage migration up to the move, then the move as ONE transaction):
//   - copy: every row and column of ExternalIdentity, ExternalIdentityIdp and PendingIdentityLink lands in
//     auth_storage (ids, timestamps, code columns), and the identity sources are gone;
//   - no cross-schema FK: a link may name a user id that identity does not hold; the provider record still
//     cascades with its link inside auth_storage;
//   - refuse on a checksum mismatch: the whole file rolls back (sources kept, nothing in auth_storage);
//   - refuse when auth_storage already holds rows while the source still exists;
//   - an empty / absent source: the auth_storage tables alone, and a re-run is a no-op.

const ROOT = resolve(__dirname, '../../../..');
const MOVE = '20261215140000_d7b_sign_in_links_to_auth_storage';

function migrationsOf(lib: string): { name: string; path: string }[] {
  const dir = resolve(ROOT, `libs/${lib}/prisma/migrations`);
  return readdirSync(dir).filter((n) => /^\d/.test(n)).sort().map((n) => ({ name: n, path: resolve(dir, n, 'migration.sql') }));
}
const MOVE_SQL = readFileSync(resolve(ROOT, `libs/auth-storage/prisma/migrations/${MOVE}/migration.sql`), 'utf8');
// The CREATE statements only (everything before the first DO block).
const CREATE_ONLY = MOVE_SQL.slice(0, MOVE_SQL.indexOf('DO $$'));

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) R-5 — the sign-in link tables move to auth_storage (real Postgres)', () => {
  let container: StartedPostgreSqlContainer | null = null;
  let db: Client;

  const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await db.query(sql, params)).rows[0] as T;
  const exists = async (rel: string): Promise<boolean> => (await one<{ r: string | null }>(`SELECT to_regclass($1)::text AS r`, [rel])).r !== null;
  const count = async (rel: string): Promise<number> => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM ${rel}`)).n;
  const applyMove = async (): Promise<void> => {
    await db.query('BEGIN');
    try {
      await db.query(MOVE_SQL);
      await db.query('COMMIT');
    } catch (e) {
      await db.query('ROLLBACK');
      throw e;
    }
  };

  async function user(): Promise<string> {
    const t = randomUUID();
    const u = randomUUID();
    const slug = `l-${t.slice(0, 8)}`;
    await db.query(`INSERT INTO identity."Tenant" (id, name, slug, kind, status, is_active, updated_at) VALUES ($1,$2,$3,'BUSINESS','ACTIVE',true, now())`, [t, `T ${slug}`, slug]);
    await db.query(`INSERT INTO identity."User" (id, email, tenant_id, updated_at) VALUES ($1, $2, $3, now())`, [u, `${slug}@example.test`, t]);
    return u;
  }

  async function seedLinks(): Promise<{ a: string; linkA: string; linkB: string }> {
    const a = await user();
    const b = await user();
    const linkA = randomUUID();
    const linkB = randomUUID();
    await db.query(
      `INSERT INTO identity."ExternalIdentity" (id, provider, provider_subject, user_id, email_snapshot, created_at, updated_at)
       VALUES ($1, 'Google', 'sub-a', $3, 'a@example.test', '2026-01-02T03:04:05.123Z', '2026-02-03T04:05:06.456Z'),
              ($2, 'cognito', 'sub-b', $4, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      [linkA, linkB, a, b],
    );
    await db.query(`INSERT INTO identity."ExternalIdentityIdp" (external_identity_id, idp, created_at) VALUES ($1, 'google', '2026-01-02T03:04:05.999Z')`, [linkA]);
    await db.query(
      `INSERT INTO identity."PendingIdentityLink" (id, handle_hash, provider, provider_subject, idp, email_snapshot, reason, matched_user_id, expires_at, code_hash, code_attempts, code_target_user_id, code_send_count)
       VALUES ($1, 'h1', 'SignInWithApple', 'sub-p', 'apple', 'a@example.test', 'idp_identity_conflict', $2, '2026-03-04T05:06:07Z', 'c', 2, $2, 1)`,
      [randomUUID(), a],
    );
    return { a, linkA, linkB };
  }

  beforeEach(async () => {
    // Close the previous client BEFORE stopping its container: stopping first terminates the open
    // connection (57P01) and the client's unhandled 'error' event fails the run.
    if (db !== undefined) await db.end().catch(() => undefined);
    await container?.stop();
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    db = new Client({ connectionString: container.getConnectionUri() });
    await db.connect();
    for (const m of migrationsOf('identity')) await db.query(readFileSync(m.path, 'utf8'));
    await db.query('CREATE SCHEMA IF NOT EXISTS auth_storage');
    for (const m of migrationsOf('auth-storage').filter((x) => x.name < MOVE)) await db.query(readFileSync(m.path, 'utf8'));
  }, 240_000);

  afterAll(async () => {
    await db?.end();
    await container?.stop();
  }, 60_000);

  it('copies every row and column of the three tables, then drops the identity sources', async () => {
    const { linkA } = await seedLinks();
    const tables = ['ExternalIdentity', 'ExternalIdentityIdp', 'PendingIdentityLink'];
    const order: Record<string, string> = { ExternalIdentity: 'id', ExternalIdentityIdp: 'external_identity_id', PendingIdentityLink: 'id' };
    const before: Record<string, unknown[]> = {};
    for (const t of tables) before[t] = (await db.query(`SELECT * FROM identity."${t}" ORDER BY ${order[t]}`)).rows;

    await applyMove();

    for (const t of tables) {
      expect(await exists(`identity."${t}"`)).toBe(false);
      expect((await db.query(`SELECT * FROM auth_storage."${t}" ORDER BY ${order[t]}`)).rows).toEqual(before[t]);
    }
    // No FK to identity."User": a link may name any user id. The provider record cascades with its link.
    await db.query(`INSERT INTO auth_storage."ExternalIdentity" (id, provider, provider_subject, user_id, updated_at) VALUES ($1, 'x', 'y', $2, now())`, [randomUUID(), randomUUID()]);
    await db.query(`DELETE FROM auth_storage."ExternalIdentity" WHERE id = $1`, [linkA]);
    expect(await count('auth_storage."ExternalIdentityIdp"')).toBe(0);
  }, 120_000);

  it('refuses on a checksum mismatch: the whole move rolls back and the sources are kept', async () => {
    await seedLinks();
    await db.query(CREATE_ONLY);
    await db.query(`CREATE FUNCTION auth_storage.d7b_tamper() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.email_snapshot := 'tampered'; RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER d7b_tamper BEFORE INSERT ON auth_storage."PendingIdentityLink" FOR EACH ROW EXECUTE FUNCTION auth_storage.d7b_tamper()`);

    await expect(applyMove()).rejects.toThrow(/PendingIdentityLink copy verification failed/);
    expect(await count('identity."ExternalIdentity"')).toBe(2);
    expect(await count('identity."PendingIdentityLink"')).toBe(1);
    expect(await count('auth_storage."ExternalIdentity"')).toBe(0);
    expect(await count('auth_storage."PendingIdentityLink"')).toBe(0);
  }, 120_000);

  it('refuses when auth_storage already holds rows while the identity source still exists', async () => {
    await seedLinks();
    await db.query(CREATE_ONLY);
    await db.query(`INSERT INTO auth_storage."ExternalIdentity" (id, provider, provider_subject, user_id, updated_at) VALUES ($1, 'x', 'y', $2, now())`, [randomUUID(), randomUUID()]);

    await expect(applyMove()).rejects.toThrow(/already holds sign-in link rows/);
    expect(await exists('identity."ExternalIdentity"')).toBe(true);
    expect(await exists('identity."PendingIdentityLink"')).toBe(true);
  }, 120_000);

  it('an empty source moves to empty auth_storage tables; a re-run (source gone) is a no-op', async () => {
    await applyMove();
    for (const t of ['ExternalIdentity', 'ExternalIdentityIdp', 'PendingIdentityLink']) {
      expect(await exists(`identity."${t}"`)).toBe(false);
      expect(await exists(`auth_storage."${t}"`)).toBe(true);
    }
    await applyMove();
    expect(await count('auth_storage."ExternalIdentity"')).toBe(0);
  }, 120_000);
});
