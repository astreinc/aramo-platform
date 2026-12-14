import { createHash } from 'node:crypto';

import type { ExecutionContext } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  DOCUMENTS_APPROVED_TEMPLATE_PATH,
  buildApprovedTemplateRequest,
  buildTemplateVersionRequest,
  documentsS2sBodyDigest,
  isApprovedTemplateResponseV1,
  signEsignServiceRequest,
  type ApprovedTemplateRequestV1,
} from '@aramo/documents-contracts';
import { ApprovedTemplateService, approvedTemplateFromResponse, type ResolvedRtrTemplate } from '@aramo/documents-runtime';
import { RTR_HTML_SCHEMA_V1, parseHtmlContent, type RtrTemplateContentHtmlV1 } from '@aramo/template-html';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApprovedTemplateController, parseApprovedTemplateBody } from '../app/approved-template/approved-template.controller.js';
import { TEMPLATE_CONTRACT_CALLER, TemplateContractGuard } from '../app/approved-template/template-contract.guard.js';

// Documents-Service Amendment A1 (LOCKED) A1-2 — the ONE approved-template contract, documents-service
// side: who may call it (aramo-documents-s2s-v1 ⇒ ats, aramo-sign-s2s-v1 ⇒ sign, a product reads only
// its own templates), the signed body, and what it answers — the resolved version, its content and the
// letterhead (PLATFORM default ⇒ current profile logo; TENANT ⇒ frozen logo; none otherwise). The
// decode a product applies returns the SAME template + letterhead the in-process path produced (A1-7
// parity).
// Amendment A2 (LOCKED) A2-1 / A2-2 — the optional chosen `template_id` (document_type_id may then be
// null) and the call is READ-ONLY: an Aramo default's profile logo is read and returned without a
// per-render asset or object (the same bytes the capture stored and read back).

const SAVED = { ...process.env };
const DOCS_SECRET = 'documents-s2s-test-secret';
const SIGN_SECRET = 'sign-s2s-test-secret';
const T = '01900000-0000-7000-8000-0000000000d1';
const TYPE = '01900000-0000-7000-8000-0000000000d2';
const ACTOR = '01900000-0000-7000-8000-0000000000d3';
const VERSION = '01900000-0000-7000-8000-0000000000d4';

beforeEach(() => {
  process.env['DOCUMENTS_S2S_SIGNING_SECRET'] = DOCS_SECRET;
  process.env['SIGN_WEBHOOK_SIGNING_SECRET'] = SIGN_SECRET;
});
afterEach(() => {
  process.env = { ...SAVED };
});

const BODY: ApprovedTemplateRequestV1 = { tenant_id: T, document_type_id: TYPE, product: 'ats', client_id: null, letterhead: true, actor_id: ACTOR };

function ctx(req: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

function asReq(r: { url: string; method: string; headers: Record<string, string> }): Record<string, unknown> {
  const u = new URL(r.url);
  return { method: r.method, originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers: r.headers, requestId: 'r' };
}

describe('TemplateContractGuard — one contract both products can use', () => {
  const guard = new TemplateContractGuard();
  const now = (): number => Math.floor(Date.now() / 1000);

  it('the ATS (aramo-documents-s2s-v1) is accepted and recorded as caller ats', () => {
    const req = asReq(buildApprovedTemplateRequest({ baseUrl: 'http://documents-service:3006', body: BODY, secret: DOCS_SECRET, nowSec: now() }));
    expect(guard.canActivate(ctx(req))).toBe(true);
    expect(req[TEMPLATE_CONTRACT_CALLER]).toBe('ats');
    const v = asReq(buildTemplateVersionRequest({ baseUrl: 'http://documents-service:3006', tenant_id: T, template_version_id: VERSION, secret: DOCS_SECRET, nowSec: now() }));
    expect(guard.canActivate(ctx(v))).toBe(true);
  });

  it('Aramo Sign (aramo-sign-s2s-v1) is accepted and recorded as caller sign', () => {
    const url = `http://documents-service:3006${DOCUMENTS_APPROVED_TEMPLATE_PATH}?body_sha256=${documentsS2sBodyDigest({ ...BODY, product: 'sign' })}`;
    const req = asReq({ url, method: 'POST', headers: signEsignServiceRequest({ method: 'POST', url, secret: SIGN_SECRET, nowSec: now() }) });
    expect(guard.canActivate(ctx(req))).toBe(true);
    expect(req[TEMPLATE_CONTRACT_CALLER]).toBe('sign');
  });

  it('unsigned, wrong key, stale, or re-targeted ⇒ 401; the documents key unset ⇒ 503 DOCUMENTS_SERVICE_UNAVAILABLE', () => {
    const unsigned = { method: 'POST', originalUrl: DOCUMENTS_APPROVED_TEMPLATE_PATH, url: DOCUMENTS_APPROVED_TEMPLATE_PATH, headers: {}, requestId: 'r' };
    expect(() => guard.canActivate(ctx(unsigned))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
    const wrongKey = asReq(buildApprovedTemplateRequest({ baseUrl: 'http://d', body: BODY, secret: 'other', nowSec: now() }));
    expect(() => guard.canActivate(ctx(wrongKey))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED' }));
    const stale = asReq(buildApprovedTemplateRequest({ baseUrl: 'http://d', body: BODY, secret: DOCS_SECRET, nowSec: now() - 301 }));
    expect(() => guard.canActivate(ctx(stale))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED' }));
    const v = asReq(buildTemplateVersionRequest({ baseUrl: 'http://d', tenant_id: T, template_version_id: VERSION, secret: DOCS_SECRET, nowSec: now() }));
    const retargeted = { ...v, originalUrl: String(v['originalUrl']).replace(T, ACTOR) };
    expect(() => guard.canActivate(ctx(retargeted))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED' }));
    delete process.env['DOCUMENTS_S2S_SIGNING_SECRET'];
    const ok = asReq(buildApprovedTemplateRequest({ baseUrl: 'http://d', body: BODY, secret: DOCS_SECRET, nowSec: now() }));
    expect(() => guard.canActivate(ctx(ok))).toThrow(expect.objectContaining({ code: 'DOCUMENTS_SERVICE_UNAVAILABLE', statusCode: 503 }));
  });
});

describe('ApprovedTemplateController — signed body, closed shape, product bound to caller', () => {
  const answer = { template_id: 'tpl' } as never;
  const service = { approved: vi.fn(async () => answer), versionProvenance: vi.fn(async (_t: string, v: string) => (v === VERSION ? { template_id: 'tpl', template_name: 'RTR', version_number: 3 } : null)) };
  const ctl = new ApprovedTemplateController(service as never);
  const req = (caller: 'ats' | 'sign') => ({ [TEMPLATE_CONTRACT_CALLER]: caller }) as never;

  it('answers for a matching digest and product; the body reaches the service unchanged', async () => {
    await expect(ctl.approved(BODY, documentsS2sBodyDigest(BODY), req('ats'), 'r')).resolves.toBe(answer);
    expect(service.approved).toHaveBeenCalledWith(BODY, 'r');
  });

  it('refuses a missing / mismatched digest, an open or wrong body, and a product that is not the caller', async () => {
    await expect(ctl.approved(BODY, undefined, req('ats'), 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    await expect(ctl.approved(BODY, documentsS2sBodyDigest({ ...BODY, client_id: T }), req('ats'), 'r')).rejects.toMatchObject({ code: 'AUTH_REQUIRED', statusCode: 401 });
    const extra = { ...BODY, talent_id: T };
    await expect(ctl.approved(extra, documentsS2sBodyDigest(extra), req('ats'), 'r')).rejects.toMatchObject({ context: { details: { reason: 'invalid_body' } } });
    const sign = { ...BODY, product: 'sign' as const };
    await expect(ctl.approved(sign, documentsS2sBodyDigest(sign), req('ats'), 'r')).rejects.toMatchObject({ context: { details: { reason: 'product_mismatch' } } });
    await expect(ctl.approved(BODY, documentsS2sBodyDigest(BODY), req('sign'), 'r')).rejects.toMatchObject({ context: { details: { reason: 'product_mismatch' } } });
    for (const bad of [{ ...BODY, tenant_id: 'x' }, { ...BODY, letterhead: 'yes' }, { ...BODY, product: 'portal' }, { ...BODY, actor_id: 'nope' }]) {
      expect(() => parseApprovedTemplateBody(bad, 'r')).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
    }
  });

  // A2-1 — the chosen template: template_id a uuid; document_type_id may be null only with it.
  it('accepts template_id (document_type_id null or a uuid) and refuses a null type without it or a bad id', () => {
    const chosen = { ...BODY, product: 'sign' as const, document_type_id: null, template_id: VERSION };
    expect(parseApprovedTemplateBody(chosen, 'r')).toEqual(chosen);
    expect(parseApprovedTemplateBody({ ...chosen, document_type_id: TYPE }, 'r')).toEqual({ ...chosen, document_type_id: TYPE });
    for (const bad of [{ ...BODY, document_type_id: null }, { ...chosen, template_id: 'x' }, { ...chosen, template_id: null }]) {
      expect(() => parseApprovedTemplateBody(bad, 'r')).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR', context: expect.objectContaining({ details: { reason: 'invalid_body' } }) }));
    }
  });

  it('version provenance: found ⇒ name and number; unknown ⇒ 404 TEMPLATE_NOT_FOUND; bad ids ⇒ 400', async () => {
    await expect(ctl.version(VERSION, T, 'r')).resolves.toEqual({ template_id: 'tpl', template_name: 'RTR', version_number: 3 });
    await expect(ctl.version(ACTOR, T, 'r')).rejects.toMatchObject({ code: 'TEMPLATE_NOT_FOUND', statusCode: 404 });
    await expect(ctl.version(VERSION, 'x', 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(ctl.version('x', T, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const PNG_SHA = createHash('sha256').update(PNG).digest('hex');

function resolved(owner_scope: 'PLATFORM' | 'TENANT', withLogo: boolean): ResolvedRtrTemplate {
  const content = parseHtmlContent({
    render_schema_version: RTR_HTML_SCHEMA_V1,
    title: 'Right to Represent',
    html: '<p>I, <span data-field="talent.full_name"></span>, authorize <span data-field="organization.name"></span>.</p>',
    ...(withLogo ? { logo: { asset_id: 'asset-1', sha256: PNG_SHA, mime: 'image/png' } } : {}),
  }) as RtrTemplateContentHtmlV1;
  return { template_id: 'tpl', template_version_id: VERSION, template_name: 'RTR', version_number: 2, render_schema_version: RTR_HTML_SCHEMA_V1, content, owner_scope, source: owner_scope === 'PLATFORM' ? 'PLATFORM_DEFAULT' : 'TENANT_SELECTION' };
}

function svcWith(r: ResolvedRtrTemplate | Error, logo: 'ok' | 'none' | 'org_down' = 'ok') {
  const templates = {
    createAsset: vi.fn(async () => ({ id: 'asset-new' })),
    findAssetById: vi.fn(async () => ({ id: 'asset-1', sha256: PNG_SHA, storage_locator: 'k' })),
  };
  const storage = { getArtifact: vi.fn(async () => PNG), putArtifact: vi.fn() };
  const tenantLogo = {
    info: vi.fn(async () => {
      if (logo === 'org_down') throw new AramoError('ORG_SERVICE_UNAVAILABLE', 'down', 503, { requestId: 'r', details: { reason: 'org_unreachable' } });
      return { available: logo === 'ok', tenant_name: 'Astre' };
    }),
    capture: vi.fn(async () => ({ sha256: PNG_SHA, mime: 'image/png' as const, storage_provider: 'aramo-s3', storage_locator: 'k', byte_size: PNG.byteLength })),
    fetchForPreview: vi.fn(async () => ({ bytes: PNG, sha256: PNG_SHA, mime: 'image/png' as const })),
    read: vi.fn(),
  };
  const svc = new ApprovedTemplateService({ templates: templates as never, storage: storage as never, tenantLogo: tenantLogo as never, logger: new Logger('spec') });
  (svc as unknown as { resolver: { resolveActive: () => Promise<ResolvedRtrTemplate> } }).resolver = {
    resolveActive: vi.fn(async () => {
      if (r instanceof Error) throw r;
      return r;
    }),
  };
  return { svc, templates, storage, tenantLogo };
}

describe('ApprovedTemplateService — the approved version and the letterhead the send path built', () => {
  // A2-2 (D-2) — was: captured into a per-render TemplateAsset + S3 object. Now read and returned
  // unstored; the bytes (and so the PDF) are the ones the capture stored and read back.
  it('PLATFORM default + letterhead ⇒ the current profile logo, read and returned WITHOUT storing it (no asset, no object)', async () => {
    const { svc, templates, storage, tenantLogo } = svcWith(resolved('PLATFORM', false));
    const out = await svc.approved(BODY, 'r');
    expect(isApprovedTemplateResponseV1(out)).toBe(true);
    expect(out.letterhead).toEqual({ image_base64: PNG.toString('base64'), image_format: 'PNG', image_sha256: PNG_SHA });
    expect(tenantLogo.fetchForPreview).toHaveBeenCalledWith({ tenant_id: T, requestId: 'r' });
    expect(tenantLogo.capture).not.toHaveBeenCalled();
    expect(templates.createAsset).not.toHaveBeenCalled();
    expect(storage.putArtifact).not.toHaveBeenCalled();
    expect(out).toMatchObject({ owner_scope: 'PLATFORM', source: 'PLATFORM_DEFAULT', template_version_id: VERSION, version_number: 2 });
  });

  it('TENANT template with a frozen logo ⇒ the frozen bytes (no capture); without ⇒ no letterhead', async () => {
    const frozen = svcWith(resolved('TENANT', true));
    expect((await frozen.svc.approved(BODY, 'r')).letterhead?.image_sha256).toBe(PNG_SHA);
    expect(frozen.templates.createAsset).not.toHaveBeenCalled();
    expect(frozen.templates.findAssetById).toHaveBeenCalledWith(T, 'asset-1');
    expect((await svcWith(resolved('TENANT', false)).svc.approved(BODY, 'r')).letterhead).toBeNull();
  });

  it('letterhead not asked ⇒ none and nothing captured; asked without actor ⇒ 400', async () => {
    const { svc, templates, tenantLogo } = svcWith(resolved('PLATFORM', false));
    expect((await svc.approved({ ...BODY, letterhead: false, actor_id: null }, 'r')).letterhead).toBeNull();
    expect(templates.createAsset).not.toHaveBeenCalled();
    expect(tenantLogo.info).not.toHaveBeenCalled();
    await expect(svc.approved({ ...BODY, actor_id: null }, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
  });

  it('a typed template refusal passes through unchanged; org-service down ⇒ ORG_SERVICE_UNAVAILABLE, no asset written', async () => {
    const refusal = new AramoError('RTR_TEMPLATE_NOT_CONFIGURED', 'No active Right to Represent template is configured for this tenant', 409, { requestId: 'r', details: { tenant_id: T } });
    await expect(svcWith(refusal).svc.approved(BODY, 'r')).rejects.toBe(refusal);
    const down = svcWith(resolved('PLATFORM', false), 'org_down');
    await expect(down.svc.approved(BODY, 'r')).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE', statusCode: 503 });
    expect(down.templates.createAsset).not.toHaveBeenCalled();
  });

  it('A1-7 parity: the product-side decode returns the same template and letterhead the in-process path produced', async () => {
    for (const r of [resolved('PLATFORM', false), resolved('TENANT', true), resolved('TENANT', false)]) {
      const out = await svcWith(r).svc.approved(BODY, 'r');
      const decoded = approvedTemplateFromResponse(JSON.parse(JSON.stringify(out)));
      expect(decoded?.template).toEqual(r);
      if (out.letterhead === null) expect(decoded?.letterhead).toBeUndefined();
      else expect(decoded?.letterhead).toEqual({ image_bytes: new Uint8Array(PNG), image_format: 'PNG', image_sha256: PNG_SHA, name: null });
    }
  });

  it('a decode that does not hold (tampered logo bytes, broken content) ⇒ null (the product fails closed)', async () => {
    const out = await svcWith(resolved('TENANT', true)).svc.approved(BODY, 'r');
    if (out.letterhead === null) throw new Error('expected a frozen letterhead');
    expect(approvedTemplateFromResponse({ ...out, letterhead: { ...out.letterhead, image_base64: Buffer.from('x').toString('base64') } })).toBeNull();
    expect(approvedTemplateFromResponse({ ...out, content: { render_schema_version: RTR_HTML_SCHEMA_V1, title: '', html: '<p>x</p>' } })).toBeNull();
    expect(approvedTemplateFromResponse({ ...out, render_schema_version: 'rtr-unknown' })).toBeNull();
  });

  it('versionProvenance is owner-aware and null when unknown', async () => {
    const templates = {
      findVersionByIdOwnerAware: vi.fn(async (_t: string, id: string) => (id === VERSION ? { id, template_id: 'tpl', version_number: 4 } : null)),
      findTemplateByIdOwnerAware: vi.fn(async () => ({ id: 'tpl', name: 'Aramo RTR' })),
    };
    const svc = new ApprovedTemplateService({ templates: templates as never, storage: {} as never, logger: new Logger('spec') });
    expect(await svc.versionProvenance(T, VERSION)).toEqual({ template_id: 'tpl', template_name: 'Aramo RTR', version_number: 4 });
    expect(await svc.versionProvenance(T, ACTOR)).toBeNull();
  });
});

// A2-1 — the chosen template and the answer's details come from the documents-service extension
// (SignTemplateLibraryService in production); without it a chosen template is not found.
describe('ApprovedTemplateService — A2-1 chosen template and details', () => {
  const CHOSEN: ApprovedTemplateRequestV1 = { tenant_id: T, document_type_id: null, product: 'sign', client_id: null, letterhead: true, actor_id: ACTOR, template_id: VERSION };
  const DETAILS = { template_kind: 'EDITABLE' as const, document_type: { id: TYPE, key: 'RTR', name: 'Right to Represent' }, variable_catalog: [], unresolvable_keys: [], field_definitions: [], fixed_form: null };

  function withExtension(chosen: Awaited<ReturnType<NonNullable<ConstructorParameters<typeof ApprovedTemplateService>[0]['extension']>['choose']>>) {
    const base = svcWith(resolved('TENANT', true));
    const extension = { choose: vi.fn(async () => chosen), editableDetails: vi.fn(async () => DETAILS) };
    const svc = new ApprovedTemplateService({ templates: base.templates as never, storage: base.storage as never, tenantLogo: base.tenantLogo as never, logger: new Logger('spec'), extension });
    return { ...base, svc, extension };
  }

  it('an editable chosen template: the extension picks it (its type), the letterhead as for any template, the details attached', async () => {
    const r = resolved('TENANT', true);
    const h = withExtension({ kind: 'EDITABLE', resolved: r, document_type: DETAILS.document_type });
    const out = await h.svc.approved(CHOSEN, 'r');
    expect(h.extension.choose).toHaveBeenCalledWith({ tenant_id: T, template_id: VERSION, document_type_id: null, client_id: null, product: 'sign', requestId: 'r' });
    expect(h.extension.editableDetails).toHaveBeenCalledWith({ tenant_id: T, resolved: r, document_type_id: TYPE, requestId: 'r' });
    expect(out).toMatchObject({ template_id: 'tpl', template_version_id: VERSION, details: DETAILS });
    expect(out.letterhead?.image_sha256).toBe(PNG_SHA);
    expect(isApprovedTemplateResponseV1(JSON.parse(JSON.stringify(out)))).toBe(true);
  });

  it('a chosen fixed form answers with the extension\'s answer as is (the official PDF, no letterhead)', async () => {
    const response = { template_id: 'form' } as never;
    const h = withExtension({ kind: 'FIXED_FORM', response });
    expect(await h.svc.approved(CHOSEN, 'r')).toBe(response);
    expect(h.extension.editableDetails).not.toHaveBeenCalled();
    expect(h.tenantLogo.info).not.toHaveBeenCalled();
  });

  it('without the extension a chosen template is not found; without template_id a null type is refused', async () => {
    const { svc } = svcWith(resolved('TENANT', false));
    await expect(svc.approved(CHOSEN, 'r')).rejects.toMatchObject({ code: 'TEMPLATE_NOT_FOUND', statusCode: 404 });
    const { template_id: _t, ...auto } = CHOSEN;
    void _t;
    await expect(svc.approved({ ...auto, product: 'ats' }, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', context: { details: { reason: 'document_type_required' } } });
  });
});
