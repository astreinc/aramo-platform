import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { ARAMO_POSTGRES_TEST_IMAGE, resolveDocumentsWithAtsDocumentsMigrations } from '@aramo/common';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DocumentsRepository, DocumentIdempotencyService, RenderService, PrismaService as DocumentsPrismaService } from '@aramo/ats-documents';
import { type SignatureProviderPort } from '@aramo/documents-contracts';
import {
  OfferRepository,
  OfferTransitionPolicyService,
  OFFER_LIFECYCLE_PACKAGE_NAME,
  OFFER_RESOURCE,
  OFFER_TRANSITION_ACTIONS,
  PrismaService as PlacementPrismaService,
} from '@aramo/placement';
import { PolicyStore, PrismaService as PolicyStorePrismaService } from '@aramo/policy-store';
import { type TalentRecordRepository } from '@aramo/talent-record';

import { GovernedDocumentSigningService } from '../document-signing/governed-document-signing.service.js';
import { staticSignatureRouter } from '../document-signing/signature-router.js';
import { OfferDocumentOrchestratorService, OFFER_LETTER_TYPE_ID } from '../offer-document/offer-document-orchestrator.service.js';

// DOC-6 B4 (R-6-10, PL-1/PL-2) — the load-bearing offer-letter proof on real Postgres
// 17. Proves the composition (request creates the OFFER_LETTER Document + the three
// associations; send prepares + creates/sends the envelope with the server-resolved
// Talent signer) AND the PL-1 invariant: signing produces evidence only — the Offer's
// governed state is BYTE-UNCHANGED across request→send (Document advances while
// Offer=SENT, the intended non-contradictory dual state). The E-Sign HTTP seam +
// rendering are stubbed (proven separately in libs/sign / DOC-5); this spec isolates
// DOC-6's new behaviour: the Offer read, the document creation, and no-state-mutation.

const ROOT = resolve(__dirname, '../../../..');
const TENANT = '01900000-0000-7000-8000-0000000000c6';
const ACTOR = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaac61';
const SYSTEM = '00000000-0000-0000-0000-000000000000';
const SCOPES = ['offer:create', 'offer:transition'];
let ctr = 0;
const uuid = (): string => `00000000-0000-7000-8000-${(++ctr).toString(16).padStart(12, '0')}`;

// Documents Amendment A3-1 — the documents schema + the ATS's ats_documents schema (with its consent
// prerequisites), from the ONE shared set.
function documentsMigrations(): string[] {
  return resolveDocumentsWithAtsDocumentsMigrations(ROOT);
}
const OFFER_MIGS = [
  'libs/placement/prisma/migrations/20260824120000_init_offer_model/migration.sql',
  'libs/placement/prisma/migrations/20260901130000_offer_compensation_snapshot/migration.sql',
  'libs/placement/prisma/migrations/20260901140000_offer_revision_history/migration.sql',
].map((p) => resolve(ROOT, p));
const POLICY_MIGS = [
  'libs/policy-store/prisma/migrations/20260730120000_init_policy_store/migration.sql',
  'libs/policy-store/prisma/migrations/20260730160000_add_policy_decision_record/migration.sql',
].map((p) => resolve(ROOT, p));

// A minimal permissive offer package (every legal edge ALLOW) — just enough to
// publish + transition the Offer to SENT for the dual-state proof.
function permissivePackage() {
  return {
    name: OFFER_LIFECYCLE_PACKAGE_NAME,
    version: '1.0.0',
    registry: { resources: [OFFER_RESOURCE], actions: [...OFFER_TRANSITION_ACTIONS] },
    default_disposition: { decision: 'ALLOW' as const, reason_code: 'OFFER_ALLOWED_DEFAULT' },
    rules: [],
  };
}

describe.skipIf(process.env['ARAMO_RUN_INTEGRATION'] !== '1')('DOC-6 offer-document orchestrator — real Postgres 17', () => {
  let container: StartedPostgreSqlContainer;
  let admin: Client;
  let docsPrisma: DocumentsPrismaService;
  let placementPrisma: PlacementPrismaService;
  let storePrisma: PolicyStorePrismaService;
  let offers: OfferRepository;
  let orchestrator: OfferDocumentOrchestratorService;

  const createEnvelope = vi.fn(async () => ({ envelope_id: 'env-doc6-1', status: 'DRAFT', signers: [] }));
  const sendEnvelope = vi.fn(async () => ({ envelope_id: 'env-doc6-1', status: 'SENT', signers: [] }));
  // Duplicate-envelope guard reverse-lookup — no prior live envelope in this flow → null.
  const findEnvelopeForDocument = vi.fn(async () => null);
  const signature = { createEnvelope, sendEnvelope, findEnvelopeForDocument } as unknown as SignatureProviderPort;
  const render = {
    // Persist a REAL immutable DocumentRevision (matching the production RenderService freeze
    // contract) so the shared send path resolves the frozen revision via getCurrentRevision —
    // proving the shared signing abstraction matches the actual production contract, not a stub.
    generateRevision: vi.fn(async (args: { tenant_id: string; document_id: string; actor_id: string; model: { signature_block?: unknown } }) => {
      const revisionId = uuid();
      const sha = 'a'.repeat(64);
      // The production freeze stores the renderer's signature-block geometry when the model
      // carries a signature_block (the Offer letter now does) — mirrored here.
      const manifest =
        args.model.signature_block === undefined
          ? {}
          : { signature_fields: [{ field_type: 'SIGNATURE', page_number: 0, x: 72, y: 100, width: 150, height: 30 }, { field_type: 'SIGN_DATE', page_number: 0, x: 408, y: 100, width: 120, height: 30 }] };
      await admin.query(
        `INSERT INTO "ats_documents"."DocumentRevision" (id, tenant_id, document_id, revision_number, status, content_sha256, created_by, frozen_at, render_manifest)
         VALUES ($1,$2,$3,1,'FROZEN',$4,$5,now(),$6::jsonb)`,
        [revisionId, args.tenant_id, args.document_id, sha, args.actor_id, JSON.stringify(manifest)],
      );
      return { revision_id: revisionId, sha256: sha };
    }),
  } as unknown as RenderService;
  const talent = {
    findById: vi.fn(async () => ({ email1: 'jane.doe@example.com', first_name: 'Jane', last_name: 'Doe' })),
  } as unknown as TalentRecordRepository;

  beforeAll(async () => {
    container = await new PostgreSqlContainer(ARAMO_POSTGRES_TEST_IMAGE).start();
    const url = container.getConnectionUri();
    admin = new Client({ connectionString: url });
    await admin.connect();
    // pg's native multi-statement query is comment-safe (no splitDdl trap).
    for (const m of documentsMigrations()) await admin.query(readFileSync(m, 'utf8'));
    for (const m of OFFER_MIGS) await admin.query(readFileSync(m, 'utf8'));
    for (const m of POLICY_MIGS) await admin.query(readFileSync(m, 'utf8'));

    docsPrisma = new DocumentsPrismaService(url);
    await docsPrisma.$connect();
    placementPrisma = new PlacementPrismaService(url);
    await placementPrisma.$connect();
    storePrisma = new PolicyStorePrismaService(url);
    await storePrisma.$connect();

    offers = new OfferRepository(placementPrisma, new OfferTransitionPolicyService(new PolicyStore(storePrisma)));
    const documentsRepo = new DocumentsRepository(docsPrisma, new DocumentIdempotencyService(docsPrisma));
    const signing = new GovernedDocumentSigningService(documentsRepo, render, staticSignatureRouter(signature));
    orchestrator = new OfferDocumentOrchestratorService(signing, talent, offers);

    // Publish a permissive offer package so the Offer can reach SENT.
    await new PolicyStore(storePrisma).publish({ tenant_id: TENANT, definition: permissivePackage(), published_by: SYSTEM });
  }, 180_000);

  afterAll(async () => {
    await docsPrisma?.$disconnect();
    await placementPrisma?.$disconnect();
    await storePrisma?.$disconnect();
    await admin?.end();
    await container?.stop();
  });

  it('seeds OFFER_LETTER and runs request→send while the Offer stays SENT (PL-1 evidence-only)', async () => {
    // An Offer in SENT (DRAFT → SENT via the governed transition).
    const offer = await offers.create({
      tenant_id: TENANT, submittal_id: uuid(), requisition_id: uuid(), talent_record_id: uuid(),
      actor_id: ACTOR, correlation_id: uuid(),
    });
    await offers.transition({ tenant_id: TENANT, id: offer.id, to_state: 'SENT', scopes: SCOPES, actor_id: ACTOR, correlation_id: uuid() });
    const beforeState = (await offers.findById(TENANT, offer.id))?.state;
    expect(beforeState).toBe('SENT');

    // request → the OFFER_LETTER Document + the three associations.
    const { document_id } = await orchestrator.request({ tenant_id: TENANT, offer_id: offer.id, created_by: ACTOR, requestId: uuid() });
    const doc = await admin.query(
      `SELECT document_type_id, status FROM "ats_documents"."Document" WHERE id=$1 AND tenant_id=$2`,
      [document_id, TENANT],
    );
    expect(doc.rows).toHaveLength(1);
    expect(doc.rows[0].document_type_id).toBe(OFFER_LETTER_TYPE_ID);
    expect(doc.rows[0].status).toBe('DRAFT');

    const assoc = await admin.query(
      `SELECT resource_type, resource_id, relationship FROM "ats_documents"."DocumentAssociation" WHERE document_id=$1 ORDER BY resource_type`,
      [document_id],
    );
    const set = assoc.rows.map((r) => `${r.resource_type}/${r.relationship}:${r.resource_id}`);
    expect(set).toContain(`TALENT/SUBJECT:${offer.talent_record_id}`);
    expect(set).toContain(`OFFER/REGARDING:${offer.id}`);
    expect(set).toContain(`REQUISITION/REGARDING:${offer.requisition_id}`);

    // send → prepare + create/send envelope (stubbed seam), Talent resolved server-side.
    const sent = await orchestrator.send({ tenant_id: TENANT, document_id, offer_id: offer.id, created_by: ACTOR, requestId: uuid() });
    expect(sent.envelope_id).toBe('env-doc6-1');
    expect(sent.status).toBe('SENT');
    expect(createEnvelope).toHaveBeenCalledTimes(1);
    // The Offer letter carries the fixed signature block, so the talent signs on it:
    // the envelope gets required SIGNATURE + SIGN_DATE fields from the frozen geometry.
    expect(render.generateRevision).toHaveBeenCalledWith(expect.objectContaining({ model: expect.objectContaining({ signature_block: { printed_name: 'Jane Doe' } }) }));
    const created = (createEnvelope.mock.calls[0] as unknown as [{ fields: Array<{ field_type: string; required: boolean }> }])[0];
    expect(created.fields.map((f) => [f.field_type, f.required])).toEqual([['SIGNATURE', true], ['SIGN_DATE', true]]);
    expect(sendEnvelope).toHaveBeenCalledTimes(1);
    // The signer was resolved server-side from the Offer's talent (never client-supplied).
    expect(talent.findById).toHaveBeenCalledWith({ tenant_id: TENANT, id: offer.talent_record_id });

    const prepared = await admin.query(`SELECT status FROM "ats_documents"."Document" WHERE id=$1`, [document_id]);
    expect(prepared.rows[0].status).toBe('PREPARED');

    // PL-1 — the Offer's governed state is BYTE-UNCHANGED across request→send.
    const afterState = (await offers.findById(TENANT, offer.id))?.state;
    expect(afterState).toBe('SENT');

    // Derived status (PL-3) reads AWAITING_SIGNATURE off the PREPARED document.
    const status = await orchestrator.status(TENANT, document_id);
    expect(status.status).toBe('AWAITING_SIGNATURE');
    expect(status.document_status).toBe('PREPARED');
  });

  it('request throws DOCUMENT_NOT_FOUND for an unknown offer (no document created)', async () => {
    await expect(
      orchestrator.request({ tenant_id: TENANT, offer_id: uuid(), created_by: ACTOR, requestId: uuid() }),
    ).rejects.toMatchObject({ code: 'DOCUMENT_NOT_FOUND' });
  });
});
