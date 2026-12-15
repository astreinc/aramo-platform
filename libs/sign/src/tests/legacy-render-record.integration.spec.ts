import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaService } from '../index.js';
import type { SignOrgFactsPort } from '../lib/ports/sign-org-facts.port.js';
import { SignLegacyRenderArchiveRepository } from '../lib/privacy/sign-legacy-render-archive.repository.js';
import { decideLegacyRenderErasure, LEGACY_RENDER_ERASURE_LOCK_SQL, type LegacyRenderErasureAdmission } from '../lib/privacy/sign-legacy-render-erasure.js';
import { SignTalentErasureRepository } from '../lib/privacy/sign-talent-erasure.repository.js';

// Aramo-Documents-Service-Amendment-A4-Sign-Render-History-Moves-Into-Sign-v1_0-LOCKED A4-1 / A4-5 —
// sign."LegacyRenderRecord" on real Postgres 17 with the full sign migration chain:
//   - the guard rejects every UPDATE and TRUNCATE, and every DELETE outside Sign's erasure paths;
//   - the row integrity checks (row_md5 = md5(row text), row id / tenant = the columns, the D-2 key);
//   - account deletion (path 2, D-7(b) PO ruling 2026-12-15: sign migration
//     20261215150000_sign_legacy_render_guard_lock): Sign decides from org-service's answer
//     (decideLegacyRenderErasure, unit-proven in apps/sign-service d7b-legacy-render-erasure-lock.spec.ts)
//     and eraseUnenveloped deletes under the tenant's account-deletion lock: the tenant's never-sent
//     rows only (an envelope-linked row and another tenant's rows stay); the same DELETE without the
//     lock, the lock of another tenant, or the lock taken in another transaction is refused. The guard
//     reads nothing outside sign: no identity stand-in schema exists in this database;
//   - the talent-erasure contract (path 3): erase() removes the archived IdempotencyKey / OutboxEvent
//     rows naming the record, counted in the existing counters; the same DELETE outside the
//     contract's lock is refused.
// The retention purge path (path 1) is proven in apps/sign-service sign-retention-purge.integration.spec.ts.

const ROOT = resolve(__dirname, '../../../..');
const migrations = (): string[] => {
  const dir = resolve(ROOT, 'libs/sign/prisma/migrations');
  return readdirSync(dir).filter((n) => /^\d/.test(n)).sort().map((n) => resolve(dir, n, 'migration.sql'));
};

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('A4-1 sign."LegacyRenderRecord" — real Postgres 17', () => {
  let container: StartedPostgreSqlContainer;
  let db: Client;
  let prisma: PrismaService;
  let archive: SignLegacyRenderArchiveRepository;
  let erasure: SignTalentErasureRepository;
  const PERSONAL = randomUUID();
  const BUSINESS = randomUUID();
  const OTHER = randomUUID();
  const AUTHOR = randomUUID();

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    db = new Client({ connectionString: url });
    await db.connect();
    // No identity schema at all: after migration 20261215150000 the guard reads nothing outside sign.
    // The applied A4 function body referenced it, but PL/pgSQL resolves tables only when a statement runs,
    // and the later CREATE OR REPLACE replaces that body before any DELETE here.
    for (const m of migrations()) await db.query(readFileSync(m, 'utf8'));
    prisma = new PrismaService(url);
    await prisma.$connect();
    archive = new SignLegacyRenderArchiveRepository(prisma);
    // No tenant is under legal hold here (the hold itself is proven in the talent-erasure specs).
    erasure = new SignTalentErasureRepository(prisma, { tenantUnderLegalHold: async () => false } as unknown as SignOrgFactsPort);
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await db?.end();
    await container?.stop();
  });

  // One archive row, written as the cut-over writes it (the owner login): the row JSON, its md5.
  async function put(o: { tenant: string; table: string; doc?: string | null; envelopeDoc?: string | null; extra?: Record<string, unknown>; key?: string | null }): Promise<string> {
    const id = randomUUID();
    const row = { id, tenant_id: o.tenant, created_by: AUTHOR, ...(o.extra ?? {}) };
    await db.query(
      `INSERT INTO "sign"."LegacyRenderRecord" (id, tenant_id, legacy_table, legacy_document_id, envelope_document_id, sign_object_key, occurred_at, "row", row_md5)
       SELECT $1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, $6, now(), j, md5(j::text) FROM (SELECT $7::jsonb AS j) x`,
      [id, o.tenant, o.table, o.doc === undefined ? id : o.doc, o.envelopeDoc ?? null, o.key ?? null, JSON.stringify(row)],
    );
    return id;
  }
  const count = async (tenant: string): Promise<number> =>
    Number((await db.query(`SELECT count(*)::int AS n FROM "sign"."LegacyRenderRecord" WHERE tenant_id = $1`, [tenant])).rows[0].n);

  it('rejects UPDATE and TRUNCATE for every caller, and a DELETE outside Sign erasure / purge', async () => {
    const id = await put({ tenant: PERSONAL, table: 'Document' });
    await expect(db.query(`UPDATE "sign"."LegacyRenderRecord" SET archived_at = now() WHERE id = $1`, [id])).rejects.toThrow(/UPDATE is rejected/);
    await expect(db.query(`TRUNCATE "sign"."LegacyRenderRecord"`)).rejects.toThrow(/TRUNCATE is rejected/);
    await expect(db.query(`DELETE FROM "sign"."LegacyRenderRecord" WHERE id = $1`, [id])).rejects.toThrow(/DELETE only through Sign erasure or retention purge/);
    expect(await count(PERSONAL)).toBeGreaterThan(0);
  });

  it('refuses a row whose md5, identity or object key does not match', async () => {
    const id = randomUUID();
    const j = JSON.stringify({ id, tenant_id: PERSONAL });
    const ins = (rowId: string, md5: string, key: string | null = null, table = 'Document') =>
      db.query(
        `INSERT INTO "sign"."LegacyRenderRecord" (id, tenant_id, legacy_table, legacy_document_id, sign_object_key, occurred_at, "row", row_md5)
         VALUES ($1, $2, $5, $1, $4, now(), $3::jsonb, $6)`,
        [rowId, PERSONAL, j, key, table, md5],
      );
    await expect(ins(id, '0'.repeat(32))).rejects.toThrow(/row_md5_check/);
    const md5 = (await db.query(`SELECT md5($1::jsonb::text) AS h`, [j])).rows[0].h as string;
    await expect(ins(randomUUID(), md5)).rejects.toThrow(/row_identity_check/);
    await expect(ins(id, md5, `tenants/${PERSONAL}/legacy-renders/${randomUUID()}/${id}`, 'DocumentArtifact')).rejects.toThrow(/object_key_check/);
    await expect(ins(id, md5, `tenants/${PERSONAL}/legacy-renders/${id}/${id}`, 'Document')).rejects.toThrow(/object_key_check/);
    // The admitted insert uses a tenant no other case counts, so the account-deletion case's
    // PERSONAL key list is not polluted by this row.
    const own = randomUUID();
    const oj = JSON.stringify({ id, tenant_id: own });
    await expect(
      db.query(
        `INSERT INTO "sign"."LegacyRenderRecord" (id, tenant_id, legacy_table, legacy_document_id, sign_object_key, occurred_at, "row", row_md5)
         VALUES ($1, $2, 'DocumentArtifact', $1, $3, now(), $4::jsonb, md5($4::jsonb::text))`,
        [id, own, `tenants/${own}/legacy-renders/${id}/${id}`, oj],
      ),
    ).resolves.toBeDefined();
    // A4-3a (v1.1): an enveloped document's file is copied too, so the key is admitted with an envelope link.
    const enveloped = randomUUID();
    const elsewhere = randomUUID(); // a tenant no other case counts
    const ej = JSON.stringify({ id: enveloped, tenant_id: elsewhere });
    await expect(
      db.query(
        `INSERT INTO "sign"."LegacyRenderRecord" (id, tenant_id, legacy_table, legacy_document_id, envelope_document_id, sign_object_key, occurred_at, "row", row_md5)
         VALUES ($1, $2, 'DocumentArtifact', $1, $3, $4, now(), $5::jsonb, md5($5::jsonb::text))`,
        [enveloped, elsewhere, randomUUID(), `tenants/${elsewhere}/legacy-renders/${enveloped}/${enveloped}`, ej],
      ),
    ).resolves.toBeDefined();
  });

  // An admission as sign-service builds it from org-service's answer (find + subject).
  const admit = (tenant: string, kind = 'PERSONAL'): LegacyRenderErasureAdmission => {
    const d = decideLegacyRenderErasure({
      tenant_id: tenant,
      request: { id: randomUUID(), product: 'SIGN', request_type: 'DELETION', status: 'EXECUTING', subject_tenant_id: tenant },
      subject: { tenant_id: tenant, tenant_kind: kind },
    });
    if (!d.admitted) throw new Error(`not admitted: ${d.reason}`);
    return d.admission;
  };

  it('account deletion: under the tenant lock a PERSONAL tenant loses its never-sent rows only', async () => {
    const doc = randomUUID();
    const artifact = randomUUID();
    await put({ tenant: PERSONAL, table: 'DocumentEvent', doc });
    await db.query(
      `INSERT INTO "sign"."LegacyRenderRecord" (id, tenant_id, legacy_table, legacy_document_id, sign_object_key, occurred_at, "row", row_md5)
       SELECT $1::uuid, $2::uuid, 'DocumentArtifact', $3::uuid, $4, now(), j, md5(j::text) FROM (SELECT jsonb_build_object('id', $1::text, 'tenant_id', $2::text) AS j) x`,
      [artifact, PERSONAL, doc, `tenants/${PERSONAL}/legacy-renders/${doc}/${artifact}`],
    );
    const linked = await put({ tenant: PERSONAL, table: 'Document', envelopeDoc: randomUUID() });
    await put({ tenant: OTHER, table: 'Document' });
    await put({ tenant: BUSINESS, table: 'Document' });

    // Without the lock: refused.
    await expect(db.query(`DELETE FROM "sign"."LegacyRenderRecord" WHERE tenant_id = $1 AND envelope_document_id IS NULL`, [PERSONAL])).rejects.toThrow(/DELETE only through/);
    // The lock of ANOTHER tenant: refused.
    await db.query('BEGIN');
    try {
      await db.query(LEGACY_RENDER_ERASURE_LOCK_SQL, [OTHER]);
      await expect(db.query(`DELETE FROM "sign"."LegacyRenderRecord" WHERE tenant_id = $1 AND envelope_document_id IS NULL`, [PERSONAL])).rejects.toThrow(/DELETE only through/);
    } finally {
      await db.query('ROLLBACK');
    }
    // The lock taken in an EARLIER transaction (released at its end): refused.
    await db.query('BEGIN');
    await db.query(LEGACY_RENDER_ERASURE_LOCK_SQL, [PERSONAL]);
    await db.query('COMMIT');
    await expect(db.query(`DELETE FROM "sign"."LegacyRenderRecord" WHERE tenant_id = $1 AND envelope_document_id IS NULL`, [PERSONAL])).rejects.toThrow(/DELETE only through/);
    // The lock admits never-sent rows only: an envelope-linked row is refused even under it.
    await db.query('BEGIN');
    try {
      await db.query(LEGACY_RENDER_ERASURE_LOCK_SQL, [PERSONAL]);
      await expect(db.query(`DELETE FROM "sign"."LegacyRenderRecord" WHERE id = $1`, [linked])).rejects.toThrow(/DELETE only through/);
    } finally {
      await db.query('ROLLBACK');
    }
    expect(await archive.unenvelopedObjectKeys(PERSONAL)).toEqual([`tenants/${PERSONAL}/legacy-renders/${doc}/${artifact}`]);
    expect(await archive.countForSubject({ tenant_id: PERSONAL, user_id: AUTHOR })).toBeGreaterThan(0);

    const before = await count(PERSONAL);
    const deleted = await archive.eraseUnenveloped(admit(PERSONAL));
    expect(deleted).toBe(before - 1);
    const left = await db.query(`SELECT id FROM "sign"."LegacyRenderRecord" WHERE tenant_id = $1`, [PERSONAL]);
    expect(left.rows.map((r) => r.id)).toEqual([linked]);
    expect(await count(OTHER)).toBe(1);
    expect(await count(BUSINESS)).toBe(1);
    expect(await archive.eraseUnenveloped(admit(PERSONAL))).toBe(0); // idempotent

    // A BUSINESS tenant never gets an admission (Sign's rule), so it never reaches the locked DELETE.
    expect(() => admit(BUSINESS, 'BUSINESS')).toThrow(/tenant_not_personal/);
    expect(await count(BUSINESS)).toBe(1);
  });

  it('the guard function reads nothing outside the sign schema', async () => {
    const src = (await db.query(`SELECT prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'sign' AND p.proname = 'legacy_render_record_guard'`)).rows[0].prosrc as string;
    expect(src).not.toMatch(/identity/i);
    expect(src).toContain(`hashtextextended('sign.legacy-render-erasure:' || OLD.tenant_id::text, 0)`);
  });

  it('talent erasure: the archived replay caches / outbox events naming the record go, counted in the existing counters', async () => {
    const tenant = randomUUID();
    const record = randomUUID();
    const key = await put({ tenant, table: 'IdempotencyKey', doc: null, extra: { key: 'sign-template-render:x', response_body: { talent: record } } });
    await put({ tenant, table: 'OutboxEvent', doc: null, extra: { event_payload: { record_id: record }, published_at: null } });
    const unrelated = await put({ tenant, table: 'IdempotencyKey', doc: null, extra: { key: 'sign-template-render:y', response_body: { talent: randomUUID() } } });
    const doc = await put({ tenant, table: 'Document', extra: { title: record } });

    // Outside the contract (no tenant erasure lock): refused.
    await expect(db.query(`DELETE FROM "sign"."LegacyRenderRecord" WHERE id = $1`, [key])).rejects.toThrow(/DELETE only through/);

    const scope = { tenant_id: tenant, record_ids: [record], document_refs: [], envelope_refs: [] };
    expect((await erasure.preflight(scope)).erasable).toEqual({ idempotency_keys: 1, api_idempotency_keys: 0, outbox_events: 1 });
    expect(await erasure.erase(scope)).toEqual({ status: 'erased', counts: { idempotency_keys: 1, api_idempotency_keys: 0, outbox_events: 1 } });
    const left = (await db.query(`SELECT id FROM "sign"."LegacyRenderRecord" WHERE tenant_id = $1 ORDER BY id`, [tenant])).rows.map((r) => r.id);
    expect(left).toEqual([unrelated, doc].sort());
    expect(await erasure.erase(scope)).toEqual({ status: 'erased', counts: { idempotency_keys: 0, api_idempotency_keys: 0, outbox_events: 0 } });
  });
});
