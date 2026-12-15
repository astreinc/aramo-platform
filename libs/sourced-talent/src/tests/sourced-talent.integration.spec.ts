import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
// SRC-1 PR-1 (R8) — normalize via @aramo/common (NOT the @aramo/identity twin at
// libs/identity-contracts/src/lib/util/email-domain.ts). Exercising R8's disambiguation in
// code, not just prose: fixtures pre-normalize with these exact imports.
import {
  ARAMO_POSTGRES_TEST_IMAGE, normalizeEmail, normalizePhone } from '@aramo/common';

import { PrismaService } from '../lib/prisma/prisma.service.js';
import { SourcedTalentRepository } from '../lib/sourced-talent.repository.js';

// Fix-Slice-1 integration test — brings up Postgres 17, applies the init
// migration, and proves the L1 arrival substrate against real SQL: idempotent
// record (the dedup memory, §4), distinct arrivals, and the raw-immutability
// trigger (a sourced arrival is immutable — Spec §2).

// Ordered curated migration list (standing curated-list rule) — every
// sourced_talent migration, applied in filename order, so the integration boot
// provisions the schema at HEAD. TR-2b B1 (DDR R3) appended the
// normalized-contact columns migration.
const MIGRATION_PATHS = [
  '20260704000000_init_sourced_talent',
  '20260713160000_add_sourced_talent_normalized_contact',
].map((name) =>
  resolve(__dirname, `../../prisma/migrations/${name}/migration.sql`),
);

// A fixed tenant UUID (L1 is tenant-scoped). Date.now()/Math.random() are not
// used — fixed literals keep the run deterministic.
const TENANT = '00000000-0000-4000-8000-000000000001';
const ARRIVED_AT = new Date('2026-07-04T00:00:00.000Z');

// $$-aware DDL splitter (mirrors the libs/talent-trust / libs/identity-index
// harness) — the immutability trigger body is delimited by $$.
function splitDdl(sql: string): string[] {
  const out: string[] = [];
  let current = '';
  let inDollar = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (sql.startsWith('$$', i)) {
      inDollar = !inDollar;
      current += '$$';
      i += 1;
      continue;
    }
    if (ch === ';' && !inDollar) {
      out.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) out.push(current);
  return out;
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'SourcedTalentRepository — L1 staging substrate integration (real Postgres 17)',
  () => {
    let container: StartedPostgreSqlContainer;
    let prisma: PrismaService;
    let repo: SourcedTalentRepository;

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      const setupClient = new PrismaService(url);
      await setupClient.$connect();
      for (const migrationPath of MIGRATION_PATHS) {
        const migrationSql = readFileSync(migrationPath, 'utf8');
        for (const stmt of splitDdl(migrationSql)) {
          const trimmed = stmt.trim();
          if (trimmed.length === 0) continue;
          await setupClient.$executeRawUnsafe(trimmed);
        }
      }
      await setupClient.$disconnect();

      prisma = new PrismaService(url);
      await prisma.$connect();
      repo = new SourcedTalentRepository(prisma);
    }, 120_000);

    afterAll(async () => {
      await prisma?.$disconnect();
      await container?.stop();
    });

    it('records a raw arrival and resolves it by dedup key and by id', async () => {
      const arrival = await repo.recordArrival({
        tenant_id: TENANT,
        source_channel: 'INDEED',
        external_source_id: 'indeed-abc-001',
        provenance: { pull_query: 'react senior', actor: 'sourcing-svc' },
        legal_basis: { basis: 'LEGITIMATE_INTEREST', source: 'INDEED', provenance: 'ToS-2026' },
        arrived_at: ARRIVED_AT,
      });
      expect(arrival.id).toMatch(/^[0-9a-f-]{36}$/);

      const byKey = await repo.findArrival(TENANT, 'INDEED', 'indeed-abc-001');
      expect(byKey?.id).toBe(arrival.id);

      const byId = await repo.findById(arrival.id);
      expect(byId?.external_source_id).toBe('indeed-abc-001');
      expect(byId?.tenant_id).toBe(TENANT);
    });

    it('is idempotent on the dedup key — a re-pull returns the SAME arrival (§4)', async () => {
      const first = await repo.recordArrival({
        tenant_id: TENANT,
        source_channel: 'INDEED',
        external_source_id: 'indeed-dup-777',
        provenance: { attempt: 1 },
        legal_basis: { basis: 'CONSENT' },
        arrived_at: ARRIVED_AT,
      });
      const second = await repo.recordArrival({
        tenant_id: TENANT,
        source_channel: 'INDEED',
        external_source_id: 'indeed-dup-777',
        provenance: { attempt: 2 },
        legal_basis: { basis: 'CONSENT' },
        arrived_at: ARRIVED_AT,
      });
      expect(second.id).toBe(first.id);
    });

    it('maps distinct (channel, external id) arrivals to distinct rows', async () => {
      const a = await repo.recordArrival({
        tenant_id: TENANT,
        source_channel: 'GITHUB',
        external_source_id: 'gh-1',
        provenance: {},
        legal_basis: { basis: 'LEGITIMATE_INTEREST' },
        arrived_at: ARRIVED_AT,
      });
      const b = await repo.recordArrival({
        tenant_id: TENANT,
        source_channel: 'GITHUB',
        external_source_id: 'gh-2',
        provenance: {},
        legal_basis: { basis: 'LEGITIMATE_INTEREST' },
        arrived_at: ARRIVED_AT,
      });
      expect(a.id).not.toBe(b.id);
    });

    it('persists normalized_email / normalized_phone when supplied and reads them back (R8)', async () => {
      const email = normalizeEmail('  Ada.Lovelace@Example.COM ');
      const phone = normalizePhone('+1 (415) 555-0100');
      const arrival = await repo.recordArrival({
        tenant_id: TENANT,
        source_channel: 'INDEED',
        external_source_id: 'indeed-norm-001',
        provenance: { pull_query: 'analytical engines' },
        legal_basis: { basis: 'LEGITIMATE_INTEREST' },
        arrived_at: ARRIVED_AT,
        normalized_email: email,
        normalized_phone: phone,
      });
      expect(arrival.normalized_email).toBe(email);
      expect(arrival.normalized_phone).toBe(phone);

      const byId = await repo.findById(arrival.id);
      expect(byId?.normalized_email).toBe(email);
      expect(byId?.normalized_phone).toBe(phone);
    });

    it('leaves normalized_email / normalized_phone NULL when the caller omits them', async () => {
      const arrival = await repo.recordArrival({
        tenant_id: TENANT,
        source_channel: 'INDEED',
        external_source_id: 'indeed-nonorm-002',
        provenance: {},
        legal_basis: { basis: 'LEGITIMATE_INTEREST' },
        arrived_at: ARRIVED_AT,
      });
      expect(arrival.normalized_email).toBeNull();
      expect(arrival.normalized_phone).toBeNull();

      const byId = await repo.findById(arrival.id);
      expect(byId?.normalized_email).toBeNull();
      expect(byId?.normalized_phone).toBeNull();
    });

    it('idempotent re-record with DIFFERENT normalized values returns the ORIGINAL row (immutable — no silent update)', async () => {
      const originalEmail = normalizeEmail('grace.hopper@navy.mil');
      const originalPhone = normalizePhone('202-555-0143');
      const first = await repo.recordArrival({
        tenant_id: TENANT,
        source_channel: 'INDEED',
        external_source_id: 'indeed-immut-norm-003',
        provenance: { attempt: 1 },
        legal_basis: { basis: 'CONSENT' },
        arrived_at: ARRIVED_AT,
        normalized_email: originalEmail,
        normalized_phone: originalPhone,
      });

      const second = await repo.recordArrival({
        tenant_id: TENANT,
        source_channel: 'INDEED',
        external_source_id: 'indeed-immut-norm-003',
        provenance: { attempt: 2 },
        legal_basis: { basis: 'CONSENT' },
        arrived_at: ARRIVED_AT,
        normalized_email: normalizeEmail('mutated@example.com'),
        normalized_phone: normalizePhone('999-999-9999'),
      });

      // Same row, ORIGINAL normalized values — the re-record never updates.
      expect(second.id).toBe(first.id);
      expect(second.normalized_email).toBe(originalEmail);
      expect(second.normalized_phone).toBe(originalPhone);

      const byId = await repo.findById(first.id);
      expect(byId?.normalized_email).toBe(originalEmail);
      expect(byId?.normalized_phone).toBe(originalPhone);
    });

    it('rejects any UPDATE — a sourced arrival is immutable (Spec §2 / the trigger)', async () => {
      const arrival = await repo.recordArrival({
        tenant_id: TENANT,
        source_channel: 'DICE',
        external_source_id: 'dice-immutable-1',
        provenance: { v: 1 },
        legal_basis: { basis: 'LEGITIMATE_INTEREST' },
        arrived_at: ARRIVED_AT,
      });
      await expect(
        prisma.$executeRawUnsafe(
          `UPDATE "sourced_talent"."SourcedTalent" SET "source_channel" = 'MUTATED' WHERE "id" = '${arrival.id}'`,
        ),
      ).rejects.toThrow();
    });

    // ---- ATI-SEP-1 T10 WP2 — the ATS-local sourcing reads ----------------------

    it('findByIngestionPayloadId resolves the arrival a channel writer recorded for a payload (tenant-scoped)', async () => {
      const payloadId = '0190aaaa-0000-7000-8000-00000000c001';
      const arrival = await repo.recordArrival({
        tenant_id: TENANT,
        source_channel: 'INDEED',
        external_source_id: 'wp2-payload-link',
        provenance: { ingestion_payload_id: payloadId },
        legal_basis: {},
        arrived_at: ARRIVED_AT,
      });
      expect((await repo.findByIngestionPayloadId(TENANT, payloadId))?.id).toBe(arrival.id);
      expect(await repo.findByIngestionPayloadId('00000000-0000-4000-8000-0000000000ff', payloadId)).toBeNull();
    });

    it('listByTenantKeyset pages oldest-first after the cursor; findByIds is tenant-walled', async () => {
      const tenant = '00000000-0000-4000-8000-0000000000a7';
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const r = await repo.recordArrival({
          tenant_id: tenant,
          source_channel: 'GITHUB',
          external_source_id: `wp2-keyset-${i}`,
          provenance: {},
          legal_basis: {},
          arrived_at: ARRIVED_AT,
        });
        ids.push(r.id);
      }
      const first = await repo.listByTenantKeyset({ tenant_id: tenant, limit: 2, cursor: null });
      expect(first.map((r) => r.id)).toEqual(ids.slice(0, 2));
      const last = first[first.length - 1]!;
      const second = await repo.listByTenantKeyset({
        tenant_id: tenant,
        limit: 2,
        cursor: { created_at: last.created_at, id: last.id },
      });
      expect(second.map((r) => r.id)).toEqual([ids[2]]);
      expect((await repo.findByIds(tenant, ids)).length).toBe(3);
      expect(await repo.findByIds(TENANT, ids)).toEqual([]);
    });

    it('findByNormalizedContact matches on email OR any phone form, tenant-scoped', async () => {
      const tenant = '00000000-0000-4000-8000-0000000000a8';
      const byEmail = await repo.recordArrival({
        tenant_id: tenant,
        source_channel: 'INDEED',
        external_source_id: 'wp2-contact-email',
        normalized_email: 'contact@x.com',
        provenance: {},
        legal_basis: {},
        arrived_at: ARRIVED_AT,
      });
      const byPhone = await repo.recordArrival({
        tenant_id: tenant,
        source_channel: 'INDEED',
        external_source_id: 'wp2-contact-phone',
        normalized_phone: '4155550100',
        provenance: {},
        legal_basis: {},
        arrived_at: ARRIVED_AT,
      });
      const hits = await repo.findByNormalizedContact({
        tenant_id: tenant,
        email: 'contact@x.com',
        phones: ['14155550100', '4155550100'],
      });
      expect(hits.map((h) => h.id).sort()).toEqual([byEmail.id, byPhone.id].sort());
      expect(await repo.findByNormalizedContact({ tenant_id: TENANT, email: 'contact@x.com' })).toEqual([]);
      expect(await repo.findByNormalizedContact({ tenant_id: tenant })).toEqual([]);
    });
  },
);
