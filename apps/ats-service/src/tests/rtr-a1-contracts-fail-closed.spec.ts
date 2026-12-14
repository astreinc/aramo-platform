import { randomUUID } from 'node:crypto';

import { AramoError } from '@aramo/common';
import {
  DOCUMENTS_APPROVED_TEMPLATE_PATH,
  DOCUMENTS_S2S_SIGNATURE_HEADER,
  DOCUMENTS_S2S_TIMESTAMP_HEADER,
  DOCUMENTS_TEMPLATE_VERSIONS_PATH,
  documentsS2sBodyDigest,
  verifyDocumentsServiceRequest,
} from '@aramo/documents-contracts';
import { OrgBrandingHttpClient, type ResolvedRtrTemplate } from '@aramo/documents-runtime';
import { RTR_GENERATED_SCHEMA_V1, RTR_HTML_SCHEMA_V1 } from '@aramo/template-html';
import { type RequisitionRepository } from '@aramo/requisition';
import { type TalentRecordRepository } from '@aramo/talent-record';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DocumentsTemplateHttpClient, type DocumentsFetch } from '../rtr/documents-template.client.js';
import { RIGHT_TO_REPRESENT_TYPE_ID } from '../rtr/rtr-constants.js';
import { RtrOrchestratorService } from '../rtr/rtr-orchestrator.service.js';
import { RtrTemplateBindingService } from '../rtr/rtr-template-binding.service.js';

import { episodeReaderAt } from './helpers/rtr-stage-fixture.js';
import { brandingReader, fixedTemplateSource } from './helpers/template-contract-fakes.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-7 (4) — fail closed.
// documents-service down, or org-service down, means NOTHING IS SENT AND NOTHING IS STORED: the RTR
// request refuses with 503 (DOCUMENTS_SERVICE_UNAVAILABLE / ORG_SERVICE_UNAVAILABLE) before the
// governed signing capability prepares a Document / revision, before the requisition requirement is
// declared, and before any envelope. Also pins the ATS client of the approved-template contract:
// signed aramo-documents-s2s-v1 for the ATS product, typed template refusals passed through
// unchanged, a 404 provenance read as "no provenance", and every other failure closed.

const SECRET = 'documents-s2s-ats-test-secret';
const ORG_SECRET = 'org-s2s-ats-test-secret';
const TENANT = randomUUID();
const TALENT = randomUUID();
const REQ = randomUUID();
const COMPANY = randomUUID();

const RESOLVED: ResolvedRtrTemplate = {
  template_id: 'tpl',
  template_version_id: randomUUID(),
  template_name: 'Exclusive RTR',
  version_number: 3,
  render_schema_version: RTR_GENERATED_SCHEMA_V1,
  content: { render_schema_version: RTR_GENERATED_SCHEMA_V1, title: 'RTR', blocks: [{ type: 'TEXT', text: '{{talent.full_name}} with {{organization.name}}' }] },
  owner_scope: 'TENANT',
  source: 'TENANT_SELECTION',
};

const ANSWER = {
  template_id: RESOLVED.template_id,
  template_version_id: RESOLVED.template_version_id,
  template_name: RESOLVED.template_name,
  version_number: RESOLVED.version_number,
  render_schema_version: RESOLVED.render_schema_version,
  content: RESOLVED.content,
  owner_scope: RESOLVED.owner_scope,
  source: RESOLVED.source,
  letterhead: null,
};

type Answer = { ok: boolean; status: number; json(): Promise<unknown> };
const reply = (status: number, body: unknown): (() => Promise<Answer>) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function client(answer: () => Promise<Answer>, env: Record<string, string> = { DOCUMENTS_S2S_SIGNING_SECRET: SECRET }) {
  const fetchFn = vi.fn<DocumentsFetch>(async () => answer());
  return { c: new DocumentsTemplateHttpClient(fetchFn, env as NodeJS.ProcessEnv), fetchFn };
}

const ASK = { tenant_id: TENANT, client_id: COMPANY, letterhead: true, actor_id: 'user-1', requestId: 'rq' };

describe('DocumentsTemplateHttpClient — the ATS side of the approved-template contract', () => {
  it('POSTs the ATS RTR request (product ats, RTR type) at DOCUMENTS_SERVICE_URL, signed aramo-documents-s2s-v1, body bound', async () => {
    const { c, fetchFn } = client(reply(200, ANSWER));
    const out = await c.approvedRtr(ASK);
    expect(out.template).toEqual(RESOLVED);
    expect(out.letterhead).toBeUndefined();
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    const u = new URL(String(url));
    expect(`${u.origin}${u.pathname}`).toBe(`http://documents-service:3006${DOCUMENTS_APPROVED_TEMPLATE_PATH}`);
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({ tenant_id: TENANT, document_type_id: RIGHT_TO_REPRESENT_TYPE_ID, product: 'ats', client_id: COMPANY, letterhead: true, actor_id: 'user-1' });
    expect(u.searchParams.get('body_sha256')).toBe(documentsS2sBodyDigest(body));
    expect(
      verifyDocumentsServiceRequest({
        method: 'POST',
        path: u.pathname,
        rawQuery: u.search,
        timestampHeader: init?.headers[DOCUMENTS_S2S_TIMESTAMP_HEADER],
        signatureHeader: init?.headers[DOCUMENTS_S2S_SIGNATURE_HEADER],
        secret: SECRET,
        nowSec: Math.floor(Date.now() / 1000),
      }),
    ).toEqual({ ok: true });
  });

  it('typed template refusals pass through unchanged (code, status, message, details) with the local request id', async () => {
    const refusal = { error: { code: 'RTR_TEMPLATE_NOT_CONFIGURED', message: 'No active Right to Represent template is configured for this tenant', request_id: 'remote', details: { tenant_id: TENANT, document_type_id: RIGHT_TO_REPRESENT_TYPE_ID } } };
    const e = await client(reply(409, refusal)).c.approvedRtr(ASK).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AramoError);
    expect(e).toMatchObject({ code: 'RTR_TEMPLATE_NOT_CONFIGURED', statusCode: 409, message: refusal.error.message, context: { requestId: 'rq', details: refusal.error.details } });
    for (const [code, status] of [['TEMPLATE_SELECTION_REQUIRED', 409], ['RTR_TEMPLATE_CONFIGURATION_INVALID', 422], ['ORG_SERVICE_UNAVAILABLE', 503]] as const) {
      await expect(client(reply(status, { error: { code, message: 'm', details: {} } })).c.approvedRtr(ASK)).rejects.toMatchObject({ code, statusCode: status });
    }
  });

  it('fails closed (503 DOCUMENTS_SERVICE_UNAVAILABLE): unconfigured (no request), unreachable, refused, malformed, tampered', async () => {
    const none = client(reply(200, ANSWER), {});
    await expect(none.c.approvedRtr(ASK)).rejects.toMatchObject({ code: 'DOCUMENTS_SERVICE_UNAVAILABLE', statusCode: 503, context: { details: { reason: 'not_configured' } } });
    expect(none.fetchFn).not.toHaveBeenCalled();
    await expect(client(() => Promise.reject(new Error('ECONNREFUSED'))).c.approvedRtr(ASK)).rejects.toMatchObject({ context: { details: { reason: 'documents_unreachable' } } });
    for (const status of [500, 502, 503, 401, 400]) {
      await expect(client(reply(status, { error: { code: 'INTERNAL_ERROR', message: 'x' } })).c.approvedRtr(ASK)).rejects.toMatchObject({ code: 'DOCUMENTS_SERVICE_UNAVAILABLE', context: { details: { reason: 'documents_unreachable' } } });
    }
    await expect(client(reply(200, { ...ANSWER, owner_scope: 'NOBODY' })).c.approvedRtr(ASK)).rejects.toMatchObject({ context: { details: { reason: 'documents_malformed' } } });
    await expect(client(reply(200, { ...ANSWER, content: { title: 'no version' } })).c.approvedRtr(ASK)).rejects.toMatchObject({ context: { details: { reason: 'documents_malformed' } } });
    const tampered = { ...ANSWER, letterhead: { image_base64: Buffer.from('png').toString('base64'), image_format: 'PNG', image_sha256: 'a'.repeat(64) } };
    await expect(client(reply(200, tampered)).c.approvedRtr(ASK)).rejects.toMatchObject({ context: { details: { reason: 'documents_malformed' } } });
  });

  it('provenance: GETs the pinned version; 404 ⇒ null; failure ⇒ 503', async () => {
    const v = RESOLVED.template_version_id;
    const ok = client(reply(200, { template_id: 'tpl', template_name: 'Exclusive RTR', version_number: 3 }));
    expect(await ok.c.versionProvenance({ tenant_id: TENANT, template_version_id: v, requestId: 'rq' })).toEqual({ name: 'Exclusive RTR', version_number: 3 });
    expect(String(ok.fetchFn.mock.calls[0]?.[0])).toBe(`http://documents-service:3006${DOCUMENTS_TEMPLATE_VERSIONS_PATH}/${v}?tenant_id=${TENANT}`);
    expect(await client(reply(404, { error: { code: 'TEMPLATE_NOT_FOUND', message: 'x' } })).c.versionProvenance({ tenant_id: TENANT, template_version_id: v, requestId: 'rq' })).toBeNull();
    await expect(client(reply(503, {})).c.versionProvenance({ tenant_id: TENANT, template_version_id: v, requestId: 'rq' })).rejects.toMatchObject({ code: 'DOCUMENTS_SERVICE_UNAVAILABLE' });
  });
});

describe('A1-7 (4) — a service down means nothing is sent and nothing is stored', () => {
  let signing: { prepare: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; remind: ReturnType<typeof vi.fn> };
  let documents: { ensureRequirement: ReturnType<typeof vi.fn>; getDocument: ReturnType<typeof vi.fn> };
  const requisitions = {
    findCompanyId: async () => COMPANY,
    findStatusById: async () => 'open',
    findByIdAdmin: async () => ({ title: 'BA', requisition_number: 7, description: null }),
  } as unknown as RequisitionRepository;
  const talent = { findById: async () => ({ first_name: 'Ravi', last_name: 'Shankar', email1: 'r@x.test' }) } as unknown as TalentRecordRepository;
  const base = { tenant_id: TENANT, talent_id: TALENT, requisition_id: REQ, created_by: 'user-1', requestId: 'rq' };

  beforeEach(() => {
    signing = { prepare: vi.fn(async () => ({ document_id: 'd', revision_id: 'r' })), send: vi.fn(), remind: vi.fn() };
    documents = { ensureRequirement: vi.fn(async () => undefined), getDocument: vi.fn() };
  });

  function orchestrator(templates: ConstructorParameters<typeof RtrOrchestratorService>[3], branding = brandingReader({ name: 'acme', display_name: 'Acme' })): RtrOrchestratorService {
    const binding = new RtrTemplateBindingService(talent, requisitions, { findNamesByIds: async () => new Map() } as never, branding, { findUserById: async () => null } as never);
    return new RtrOrchestratorService(documents as never, signing as never, talent, templates, binding, {} as never, requisitions, episodeReaderAt());
  }

  function assertNothingSentOrStored(): void {
    expect(signing.prepare).not.toHaveBeenCalled();
    expect(signing.send).not.toHaveBeenCalled();
    expect(documents.ensureRequirement).not.toHaveBeenCalled();
  }

  it('control: both services up ⇒ the RTR is prepared with the org-filled content', async () => {
    await orchestrator(fixedTemplateSource(RESOLVED)).request(base);
    expect(signing.prepare).toHaveBeenCalledTimes(1);
    expect(signing.prepare.mock.calls[0]?.[0].render.blocks[0].text).toBe('Ravi Shankar with Acme');
  });

  it('documents-service down (unreachable / 5xx / unconfigured) ⇒ 503 DOCUMENTS_SERVICE_UNAVAILABLE; request and compose write nothing', async () => {
    for (const http of [
      new DocumentsTemplateHttpClient(async () => Promise.reject(new Error('ECONNREFUSED')), { DOCUMENTS_S2S_SIGNING_SECRET: SECRET } as NodeJS.ProcessEnv),
      new DocumentsTemplateHttpClient(async () => ({ ok: false, status: 503, json: async () => ({}) }), { DOCUMENTS_S2S_SIGNING_SECRET: SECRET } as NodeJS.ProcessEnv),
      new DocumentsTemplateHttpClient(async () => ({ ok: true, status: 200, json: async () => ANSWER }), {} as NodeJS.ProcessEnv),
    ]) {
      const orch = orchestrator(http);
      await expect(orch.request(base)).rejects.toMatchObject({ code: 'DOCUMENTS_SERVICE_UNAVAILABLE', statusCode: 503 });
      await expect(orch.composeForPair({ tenant_id: TENANT, talent_id: TALENT, requisition_id: REQ, actor_id: 'user-1', requestId: 'rq' })).rejects.toMatchObject({ code: 'DOCUMENTS_SERVICE_UNAVAILABLE' });
    }
    assertNothingSentOrStored();
  });

  it('org-service down (unreachable / unconfigured) ⇒ 503 ORG_SERVICE_UNAVAILABLE; nothing written', async () => {
    for (const org of [
      new OrgBrandingHttpClient(async () => Promise.reject(new Error('ECONNREFUSED')), { ORG_S2S_SIGNING_SECRET: ORG_SECRET } as NodeJS.ProcessEnv),
      new OrgBrandingHttpClient(async () => ({ ok: false, status: 502, json: async () => ({}) }), { ORG_S2S_SIGNING_SECRET: ORG_SECRET } as NodeJS.ProcessEnv),
      new OrgBrandingHttpClient(async () => ({ ok: true, status: 200, json: async () => ({}) }), {} as NodeJS.ProcessEnv),
    ]) {
      await expect(orchestrator(fixedTemplateSource(RESOLVED), org).request(base)).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE', statusCode: 503 });
    }
    assertNothingSentOrStored();
  });

  it('org-service down while documents-service captures the tenant logo ⇒ the 503 is relayed; nothing written', async () => {
    const relayed = new DocumentsTemplateHttpClient(
      async () => ({ ok: false, status: 503, json: async () => ({ error: { code: 'ORG_SERVICE_UNAVAILABLE', message: 'The organization details could not be read. Try again in a moment.', details: { reason: 'org_unreachable' } } }) }),
      { DOCUMENTS_S2S_SIGNING_SECRET: SECRET } as NodeJS.ProcessEnv,
    );
    await expect(orchestrator(relayed).request(base)).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE', statusCode: 503, context: { details: { reason: 'org_unreachable' } } });
    assertNothingSentOrStored();
  });

  it('a letterhead with org-service down ⇒ ORG_SERVICE_UNAVAILABLE even when no organization value is used', async () => {
    const plain: ResolvedRtrTemplate = { ...RESOLVED, render_schema_version: RTR_HTML_SCHEMA_V1, content: { render_schema_version: RTR_HTML_SCHEMA_V1, title: 'RTR', html: '<p>Hi <span data-field="talent.full_name"></span></p>', logo: null } };
    const letterhead = { image_bytes: new Uint8Array([1]), image_format: 'PNG' as const, image_sha256: 'a'.repeat(64), name: null };
    const down = new OrgBrandingHttpClient(async () => Promise.reject(new Error('down')), { ORG_S2S_SIGNING_SECRET: ORG_SECRET } as NodeJS.ProcessEnv);
    await expect(orchestrator(fixedTemplateSource(plain, letterhead), down).request(base)).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE' });
    assertNothingSentOrStored();
  });
});
