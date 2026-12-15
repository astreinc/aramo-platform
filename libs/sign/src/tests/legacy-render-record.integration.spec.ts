import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE } from '@aramo/common';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PrismaService } from '../index.js';
import { SignLegacyRenderArchiveRepository } from '../lib/privacy/sign-legacy-render-archive.repository.js';
import { SignTalentErasureRepository } from '../lib/privacy/sign-talent-erasure.repository.js';

import { SignOrgFactsFake } from './support/org-contract-fake.js';

// Aramo-Documents-Service-Amendment-A4-Sign-Render-History-Moves-Into-Sign-v1_0-LOCKED A4-1 / A4-5 —
// sign."LegacyRenderRecord" on real Postgres 17 with the full sign migration chain:
//   - the guard rejects every UPDATE and TRUNCATE, and every DELETE outside Sign's erasure paths;
//   - the row integrity checks (row_md5 = md5(row text), row id / tenant = the columns, the D-2 key);
//   - account deletion (path 2): while a PERSONAL tenant's Sign DELETION request is EXECUTING,
//     eraseUnenveloped removes that tenant's never-sent rows only (an envelope-linked row and
//     another tenant's rows stay; a BUSINESS tenant is refused);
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
  // D-7(b) R-6 / R-8 (S7) — the talent-erasure legal-hold read is org-service's (the shared contract fake).
  const facts = new SignOrgFactsFake();

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    db = new Client({ connectionString: url });
    await db.connect();
    // Minimal stand-ins for the two identity tables the shipped sign."LegacyRenderRecord" guard function still
    // reads (A4 migration 20261214190000: the account-deletion branch joins the privacy request and the
    // tenant kind). They exist only because that sign migration reads them (S7 typed divergence: the guard's
    // identity read is a production coupling outside the spec migration's scope); no repository reads them.
    await db.query(
      `CREATE SCHEMA identity;
       CREATE TABLE identity."Tenant" (id uuid PRIMARY KEY, kind text NOT NULL, legal_hold boolean NOT NULL DEFAULT false);
       CREATE TABLE identity."PrivacyRequest" (id uuid PRIMARY KEY, product text NOT NULL, request_type text NOT NULL, status text NOT NULL, subject_tenant_id uuid)`,
    );
    for (const [id, kind] of [[PERSONAL, 'PERSONAL'], [BUSINESS, 'BUSINESS'], [OTHER, 'PERSONAL']] as const) {
      await db.query(`INSERT INTO identity."Tenant" (id, kind) VALUES ($1, $2)`, [id, kind]);
    }
    for (const m of migrations()) await db.query(readFileSync(m, 'utf8'));
    prisma = new PrismaService(url);
    await prisma.$connect();
    archive = new SignLegacyRenderArchiveRepository(prisma);
    erasure = new SignTalentErasureRepository(prisma, facts);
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

  it('account deletion: a PERSONAL tenant with an EXECUTING Sign DELETION request loses its never-sent rows only', async () => {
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

    // No request yet: refused.
    await expect(archive.eraseUnenveloped(PERSONAL)).rejects.toThrow(/DELETE only through/);
    expect(await archive.unenvelopedObjectKeys(PERSONAL)).toEqual([`tenants/${PERSONAL}/legacy-renders/${doc}/${artifact}`]);
    expect(await archive.countForSubject({ tenant_id: PERSONAL, user_id: AUTHOR })).toBeGreaterThan(0);

    await db.query(`INSERT INTO identity."PrivacyRequest" (id, product, request_type, status, subject_tenant_id) VALUES ($1, 'SIGN', 'DELETION', 'EXECUTING', $2)`, [randomUUID(), PERSONAL]);
    const before = await count(PERSONAL);
    const deleted = await archive.eraseUnenveloped(PERSONAL);
    expect(deleted).toBe(before - 1);
    const left = await db.query(`SELECT id FROM "sign"."LegacyRenderRecord" WHERE tenant_id = $1`, [PERSONAL]);
    expect(left.rows.map((r) => r.id)).toEqual([linked]);
    expect(await count(OTHER)).toBe(1);
    expect(await archive.eraseUnenveloped(PERSONAL)).toBe(0); // idempotent

    // A BUSINESS tenant's rows are never admitted by this path, even with an EXECUTING request.
    await db.query(`INSERT INTO identity."PrivacyRequest" (id, product, request_type, status, subject_tenant_id) VALUES ($1, 'SIGN', 'DELETION', 'EXECUTING', $2)`, [randomUUID(), BUSINESS]);
    await expect(archive.eraseUnenveloped(BUSINESS)).rejects.toThrow(/DELETE only through/);
    expect(await count(BUSINESS)).toBe(1);
  });

  it('talent erasure: the archived replay caches / outbox events naming the record go, counted in the existing counters', async () => {
    const tenant = randomUUID();
    facts.org.seedTenant({ tenant_id: tenant, kind: 'BUSINESS' });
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
