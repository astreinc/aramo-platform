import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { CommerceTransport, CommerceUsageClient, COMMERCE_USAGE_TIMEOUT_MS } from '@aramo/commerce-contracts';
import { ATS_USAGE_OUTBOX_TABLE, UsageOutboxRelay, recordAtsUsage } from '@aramo/usage-outbox';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { type CommerceOwner, startCommerceOwner } from '../testing/commerce-owner.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) AC-6 — a usage event exists if and only if the domain write commits. Real Postgres 17:
// the ATS outbox (ats_usage."UsageOutbox", libs/usage-outbox) is written by recordAtsUsage INSIDE the domain write's
// transaction; the lease-safe relay delivers it over the real signed wire to commerce-service (in-process,
// startCommerceOwner), whose ingest records metering."UsageEvent" idempotently on (source, source_event_id).
//   commit            → one outbox row → one UsageEvent; the outbox row is settled (deleted)
//   rollback          → no outbox row → no UsageEvent
//   duplicate delivery → the same event delivered twice (a relay crash after ingest, before settle) → still one UsageEvent

const ROOT = resolve(__dirname, '../../../..');
const migrationsOf = (dir: string): string[] =>
  readdirSync(resolve(ROOT, dir))
    .filter((n) => /^\d/.test(n))
    .sort()
    .map((n) => resolve(ROOT, dir, n, 'migration.sql'));

/** recordAtsUsage's Prisma surface and the relay's, over one pg client (tagged template → $n parameters). */
function prismaOf(c: Client) {
  return {
    $executeRaw: async (t: TemplateStringsArray, ...v: unknown[]) => (await c.query(t.reduce((a, s, i) => `${a}$${String(i)}${s}`), v)).rowCount ?? 0,
    $queryRawUnsafe: async <T>(q: string, ...v: unknown[]): Promise<T> => (await c.query(q, v)).rows as T,
    $executeRawUnsafe: async (q: string, ...v: unknown[]): Promise<number> => (await c.query(q, v)).rowCount ?? 0,
  };
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('AC-6 usage outbox: event iff the domain write commits (Postgres 17, real commerce wire)', { timeout: 180_000 }, () => {
  let container: StartedPostgreSqlContainer;
  let pg: Client;
  let owner: CommerceOwner;
  let relay: UsageOutboxRelay;
  const warnings: string[] = [];
  const saved: Record<string, string | undefined> = {};
  let TENANT = randomUUID();

  const usageEvents = async (): Promise<Array<{ source: string; source_event_id: string; quantity: number }>> =>
    (await pg.query(`SELECT source, source_event_id::text AS source_event_id, quantity FROM metering."UsageEvent" WHERE tenant_id = $1::uuid ORDER BY recorded_at`, [TENANT])).rows;
  const outboxCount = async (): Promise<number> => Number((await pg.query(`SELECT count(*) AS n FROM ats_usage."UsageOutbox"`)).rows[0].n);

  /** A domain write and its usage event in ONE transaction; `fail` aborts it after both statements ran. */
  async function domainWrite(event_id: string, fail: boolean): Promise<void> {
    await pg.query('BEGIN');
    try {
      await pg.query(`INSERT INTO ac6_domain.thing (id, tenant_id) VALUES ($1::uuid, $2::uuid)`, [event_id, TENANT]);
      await recordAtsUsage(prismaOf(pg), { tenant_id: TENANT, event_type: 'ats.submittal.created', event_id });
      if (fail) throw new Error('domain write refused after the usage row was written');
      await pg.query('COMMIT');
    } catch (e) {
      await pg.query('ROLLBACK');
      if (!fail) throw e;
    }
  }

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    pg = new Client({ connectionString: url });
    await pg.connect();
    for (const m of [...migrationsOf('libs/metering/prisma/migrations'), ...migrationsOf('libs/usage-outbox/prisma/migrations')]) await pg.query(readFileSync(m, 'utf8'));
    await pg.query(`CREATE SCHEMA ac6_domain; CREATE TABLE ac6_domain.thing (id uuid PRIMARY KEY, tenant_id uuid NOT NULL)`);
    for (const k of ['DATABASE_URL', 'COMMERCE_SERVICE_URL']) saved[k] = process.env[k];
    process.env['DATABASE_URL'] = url;
    owner = await startCommerceOwner();
    const usage = new CommerceUsageClient(new CommerceTransport({ caller: 'ats', timeoutMs: COMMERCE_USAGE_TIMEOUT_MS * 5 }));
    relay = new UsageOutboxRelay(prismaOf(pg), ATS_USAGE_OUTBOX_TABLE, usage, { warn: (m) => warnings.push(m) });
  }, 300_000);

  afterAll(async () => {
    await owner?.close();
    await pg?.end();
    await container?.stop();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }, 60_000);

  beforeEach(async () => {
    await pg.query(`TRUNCATE ats_usage."UsageOutbox", ac6_domain.thing`);
    // A fresh tenant per case (metering."UsageEvent" is the retained usage record: never deleted here).
    TENANT = randomUUID();
    warnings.length = 0;
  });

  it('commit: the domain row and its outbox row commit together; the relay delivers exactly one UsageEvent and settles the row', async () => {
    const id = randomUUID();
    await domainWrite(id, false);
    expect(await outboxCount()).toBe(1);
    expect(await relay.drainOnce()).toEqual({ claimed: 1, delivered: 1, refused: 0, kept: 0 });
    expect(await outboxCount()).toBe(0);
    expect(await usageEvents()).toEqual([{ source: 'ats', source_event_id: id, quantity: 1 }]);
  });

  it('rollback: no domain row, no outbox row, nothing to deliver, no UsageEvent', async () => {
    await domainWrite(randomUUID(), true);
    expect(Number((await pg.query(`SELECT count(*) AS n FROM ac6_domain.thing`)).rows[0].n)).toBe(0);
    expect(await outboxCount()).toBe(0);
    expect(await relay.drainOnce()).toEqual({ claimed: 0, delivered: 0, refused: 0, kept: 0 });
    expect(await usageEvents()).toEqual([]);
  });

  it('duplicate delivery: the same event ingested twice (crash after ingest, before settle) records ONE UsageEvent', async () => {
    const id = randomUUID();
    await domainWrite(id, false);
    const row = (await pg.query(`SELECT event_id::text AS event_id, kind, tenant_id::text AS tenant_id, event_type, quantity, occurred_at FROM ats_usage."UsageOutbox"`)).rows[0];
    // The first delivery reached commerce but the relay never settled it (the row is still there) …
    const usage = new CommerceUsageClient(new CommerceTransport({ caller: 'ats', timeoutMs: COMMERCE_USAGE_TIMEOUT_MS * 5 }));
    await usage.ingest([{ event_id: row.event_id, kind: 'metering', tenant_id: row.tenant_id, event_type: row.event_type, quantity: Number(row.quantity), occurred_at: new Date(row.occurred_at), idempotency_key: null, source_ref: null }]);
    expect(await usageEvents()).toHaveLength(1);
    // … so the relay delivers it again: commerce answers it (idempotent) and the row settles.
    const pass = await relay.drainOnce();
    expect(pass.claimed).toBe(1);
    expect(pass.kept).toBe(0);
    expect(await outboxCount()).toBe(0);
    expect(await usageEvents()).toEqual([{ source: 'ats', source_event_id: id, quantity: 1 }]);
  });
});
