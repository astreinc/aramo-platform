import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { Client } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5 / R-8 (S4b) — the migration spec of the
// TenantRiskState move (identity → sign), on real Postgres, applied as production applies it (prod-order:
// every identity migration, then every sign migration up to the move, then the move as ONE transaction):
//   - copy: every row and column (ids, timestamps, step-up code columns) lands in sign."TenantRiskState";
//   - verify + drop: the identity source is gone after a matching copy;
//   - refuse on a checksum mismatch: the whole file rolls back (source kept, nothing in sign);
//   - refuse when sign already holds rows while the source still exists;
//   - an empty / absent source: the Sign table alone.

const ROOT = resolve(__dirname, '../../../..');
const MOVE = '20261215120000_d7b_tenant_risk_state_to_sign';

function migrationsOf(lib: string): { name: string; path: string }[] {
  const dir = resolve(ROOT, `libs/${lib}/prisma/migrations`);
  return readdirSync(dir).filter((n) => /^\d/.test(n)).sort().map((n) => ({ name: n, path: resolve(dir, n, 'migration.sql') }));
}
const MOVE_SQL = readFileSync(resolve(ROOT, `libs/sign/prisma/migrations/${MOVE}/migration.sql`), 'utf8');

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('D-7(b) R-5 — TenantRiskState moves to sign (real Postgres)', () => {
  let container: StartedPostgreSqlContainer | null = null;
  let db: Client;

  const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await db.query(sql, params)).rows[0] as T;
  const exists = async (rel: string): Promise<boolean> => (await one<{ r: string | null }>(`SELECT to_regclass($1)::text AS r`, [rel])).r !== null;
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

  async function tenant(): Promise<string> {
    const id = randomUUID();
    const slug = `r-${id.slice(0, 8)}`;
    await db.query(`INSERT INTO identity."Tenant" (id, name, slug, kind, status, is_active, updated_at) VALUES ($1,$2,$3,'PERSONAL','ACTIVE',true, now())`, [id, `T ${slug}`, slug]);
    return id;
  }

  beforeEach(async () => {
    // Close the previous client BEFORE stopping its container (else 57P01 surfaces as an unhandled error).
    if (db !== undefined) await db.end().catch(() => undefined);
    await container?.stop();
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    db = new Client({ connectionString: container.getConnectionUri() });
    await db.connect();
    for (const m of migrationsOf('identity')) await db.query(readFileSync(m.path, 'utf8'));
    for (const m of migrationsOf('sign').filter((x) => x.name < MOVE)) await db.query(readFileSync(m.path, 'utf8'));
  }, 240_000);

  afterAll(async () => {
    await db?.end();
    await container?.stop();
  }, 60_000);

  it('copies every row and column, then drops the identity source', async () => {
    const a = await tenant();
    const b = await tenant();
    await db.query(
      `INSERT INTO identity."TenantRiskState" (tenant_id, state, step_up_required, review_pending, phone_e164, phone_verified_at, reason, decided_by, created_at, updated_at, step_up_code_hash, step_up_code_attempts)
       VALUES ($1, 'review', true, true, '+15555550100', NULL, 'held', $3, '2026-01-02T03:04:05.123Z', '2026-02-03T04:05:06.456Z', 'h', 2),
              ($2, 'closed', false, false, NULL, '2026-03-04T05:06:07Z', 'owner closed', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL, 0)`,
      [a, b, randomUUID()],
    );
    const before = await db.query(`SELECT * FROM identity."TenantRiskState" ORDER BY tenant_id`);

    await applyMove();

    expect(await exists('identity."TenantRiskState"')).toBe(false);
    const after = await db.query(`SELECT * FROM sign."TenantRiskState" ORDER BY tenant_id`);
    expect(after.rows).toEqual(before.rows);
  }, 120_000);

  it('refuses on a checksum mismatch: the whole move rolls back and the source is kept', async () => {
    const a = await tenant();
    await db.query(`INSERT INTO identity."TenantRiskState" (tenant_id, state, reason) VALUES ($1, 'clear', 'original')`, [a]);
    // Pre-create the Sign table with a trigger that alters the copy (CREATE TABLE IF NOT EXISTS keeps it).
    await db.query(MOVE_SQL.slice(0, MOVE_SQL.indexOf(');', MOVE_SQL.indexOf('CREATE TABLE IF NOT EXISTS')) + 2));
    await db.query(
      `CREATE FUNCTION sign.d7b_tamper() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.reason := 'tampered'; RETURN NEW; END $$`,
    );
    await db.query(`CREATE TRIGGER d7b_tamper BEFORE INSERT ON sign."TenantRiskState" FOR EACH ROW EXECUTE FUNCTION sign.d7b_tamper()`);

    await expect(applyMove()).rejects.toThrow(/copy verification failed/);
    expect(await exists('identity."TenantRiskState"')).toBe(true);
    expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM identity."TenantRiskState"`)).n).toBe(1);
    expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM sign."TenantRiskState"`)).n).toBe(0);
  }, 120_000);

  it('refuses when sign already holds rows while the identity source still exists', async () => {
    const a = await tenant();
    await db.query(`INSERT INTO identity."TenantRiskState" (tenant_id, state) VALUES ($1, 'clear')`, [a]);
    await db.query(MOVE_SQL.slice(0, MOVE_SQL.indexOf(');', MOVE_SQL.indexOf('CREATE TABLE IF NOT EXISTS')) + 2));
    await db.query(`INSERT INTO sign."TenantRiskState" (tenant_id, state) VALUES ($1, 'clear')`, [randomUUID()]);

    await expect(applyMove()).rejects.toThrow(/already holds rows/);
    expect(await exists('identity."TenantRiskState"')).toBe(true);
  }, 120_000);

  it('an empty source moves to an empty Sign table; a re-run (source gone) is a no-op', async () => {
    await applyMove();
    expect(await exists('identity."TenantRiskState"')).toBe(false);
    expect(await exists('sign."TenantRiskState"')).toBe(true);
    await applyMove();
    expect((await one<{ n: number }>(`SELECT count(*)::int AS n FROM sign."TenantRiskState"`)).n).toBe(0);
  }, 120_000);
});
