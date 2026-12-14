import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, resolveDocumentsWithAtsDocumentsMigrations } from '@aramo/common';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  PrismaService,
  RequirementsRepository,
  DocumentPacketsRepository,
  DocumentRequirementAlreadySatisfiedError,
} from '../index.js';

// DOC-2 boundary 4 — repository/service logic on real Postgres 17: the requirement
// bridge (satisfaction INDEPENDENT of any business transition), waiver, and packet
// grouping. Documents Amendment A3-1 — split from libs/documents
// doc2-templates-requirements-repo.integration.spec.ts with the ATS's document tables
// (ats_documents); the packet methods moved off TemplatesRepository onto
// DocumentPacketsRepository.

const ROOT = resolve(__dirname, '../../../..');

// The documents schema (DocumentType rows) + the ATS's ats_documents schema (with its consent
// prerequisites), from the ONE shared set.
function documentsMigrations(): string[] {
  return resolveDocumentsWithAtsDocumentsMigrations(ROOT);
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'DOC-2 requirements/packets repository — real Postgres 17',
  () => {
    let container: StartedPostgreSqlContainer;
    let db: Client;
    let prisma: PrismaService;
    let requirements: RequirementsRepository;
    let packets: DocumentPacketsRepository;

    const TENANT = randomUUID();
    const OTHER_TENANT = randomUUID();
    const ACTOR = randomUUID();

    // A seeded documents.DocumentType row and the key + name the ATS stores with its rows.
    async function newDocumentType(): Promise<{ id: string; key: string; name: string }> {
      const id = randomUUID();
      const key = `RIGHT_TO_REPRESENT_${id.slice(0, 8)}`;
      await db.query(
        `INSERT INTO "documents"."DocumentType" (id, tenant_id, key, name, scope, execution_mode_default, retention_class)
         VALUES ($1, NULL, $2, 'RTR', 'SYSTEM', 'SINGLE_SIGNATURE', 'CONTRACT_RECORD')`,
        [id, key],
      );
      return { id, key, name: 'RTR' };
    }

    async function newDocument(type: { id: string; key: string; name: string }): Promise<string> {
      const id = randomUUID();
      await db.query(
        `INSERT INTO "ats_documents"."Document" (id, tenant_id, document_type_id, document_type_key, document_type_name, title, status, execution_mode, source_kind, created_by)
         VALUES ($1,$2,$3,$5,$6,'doc','DRAFT','NO_SIGNATURE','UPLOADED',$4)`,
        [id, TENANT, type.id, ACTOR, type.key, type.name],
      );
      return id;
    }

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      db = new Client({ connectionString: url });
      await db.connect();
      for (const p of documentsMigrations()) await db.query(readFileSync(p, 'utf8'));
      prisma = new PrismaService(url);
      await prisma.$connect();
      requirements = new RequirementsRepository(prisma);
      packets = new DocumentPacketsRepository(prisma);
    }, 120_000);

    afterAll(async () => {
      await prisma?.$disconnect();
      await db?.end();
      await container?.stop();
    });

    it('requirement satisfaction flips UNSATISFIED->SATISFIED when a document is linked, independent of any business transition', async () => {
      const type = await newDocumentType();
      const req = await requirements.createRequirement({
        tenant_id: TENANT,
        document_type_id: type.id,
        document_type_key: type.key,
        resource_type: 'TALENT',
        resource_id: randomUUID(),
        created_by: ACTOR,
      });
      // Before value existed: verdict is unsatisfied, no linked document.
      const before = await requirements.checkRequirement(TENANT, req.id);
      expect(before).toMatchObject({ satisfied: false, status: 'UNSATISFIED', satisfied_by_document_id: null });
      // Link a Document (Documents-owned action — no submittal/offer transition involved).
      const docId = await newDocument(type);
      await requirements.satisfyRequirement({ tenant_id: TENANT, id: req.id, document_id: docId, actor_id: ACTOR });
      const after = await requirements.checkRequirement(TENANT, req.id);
      expect(after).toMatchObject({ satisfied: true, status: 'SATISFIED', satisfied_by_document_id: docId });
    });

    it('rejects satisfying an already-resolved requirement, and supports waiver (document_requirement:manage)', async () => {
      const type = await newDocumentType();
      const req = await requirements.createRequirement({ tenant_id: TENANT, document_type_id: type.id, document_type_key: type.key, resource_type: 'TALENT', resource_id: randomUUID(), created_by: ACTOR });
      await requirements.waiveRequirement({ tenant_id: TENANT, id: req.id, reason: 'client provided offline', actor_id: ACTOR });
      const v = await requirements.checkRequirement(TENANT, req.id);
      expect(v).toMatchObject({ satisfied: true, status: 'WAIVED' });
      // A waived requirement cannot then be satisfied.
      const docId = await newDocument(type);
      await expect(
        requirements.satisfyRequirement({ tenant_id: TENANT, id: req.id, document_id: docId, actor_id: ACTOR }),
      ).rejects.toBeInstanceOf(DocumentRequirementAlreadySatisfiedError);
    });

    it('groups Documents in a packet and reads them back in sequence; cross-tenant is NOT FOUND', async () => {
      const type = await newDocumentType();
      const packet = await packets.createPacket({ tenant_id: TENANT, packet_type: 'OFFER_PACKAGE', title: 'Offer Package', created_by: ACTOR });
      const d1 = await newDocument(type);
      const d2 = await newDocument(type);
      await packets.addPacketItem({ tenant_id: TENANT, packet_id: packet.id, document_id: d2, sequence: 2 });
      await packets.addPacketItem({ tenant_id: TENANT, packet_id: packet.id, document_id: d1, sequence: 1 });
      const loaded = await packets.getPacket(TENANT, packet.id);
      expect(loaded.items.map((i) => i.document_id)).toEqual([d1, d2]); // ordered by sequence
      // Cross-tenant read is NOT FOUND (tenant isolation).
      await expect(packets.getPacket(OTHER_TENANT, packet.id)).rejects.toThrow(/not found/i);
    });
  },
);
