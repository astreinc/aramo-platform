import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';

import express from 'express';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, resolveAtsDocumentsMigrations } from '@aramo/common';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DocumentsRepository,
  DocumentIdempotencyService,
  DocumentExecutedWriteBackService,
  PrismaService as DocumentsPrismaService,
  RIGHT_TO_REPRESENT_DOCUMENT_TYPE,
  type DocumentStoragePort,
} from '@aramo/ats-documents';
import { SignatureRoutingRepository } from '@aramo/signature-routing';

import { SignPublicWebhookController } from '../integrations/sign/sign-public-webhook.controller.js';
import { EsignWriteBackOrchestrator, EsignExecutedArtifactsClient } from '../documents/esign-writeback.js';
import { EsignPurgeRecorder } from '../documents/esign-purge.js';
import { EsignSigningEndedRecorder } from '../documents/esign-signing-ended.js';

import { makeDocumentReadinessGate, rtrPolicyStub } from './helpers/rtr-readiness-harness.js';

// OC-6 — the RTR readiness END-TO-END proof through the REAL signed-webhook path.
//
// Envelope COMPLETED (public-v1 event) → HMAC+timestamp-signed webhook → the REAL
// SignPublicWebhookController receiver (POST /v1/integrations/sign/webhooks, HMAC verified
// with the ATS subscription secret and the STRICT production window; Documents Amendment
// A3-4 — the tenant and document come from the ATS routing record) →
// EsignWriteBackOrchestrator (in-process) →
// DocumentExecutedWriteBackService.storeExecuted (real SHA-256 validation + the real
// documents schema) → canonical Document = EXECUTED → the REAL DocumentReadinessGate
// becomes satisfied. The test NEVER calls writeBackEnvelope directly — it POSTs the
// signed webhook, exactly as the E-Sign delivery worker would.
//
// Only the ALREADY-CONTRACT-COVERED boundaries are stubbed: the executed-artifact
// PULL (ats-sign-public-api Pact), the routing lookup and the object-storage port. SHA-256 values are kept
// internally consistent so storeExecuted exercises its real hash-integrity path.
// The webhook event is the documented public payload — no RTR/Offer semantics in it.

const ROOT = resolve(__dirname, '../../../..');
const mig = (p: string): string => resolve(ROOT, p);
const MIGRATIONS = [
  'libs/documents/prisma/migrations/20260921180000_init_documents_model/migration.sql',
  'libs/documents/prisma/migrations/20260922130000_doc2_templates_rendering_requirements/migration.sql',
  'libs/documents/prisma/migrations/20260923170000_doc5_seed_rtr_document_type/migration.sql',
]
  .map(mig)
  // Documents Amendment A3-1 — the ATS's own document tables (ats_documents) + their consent
  // prerequisites, from the ONE shared set.
  .concat(resolveAtsDocumentsMigrations(ROOT));

// The DOC-5-seeded RIGHT_TO_REPRESENT SYSTEM DocumentType (fixed id + key).
const RTR_TYPE_ID = 'd0c50005-0000-7000-8000-000000000001';
const WEBHOOK_SECRET = 'oc6-e2e-esign-webhook-secret';
const TS_HEADER = 'x-aramo-sign-timestamp';
const SIG_HEADER = 'x-aramo-sign-signature';

const sha256Hex = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')(
  'OC-6 RTR readiness E2E — real signed webhook → write-back → EXECUTED → readiness (Postgres 17)',
  () => {
    let container: StartedPostgreSqlContainer;
    let sql: Client;
    let docsPrisma: DocumentsPrismaService;
    let app: INestApplication;
    const signingEnded = { record: vi.fn() };
    let baseUrl: string;
    let readiness: ReturnType<typeof makeDocumentReadinessGate>;

    const TENANT = randomUUID();
    const ACTOR = randomUUID();
    const TALENT = randomUUID();
    const REQUISITION = randomUUID();
    const WRONG_REQUISITION = randomUUID();
    const DOC_ID = randomUUID();
    const REV_ID = randomUUID();
    const ENVELOPE_ID = randomUUID();
    const ENVELOPE_DOC_ID = randomUUID();

    // The executed artifacts the (stubbed, contract-covered) esign pull returns.
    const executedBytes = Buffer.from('%PDF-1.4 executed-rtr-document');
    const certBytes = Buffer.from('%PDF-1.4 rtr-execution-certificate');
    const executedSha = sha256Hex(executedBytes);
    const certSha = sha256Hex(certBytes);

    const savedSecret = process.env['SIGN_EVENTS_SUBSCRIPTION_SECRET'];

    beforeAll(async () => {
      container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
      const url = container.getConnectionUri();
      sql = new Client({ connectionString: url });
      await sql.connect();
      for (const p of MIGRATIONS) await sql.query(readFileSync(p, 'utf8'));

      docsPrisma = new DocumentsPrismaService(url);
      await docsPrisma.$connect();

      // Seed the RTR canonical Document (PREPARED) + a FROZEN revision + the joint
      // associations. RTR is made required for BOTH requisitions via the effective
      // client-submittal-policy (the gate's rtrPolicyStub below), NOT a DocumentRequirement
      // row; the executed doc is associated to REQUISITION only.
      await sql.query(
        `INSERT INTO ats_documents."Document" (id, tenant_id, document_type_id, document_type_key, document_type_name, title, status, execution_mode, source_kind, created_by, prepared_at)
         VALUES ($1,$2,$3,$5,$6,'Right to Represent','PREPARED','SINGLE_SIGNATURE','TEMPLATE_GENERATED',$4, now())`,
        [DOC_ID, TENANT, RTR_TYPE_ID, ACTOR, RIGHT_TO_REPRESENT_DOCUMENT_TYPE.key, RIGHT_TO_REPRESENT_DOCUMENT_TYPE.name],
      );
      await sql.query(
        `INSERT INTO ats_documents."DocumentRevision" (id, tenant_id, document_id, revision_number, mime_type, byte_size, status, created_by, frozen_at)
         VALUES ($1,$2,$3,1,'application/pdf',100,'FROZEN',$4, now())`,
        [REV_ID, TENANT, DOC_ID, ACTOR],
      );
      await sql.query(
        `INSERT INTO ats_documents."DocumentAssociation" (id, tenant_id, document_id, resource_type, resource_id, relationship, created_by)
         VALUES ($1,$2,$3,'TALENT',$4,'SUBJECT',$5), ($6,$2,$3,'REQUISITION',$7,'REGARDING',$5)`,
        [randomUUID(), TENANT, DOC_ID, TALENT, ACTOR, randomUUID(), REQUISITION],
      );
      // Stub ONLY the contract-covered executed-artifact pull + the storage port.
      const stubClient = {
        fetchExecuted: async () => ({
          envelope_id: ENVELOPE_ID,
          documents: [
            {
              envelope_document_id: ENVELOPE_DOC_ID,
              executed_sha256: executedSha,
              byte_size: executedBytes.byteLength,
              executed_base64: executedBytes.toString('base64'),
            },
          ],
          certificate: {
            certificate_sha256: certSha,
            byte_size: certBytes.byteLength,
            certificate_base64: certBytes.toString('base64'),
          },
        }),
      } as unknown as EsignExecutedArtifactsClient;

      const storageStub = {
        putArtifact: async () => ({ storage_key: 'stub', sha256: 'stub', byte_size: 0 }),
        getArtifact: async () => Buffer.alloc(0),
        createReadAccess: async () => ({ url: 'stub', expires_at: new Date().toISOString() }),
        createWriteAccess: async () => ({ url: 'stub', expires_at: new Date().toISOString() }),
        headArtifact: async () => ({ exists: true, byte_size: 0, sha256: 'stub' }),
        verifyArtifact: async () => true,
        applyRetention: async () => undefined,
        applyLegalHold: async () => undefined,
      } as unknown as DocumentStoragePort;

      signingEnded.record.mockResolvedValue('recorded');
      const writeBack = new DocumentExecutedWriteBackService(
        docsPrisma,
        storageStub,
        new DocumentIdempotencyService(docsPrisma),
      );

      const moduleRef = await Test.createTestingModule({
        controllers: [SignPublicWebhookController],
        providers: [
          EsignWriteBackOrchestrator,
          { provide: EsignExecutedArtifactsClient, useValue: stubClient },
          { provide: DocumentExecutedWriteBackService, useValue: writeBack },
          // Pipeline & RTR Recon Remediation Directive v1.0 R2 (DEF-12) — declined / expired / voided.
          { provide: EsignSigningEndedRecorder, useValue: signingEnded },
          // Retention and Purge directive (ebd41d99) W11 — purge facts (not exercised here).
          { provide: EsignPurgeRecorder, useValue: { record: async () => 'unrouted' } },
          // A3-4 — the ATS's own routing record for the envelope (the RTR send recorded it).
          {
            provide: SignatureRoutingRepository,
            useValue: {
              findRouteByEnvelope: async (_p: string, envelope_id: string) =>
                envelope_id === ENVELOPE_ID ? { tenant_id: TENANT, document_id: DOC_ID, document_revision_id: REV_ID } : null,
            },
          },
        ],
      }).compile();

      app = moduleRef.createNestApplication();
      // Mirror apps/ats-service/src/main.ts: the receiver reads the RAW signed bytes, so a
      // route-scoped raw parser is mounted BEFORE Nest's json parser.
      app.use('/v1/integrations/sign/webhooks', express.raw({ type: () => true }));
      await app.init();
      const server = await app.listen(0);
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;

      process.env['SIGN_EVENTS_SUBSCRIPTION_SECRET'] = WEBHOOK_SECRET;

      // RTR required for both requisitions via the effective policy (stub); satisfaction
      // is still the REAL same-document executed-RTR predicate over the documents schema.
      readiness = makeDocumentReadinessGate({
        documents: new DocumentsRepository(docsPrisma, new DocumentIdempotencyService(docsPrisma)),
        policy: rtrPolicyStub(new Set([REQUISITION, WRONG_REQUISITION])),
      });
    }, 180_000);

    afterAll(async () => {
      if (savedSecret === undefined) delete process.env['SIGN_EVENTS_SUBSCRIPTION_SECRET'];
      else process.env['SIGN_EVENTS_SUBSCRIPTION_SECRET'] = savedSecret;
      await app?.close();
      await docsPrisma?.$disconnect();
      await sql?.end();
      await container?.stop();
    });

    it('closes the RTR loop: not-executed → real webhook → EXECUTED + readiness satisfied; wrong requisition stays unsatisfied', async () => {
      // (1) BEFORE — the RTR requirement exists but no executed document → denied.
      const before = await readiness.assess({ tenant_id: TENANT, talent_id: TALENT, requisition_id: REQUISITION });
      expect(before.satisfied).toBe(false);
      expect(before.deny).toBe('SUBMITTAL_RTR_NOT_EXECUTED');

      // (2) The GENERIC signed webhook (no RTR semantics), delivered to the REAL
      // receiver with the strict production HMAC+timestamp window.
      const event = {
        id: randomUUID(),
        type: 'sign.envelope.executed.v1',
        occurred_at: new Date().toISOString(),
        data: { envelope_id: ENVELOPE_ID, executed_document_ids: [ENVELOPE_DOC_ID], has_certificate: true },
      };
      const rawBody = JSON.stringify(event);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('base64');

      const res = await fetch(`${baseUrl}/v1/integrations/sign/webhooks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [TS_HEADER]: ts, [SIG_HEADER]: sig },
        body: rawBody,
      });
      expect(res.status).toBe(200);

      // (3) AFTER — the canonical Document is EXECUTED (via the real write-back) …
      const doc = await docsPrisma.document.findUniqueOrThrow({ where: { id: DOC_ID } });
      expect(doc.status).toBe('EXECUTED');
      // … the EXECUTED + EXECUTION_CERTIFICATE artifacts were stored (real SHA path) …
      const roles = (
        await docsPrisma.documentArtifact.findMany({ where: { document_id: DOC_ID }, select: { artifact_role: true } })
      ).map((a) => a.artifact_role);
      expect(roles).toEqual(expect.arrayContaining(['EXECUTED', 'EXECUTION_CERTIFICATE']));
      // … and RTR readiness is now satisfied for the EXACT (talent, requisition).
      const after = await readiness.assess({ tenant_id: TENANT, talent_id: TALENT, requisition_id: REQUISITION });
      expect(after.satisfied).toBe(true);
      expect(after.deny).toBeNull();

      // (4) The same Talent on the WRONG requisition is still NOT satisfied — the
      // readiness predicate is requisition-exact (same-document, joint associations).
      const wrong = await readiness.assess({ tenant_id: TENANT, talent_id: TALENT, requisition_id: WRONG_REQUISITION });
      expect(wrong.satisfied).toBe(false);
      expect(wrong.deny).toBe('SUBMITTAL_RTR_NOT_EXECUTED');
    });

    // Remediation Directive v1.0 R2 (DEF-12) — a signed DECLINED event reaches the ended-signing
    // recorder (not the executed write-back) and is acknowledged.
    it('routes a signed sign.envelope.declined.v1 event to the ended-signing recorder', async () => {
      const event = {
        id: randomUUID(),
        type: 'sign.envelope.declined.v1',
        occurred_at: new Date().toISOString(),
        data: { envelope_id: ENVELOPE_ID },
      };
      const rawBody = JSON.stringify(event);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('base64');
      const res = await fetch(`${baseUrl}/v1/integrations/sign/webhooks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [TS_HEADER]: ts, [SIG_HEADER]: sig },
        body: rawBody,
      });
      expect(res.status).toBe(200);
      expect(signingEnded.record).toHaveBeenCalledWith(
        expect.objectContaining({ tenant_id: TENANT, envelope_id: ENVELOPE_ID, status: 'DECLINED' }),
      );
    });

    it('rejects an unsigned webhook (auth is enforced, not bypassed by the E2E)', async () => {
      const rawBody = JSON.stringify({ id: randomUUID(), type: 'sign.envelope.executed.v1', data: { envelope_id: ENVELOPE_ID } });
      const res = await fetch(`${baseUrl}/v1/integrations/sign/webhooks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: rawBody,
      });
      expect(res.status).toBe(401);
    });
  },
);
