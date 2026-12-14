import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  DOCUMENTS_APPROVED_TEMPLATE_PATH,
  DOCUMENTS_S2S_BODY_DIGEST_PARAM,
  DOCUMENTS_S2S_SIGNATURE_HEADER,
  DOCUMENTS_S2S_TIMESTAMP_HEADER,
  DOCUMENTS_TEMPLATE_VERSIONS_PATH,
  buildApprovedTemplateRequest,
  buildTemplateVersionRequest,
  buildDocumentTypeRequest,
  DOCUMENTS_DOCUMENT_TYPES_PATH,
  isDocumentTypeRefV1,
  documentsS2sBodyDigest,
  isApprovedTemplateResponseV1,
  isTemplateVersionProvenanceV1,
  type ApprovedTemplateRequestV1,
} from '@aramo/documents-contracts';

const { regex, like } = MatchersV3;

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — Pact
// `ats-documents-template`.
//
// Consumer:  ats-service              (apps/ats-service DocumentsTemplateHttpClient → the ONE approved-
//                                      template contract: POST /internal/documents/templates/approved
//                                      and GET /internal/documents/templates/versions/{id}; it reads the
//                                      resolved version, content, source and letterhead, passes the
//                                      typed template refusals through and FAILS CLOSED otherwise).
// Provider:  aramo-documents-service  (apps/documents-service ApprovedTemplateController behind
//                                      TemplateContractGuard; verified by pact/provider/src/verify-documents.ts).
//
// The requests are the exact ones the client issues (buildApprovedTemplateRequest /
// buildTemplateVersionRequest — the builders DocumentsTemplateHttpClient uses): signed
// aramo-documents-s2s-v1, the POST body bound by the signed body_sha256 (deterministic for the fixed
// ids). The signature is dynamic, so the contract pins the header FORMAT; the provider re-signs the
// replayed request with its test secret against the STRICT production guard. This consumer imports
// only the pure @aramo/documents-contracts (the pact:consumer job runs no prisma generate).

const SECRET = 'pact-test-documents-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';

// The provider states' fixed rows (pact/provider/src/support/sign-template-states.ts + verify-documents.ts).
const TENANT_WITH_DEFAULT = '11111111-1111-7111-8111-111111111111';
const TENANT_WITHOUT_CHOICE = '11111111-1111-7111-8111-1111111111a7';
const RTR_TYPE = 'd0c50005-0000-7000-8000-000000000001';
const PLATFORM_TEMPLATE = 'd0c4c000-0000-7000-8000-0000000000d1';
const PLATFORM_VERSION = 'd0c4c000-0000-7000-8000-0000000000d2';
const RECRUITER = '00000000-0000-7000-8000-0000000000bb';

const provider = new PactV4({
  consumer: 'ats-service',
  provider: 'aramo-documents-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

const nowSec = (): number => Math.floor(Date.now() / 1000);

function body(tenantId: string): ApprovedTemplateRequestV1 {
  return { tenant_id: tenantId, document_type_id: RTR_TYPE, product: 'ats', client_id: null, letterhead: true, actor_id: RECRUITER };
}

function headerMatchers(signed: Record<string, string>, withBody: boolean) {
  return {
    [DOCUMENTS_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, signed[DOCUMENTS_S2S_TIMESTAMP_HEADER] ?? ''),
    [DOCUMENTS_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, signed[DOCUMENTS_S2S_SIGNATURE_HEADER] ?? ''),
    ...(withBody ? { 'content-type': 'application/json' } : {}),
    accept: 'application/json',
  };
}

async function askApproved(mockUrl: string, tenantId: string): Promise<{ status: number; body: unknown }> {
  const req = buildApprovedTemplateRequest({ baseUrl: mockUrl, body: body(tenantId), secret: SECRET, nowSec: nowSec() });
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
  return { status: res.status, body: await res.json() };
}

describe('ats-service → the approved-template contract (documents-service)', () => {
  it('a tenant on the Aramo RTR default gets the resolved version, its content and the letterhead model', async () => {
    const signed = buildApprovedTemplateRequest({ baseUrl: 'http://documents-service:3006', body: body(TENANT_WITH_DEFAULT), secret: SECRET, nowSec: nowSec() });
    await provider
      .addInteraction()
      .given('an Aramo default template is resolvable for the tenant')
      .uponReceiving('an approved RTR template request from ats-service (Aramo default, no profile logo)')
      .withRequest('POST', DOCUMENTS_APPROVED_TEMPLATE_PATH, (b) => {
        b.query({ [DOCUMENTS_S2S_BODY_DIGEST_PARAM]: documentsS2sBodyDigest(body(TENANT_WITH_DEFAULT)) })
          .headers(headerMatchers(signed.headers, true))
          .jsonBody(body(TENANT_WITH_DEFAULT));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          template_id: PLATFORM_TEMPLATE,
          template_version_id: PLATFORM_VERSION,
          template_name: like('Standard Right to Represent'),
          version_number: like(1),
          render_schema_version: 'rtr-generated-v1',
          content: {
            render_schema_version: 'rtr-generated-v1',
            title: like('Right to Represent'),
            blocks: [
              { type: 'HEADING', text: like('Right to Represent') },
              { type: 'TEXT', text: like('This authorizes representation of {{talent.full_name}} to the associated client for the associated requisition.') },
            ],
          },
          owner_scope: 'PLATFORM',
          source: 'TENANT_SELECTION',
          letterhead: null,
        });
      })
      .executeTest(async (mock) => {
        const { status, body: answer } = await askApproved(mock.url, TENANT_WITH_DEFAULT);
        expect(status).toBe(200);
        expect(isApprovedTemplateResponseV1(answer)).toBe(true);
      });
  });

  it('a tenant that has not chosen a template → 409 TEMPLATE_SELECTION_REQUIRED (passed through by the ATS)', async () => {
    const signed = buildApprovedTemplateRequest({ baseUrl: 'http://documents-service:3006', body: body(TENANT_WITHOUT_CHOICE), secret: SECRET, nowSec: nowSec() });
    await provider
      .addInteraction()
      .given('an Aramo default exists and the tenant has not chosen a template')
      .uponReceiving('an approved RTR template request from ats-service (no template chosen)')
      .withRequest('POST', DOCUMENTS_APPROVED_TEMPLATE_PATH, (b) => {
        b.query({ [DOCUMENTS_S2S_BODY_DIGEST_PARAM]: documentsS2sBodyDigest(body(TENANT_WITHOUT_CHOICE)) })
          .headers(headerMatchers(signed.headers, true))
          .jsonBody(body(TENANT_WITHOUT_CHOICE));
      })
      .willRespondWith(409, (b) => {
        b.jsonBody({
          error: {
            code: 'TEMPLATE_SELECTION_REQUIRED',
            message: like('This organization has no approved Right to Represent template; adopt or create one and approve it'),
            request_id: like('req-1'),
            details: { document_type_id: RTR_TYPE, withdrawn_template_ids: [] },
          },
        });
      })
      .executeTest(async (mock) => {
        const { status, body: answer } = await askApproved(mock.url, TENANT_WITHOUT_CHOICE);
        expect(status).toBe(409);
        expect((answer as { error: { code: string } }).error.code).toBe('TEMPLATE_SELECTION_REQUIRED');
      });
  });

  it('the provenance of a pinned version: its template name and version number', async () => {
    const signed = buildTemplateVersionRequest({ baseUrl: 'http://documents-service:3006', tenant_id: TENANT_WITH_DEFAULT, template_version_id: PLATFORM_VERSION, secret: SECRET, nowSec: nowSec() });
    await provider
      .addInteraction()
      .given('an Aramo default template is resolvable for the tenant')
      .uponReceiving('a pinned template version provenance read from ats-service')
      .withRequest('GET', `${DOCUMENTS_TEMPLATE_VERSIONS_PATH}/${PLATFORM_VERSION}`, (b) => {
        b.query({ tenant_id: TENANT_WITH_DEFAULT }).headers(headerMatchers(signed.headers, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ template_id: PLATFORM_TEMPLATE, template_name: like('Standard Right to Represent'), version_number: like(1) });
      })
      .executeTest(async (mock) => {
        const req = buildTemplateVersionRequest({ baseUrl: mock.url, tenant_id: TENANT_WITH_DEFAULT, template_version_id: PLATFORM_VERSION, secret: SECRET, nowSec: nowSec() });
        const res = await fetch(req.url, { method: req.method, headers: req.headers });
        expect(res.status).toBe(200);
        expect(isTemplateVersionProvenanceV1(await res.json())).toBe(true);
      });
  });

  // Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the document-type read
  // (id → key / name) the ATS uses for a write that carries only a document_type_id (ats-documents
  // DocumentTypeRefHttpClient, same builder). The RTR type is seeded by the documents migrations.
  it('the key and name of a document type, by id', async () => {
    const signed = buildDocumentTypeRequest({ baseUrl: 'http://documents-service:3006', document_type_id: RTR_TYPE, secret: SECRET, nowSec: nowSec() });
    await provider
      .addInteraction()
      .given('an Aramo default template is resolvable for the tenant')
      .uponReceiving('a document-type read from ats-service')
      .withRequest('GET', `${DOCUMENTS_DOCUMENT_TYPES_PATH}/${RTR_TYPE}`, (b) => {
        b.headers(headerMatchers(signed.headers, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ id: RTR_TYPE, key: 'RIGHT_TO_REPRESENT', name: like('Right to Represent') });
      })
      .executeTest(async (mock) => {
        const req = buildDocumentTypeRequest({ baseUrl: mock.url, document_type_id: RTR_TYPE, secret: SECRET, nowSec: nowSec() });
        const res = await fetch(req.url, { method: req.method, headers: req.headers });
        expect(res.status).toBe(200);
        expect(isDocumentTypeRefV1(await res.json())).toBe(true);
      });
  });
});
