import { inspect } from 'node:util';
import { createHash } from 'node:crypto';

import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AramoError } from '@aramo/common';
import { signatureActor, type EnvelopeSummary, type SignatureProviderPort } from '@aramo/documents-contracts';
import type { DocumentsRepository, RenderService } from '@aramo/ats-documents';

import { GovernedDocumentSigningService } from '../document-signing/governed-document-signing.service.js';
import type { SignatureRouter } from '../document-signing/signature-router.js';
import { EsignServiceApiProvider, type RevisionSourceReader, type SignatureRouteReader } from '../sign/esign-service-api.provider.js';
import { SignApiClient } from '../sign/sign-api.client.js';
import { EsignExecutedArtifactsClient, EsignWriteBackOrchestrator, EsignWriteBackUnmappableError } from '../documents/esign-writeback.js';
import { SignPublicWebhookController } from '../integrations/sign/sign-public-webhook.controller.js';
import { computeEsignWebhookSignature } from '../integrations/sign/esign-webhook-signature.js';
import { SignatureAvailabilityService } from '../document-signing/signature-availability.service.js';


// Aramo-Sign-Unified-Product-S6-ATS-Migration-Addendum-v1_0-LOCKED — the ATS as a
// client of the Sign API: typed actor credential (redacted, Aramo-Sign-only), the
// API transport, the event-bound completion pull. Documents Amendment A3-4 — the ATS
// uploads the frozen revision PDF (hash-checked), correlates envelopes from its own
// routing store, and receives Sign's public webhook with its subscription secret only.

const PDF = Buffer.from('%PDF-1.7 frozen revision bytes');
const PDF_SHA = createHash('sha256').update(PDF).digest('hex');
function source(b64: string | null = PDF.toString('base64')): RevisionSourceReader & { getSourceBase64: ReturnType<typeof vi.fn> } {
  return { getSourceBase64: vi.fn(async () => b64) };
}
function routes(route: { provider: string; provider_envelope_ref: string } | null = null): SignatureRouteReader & { findRoute: ReturnType<typeof vi.fn> } {
  return { findRoute: vi.fn(async () => route) };
}
const provider = (src = source(), rt = routes()) => new EsignServiceApiProvider(new SignApiClient(), src, rt);

const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.recruiter-session.signature';
const env = (over: Partial<EnvelopeSummary> = {}): EnvelopeSummary => ({ envelope_id: 'E1', status: 'SENT', signers: [], ...over });

let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(['SIGN_ATS_CLIENT_ID', 'SIGN_ATS_CLIENT_SECRET', 'SIGN_SERVICE_URL'].map((k) => [k, process.env[k]]));
  process.env['SIGN_ATS_CLIENT_ID'] = 'sgc_ats';
  process.env['SIGN_ATS_CLIENT_SECRET'] = 'sgs_ats_secret';
  process.env['SIGN_SERVICE_URL'] = 'http://esign.test';
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('typed actor credential — never serialized or inspected', () => {
  it('keeps the bearer out of JSON, inspection and enumeration', () => {
    const a = signatureActor(TOKEN);
    expect(a.access_token).toBe(TOKEN);
    expect(JSON.stringify({ a })).not.toContain(TOKEN);
    expect(inspect(a)).not.toContain(TOKEN);
    expect(Object.keys(a)).toEqual(['kind']);
  });
});

// Documents Amendment A3-4 — the private SIGN_ATS_TRANSPORT switch is retired outright.
describe('transport: the authenticated Sign public API only', () => {
  it('no transport switch is exported or read', async () => {
    const mod = (await import('../sign/esign-service-api.provider.js')) as Record<string, unknown>;
    expect(mod['assertSignAtsTransport']).toBeUndefined();
    expect(mod['ESIGN_ATS_TRANSPORT_API']).toBeUndefined();
  });
});

describe('the actor reaches ONLY the Aramo Sign provider', () => {
  function make(provider: 'aramo_sign' | 'docusign') {
    const port = {
      findEnvelopeForDocument: vi.fn(async () => null),
      createEnvelope: vi.fn(async () => env({ envelope_id: 'E-new', status: 'DRAFT' })),
      sendEnvelope: vi.fn(async () => env({ envelope_id: 'E-new', status: 'SENT' })),
    } as unknown as SignatureProviderPort;
    const router: SignatureRouter = {
      forNewSend: vi.fn(async () => ({ provider, port })),
      forDocument: vi.fn(async () => ({ provider, port })),
      recordRoute: vi.fn(async () => undefined),
      recordAccepted: vi.fn(async () => undefined),
    };
    const documents = { getCurrentRevision: vi.fn(async () => ({ id: 'rev-1', content_sha256: 'AAA', render_manifest: { signature_fields: [{ field_type: 'SIGNATURE', page_number: 0, x: 72, y: 100, width: 150, height: 30 }, { field_type: 'SIGNER_NAME', page_number: 0, x: 240, y: 100, width: 150, height: 30 }, { field_type: 'SIGN_DATE', page_number: 0, x: 408, y: 100, width: 120, height: 30 }] } })), prepareDocument: vi.fn(async () => undefined) } as unknown as DocumentsRepository;
    const svc = new GovernedDocumentSigningService(documents, {} as RenderService, router);
    return { svc, port, router };
  }
  const input = { tenant_id: 't1', document_id: 'doc-1', subject: 'RTR', execution_mode: 'SINGLE_SIGNATURE', recipient: { email: 'a@b.test', name: 'A' }, created_by: 'u1', requestId: 'r1' };

  it('Aramo Sign: create and send carry the recruiter credential', async () => {
    const actor = signatureActor(TOKEN);
    const { svc, port, router } = make('aramo_sign');
    await svc.send({ ...input, actor });
    expect(router.forNewSend).toHaveBeenCalledWith('t1', 'r1', actor);
    expect((port.createEnvelope as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![1]).toBe(actor);
    expect((port.sendEnvelope as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![3]).toBe(actor);
  });

  it('DocuSign / Adobe never receive it', async () => {
    const { svc, port } = make('docusign');
    await svc.send({ ...input, actor: signatureActor(TOKEN) });
    for (const fn of [port.findEnvelopeForDocument, port.createEnvelope, port.sendEnvelope]) {
      for (const call of (fn as unknown as { mock: { calls: unknown[][] } }).mock.calls) {
        expect(JSON.stringify(call)).not.toContain(TOKEN);
        expect(call.some((a) => typeof a === 'object' && a !== null && (a as { kind?: unknown }).kind === 'aramo-user')).toBe(false);
      }
    }
  });
});

function tokenResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('API transport provider (user-initiated)', () => {
  it('fails closed without the recruiter (never the internal path)', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const p = provider();
    await expect(p.sendEnvelope('t1', 'E1')).rejects.toMatchObject({ code: 'ESIGN_SEND_UNAVAILABLE', context: { details: { reason: 'actor_required' } } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('exchanges the recruiter token, then calls the Sign API without any caller-supplied tenant authority', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (url.endsWith('/v1/sign/oauth/token')) return tokenResponse({ access_token: 'sgt_user_grant_000000000000000000000', expires_in: 300, tenant_id: 't1', installation_id: 'i1' });
        return tokenResponse(env({ envelope_id: 'E-new', status: 'DRAFT' }), 201);
      }),
    );
    const p = provider();
    await p.createEnvelope(
      { tenant_id: 't1', subject: 'RTR', execution_mode: 'SINGLE_SIGNATURE', created_by: 'u1', documents: [{ document_ref: 'd', document_revision_ref: 'r', title: 'RTR', source_sha256: PDF_SHA, ordinal: 1 }], signers: [{ email: 'a@b.test', name: 'A', signing_order: 1 }] },
      signatureActor(TOKEN),
    );
    const exchange = JSON.parse(String(calls[0]!.init.body)) as Record<string, string>;
    expect(exchange).toMatchObject({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: TOKEN, client_id: 'sgc_ats' });
    expect(calls[1]!.url).toBe('http://esign.test/v1/sign/api/envelopes');
    expect((calls[1]!.init.headers as Record<string, string>)['authorization']).toBe('Bearer sgt_user_grant_000000000000000000000');
    const body = JSON.parse(String(calls[1]!.init.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('tenant_id');
    expect(body).not.toHaveProperty('created_by');
    // A3-4 — the PDF is UPLOADED; no ATS document reference crosses the boundary.
    expect(body['documents']).toEqual([{ content_base64: PDF.toString('base64'), filename: 'r.pdf', title: 'RTR', ordinal: 1 }]);
    expect(JSON.stringify(body)).not.toContain('document_ref');
  });

  const createReq = (sha: string) => ({
    tenant_id: 't1',
    subject: 'RTR',
    execution_mode: 'SINGLE_SIGNATURE',
    created_by: 'u1',
    documents: [{ document_ref: 'd', document_revision_ref: 'r', title: 'RTR', source_sha256: sha, ordinal: 1 }],
    signers: [{ email: 'a@b.test', name: 'A', signing_order: 1 }],
  });
  const grantOnly = () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        return tokenResponse({ access_token: 'sgt_user_grant_000000000000000000000', expires_in: 300, tenant_id: 't1', installation_id: 'i1' });
      }),
    );
    return calls;
  };

  it('A3-4: refuses to send bytes that do not match the frozen revision hash — nothing is created', async () => {
    const calls = grantOnly();
    await expect(provider().createEnvelope(createReq('0'.repeat(64)), signatureActor(TOKEN))).rejects.toMatchObject({
      code: 'ESIGN_SEND_UNAVAILABLE',
      context: { details: { reason: 'source_hash_mismatch', document_revision_ref: 'r' } },
    });
    expect(calls.filter((u) => u.endsWith('/v1/sign/api/envelopes'))).toEqual([]);
  });

  it('A3-4: refuses when the frozen revision has no stored PDF — nothing is created', async () => {
    const calls = grantOnly();
    await expect(provider(source(null)).createEnvelope(createReq(PDF_SHA), signatureActor(TOKEN))).rejects.toMatchObject({
      code: 'ESIGN_SEND_UNAVAILABLE',
      context: { details: { reason: 'source_unavailable' } },
    });
    expect(calls.filter((u) => u.endsWith('/v1/sign/api/envelopes'))).toEqual([]);
  });

  it('A3-4: create without the recruiter reads no file and calls nothing', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const src = source();
    await expect(provider(src).createEnvelope(createReq(PDF_SHA))).rejects.toMatchObject({ context: { details: { reason: 'actor_required' } } });
    expect(src.getSourceBase64).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('A3-4: the live envelope for a document revision comes from the ATS routing store', () => {
  function stub(envelope: EnvelopeSummary | 404) {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        if (url.endsWith('/v1/sign/oauth/token')) return tokenResponse({ access_token: 'sgt_user_grant_000000000000000000000', expires_in: 300, tenant_id: 't1', installation_id: 'i1' });
        if (envelope === 404) return tokenResponse({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
        return tokenResponse(envelope);
      }),
    );
    return calls;
  }

  it('no route → null, and Sign is never asked by document reference', async () => {
    const calls = stub(env());
    const rt = routes(null);
    await expect(provider(source(), rt).findEnvelopeForDocument('t1', 'doc-1', 'rev-1', signatureActor(TOKEN))).resolves.toBeNull();
    expect(rt.findRoute).toHaveBeenCalledWith('t1', 'doc-1', 'rev-1');
    expect(calls.some((u) => u.includes('for-document') || u.includes('/v1/sign/api/envelopes'))).toBe(false);
  });

  it('a route to another provider → null', async () => {
    stub(env());
    await expect(provider(source(), routes({ provider: 'docusign', provider_envelope_ref: 'ds-1' })).findEnvelopeForDocument('t1', 'd', 'r', signatureActor(TOKEN))).resolves.toBeNull();
  });

  it('a routed live envelope is read from Sign by its id (DRAFT / SENT / IN_PROGRESS)', async () => {
    for (const status of ['DRAFT', 'SENT', 'IN_PROGRESS']) {
      const calls = stub(env({ envelope_id: 'E-routed', status }));
      await expect(provider(source(), routes({ provider: 'aramo_sign', provider_envelope_ref: 'E-routed' })).findEnvelopeForDocument('t1', 'd', 'r', signatureActor(TOKEN))).resolves.toMatchObject({ envelope_id: 'E-routed', status });
      expect(calls).toContain('http://esign.test/v1/sign/api/envelopes/E-routed');
    }
  });

  it('a routed terminal envelope, or one Sign no longer shows (404), reads as none', async () => {
    for (const status of ['COMPLETED', 'DECLINED', 'VOIDED', 'EXPIRED']) {
      stub(env({ envelope_id: 'E-routed', status }));
      await expect(provider(source(), routes({ provider: 'aramo_sign', provider_envelope_ref: 'E-routed' })).findEnvelopeForDocument('t1', 'd', 'r', signatureActor(TOKEN))).resolves.toBeNull();
    }
    stub(404);
    await expect(provider(source(), routes({ provider: 'aramo_sign', provider_envelope_ref: 'E-routed' })).findEnvelopeForDocument('t1', 'd', 'r', signatureActor(TOKEN))).resolves.toBeNull();
  });

  it('fails closed without the recruiter', async () => {
    const rt = routes({ provider: 'aramo_sign', provider_envelope_ref: 'E-routed' });
    await expect(provider(source(), rt).findEnvelopeForDocument('t1', 'd', 'r')).rejects.toMatchObject({ context: { details: { reason: 'actor_required' } } });
  });

  it('refuses a delegation for a different organization; never logs a credential', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn');
    vi.stubGlobal('fetch', vi.fn(async () => tokenResponse({ access_token: 'sgt_x', expires_in: 300, tenant_id: 'OTHER', installation_id: 'i1' })));
    const c = new SignApiClient();
    await expect(c.userGrant(signatureActor(TOKEN), 't1')).rejects.toMatchObject({ context: { details: { reason: 'tenant_mismatch' } } });
    vi.stubGlobal('fetch', vi.fn(async () => tokenResponse({ error: { code: 'INSUFFICIENT_PERMISSIONS', details: { reason: 'no_authority' } } }, 403)));
    await expect(new SignApiClient().userGrant(signatureActor(TOKEN), 't1')).rejects.toBeInstanceOf(AramoError);
    for (const call of warn.mock.calls) {
      expect(JSON.stringify(call)).not.toContain(TOKEN);
      expect(JSON.stringify(call)).not.toContain('sgs_ats_secret');
    }
  });

  it('caches a grant per recruiter token (by digest) until shortly before expiry', async () => {
    const f = vi.fn(async () => tokenResponse({ access_token: 'sgt_cached', expires_in: 300, tenant_id: 't1', installation_id: 'i1' }));
    vi.stubGlobal('fetch', f);
    const c = new SignApiClient();
    await c.userGrant(signatureActor(TOKEN), 't1');
    await c.userGrant(signatureActor(TOKEN), 't1');
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('completion write-back (no user): the event-bound grant', () => {
  it('API transport: needs the delivered event; presents it with the ATS client credential; refuses a mismatched scope', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (url.endsWith('/oauth/token')) return tokenResponse({ access_token: 'sgt_event', expires_in: 300, tenant_id: 't1', installation_id: 'i1', envelope_id: 'E1' });
        return tokenResponse({ envelope_id: 'E1', documents: [], certificate: null });
      }),
    );
    const client = new EsignExecutedArtifactsClient(new SignApiClient());
    await expect(client.fetchExecuted('t1', 'E1')).rejects.toThrow(/completion event/);
    await client.fetchExecuted('t1', 'E1', '66666666-6666-7666-8666-666666666666');
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ grant_type: 'urn:aramo:params:oauth:grant-type:sign-event', event_id: '66666666-6666-7666-8666-666666666666', client_id: 'sgc_ats' });
    expect(calls[1]!.url).toBe('http://esign.test/v1/sign/api/envelopes/E1/executed');
    await expect(new EsignExecutedArtifactsClient(new SignApiClient()).fetchExecuted('t1', 'OTHER', '77777777-7777-7777-8777-777777777777')).rejects.toThrow(/scope mismatch/);
  });

  it('without the delivered event the pull is refused and nothing is fetched (no internal fallback)', async () => {
    const f = vi.fn(async () => tokenResponse({ envelope_id: 'E1', documents: [], certificate: null }));
    vi.stubGlobal('fetch', f);
    await expect(new EsignExecutedArtifactsClient(new SignApiClient()).fetchExecuted('t1', 'E1')).rejects.toThrow(/completion event/);
    expect(f).not.toHaveBeenCalled();
  });
});

// ── A3-4: the public-webhook receiver — the ATS subscription's OWN secret only ────

describe('public webhook receiver (POST /v1/integrations/sign/webhooks)', () => {
  const ROUTE = { tenant_id: 't1', document_id: 'doc-1', document_revision_id: 'rev-1' };
  const payload = (over: Record<string, unknown> = {}) => ({ id: 'ev-1', type: 'sign.envelope.executed.v1', occurred_at: '2026-12-14T00:00:00.000Z', data: { envelope_id: 'E1', executed_document_ids: ['x'], has_certificate: true }, ...over });
  function call(headers: Record<string, string>, body: Buffer, route: typeof ROUTE | null = ROUTE, orchestratorImpl?: () => Promise<unknown>) {
    const orchestrator = { writeBackEnvelope: vi.fn(orchestratorImpl ?? (async () => ({ envelope_id: 'E1', documents_written: 1 }))) };
    const routing = { findRouteByEnvelope: vi.fn(async () => route) };
    const ended = { record: vi.fn(async () => 'recorded') };
    const purges = { record: vi.fn(async () => 'recorded') };
    const ctl = new SignPublicWebhookController(routing as never, orchestrator as never, ended as never, purges as never);
    const res = { statusCode: 0, status(c: number) { this.statusCode = c; return this; } };
    const req = { body, headers };
    return { run: () => ctl.receive(req as never, res as never, 'r'), res, orchestrator, routing, ended, purges };
  }
  const signed = (body: Buffer, secret: string, extra: Record<string, string> = {}) => {
    const ts = String(Math.floor(Date.now() / 1000));
    return { 'x-aramo-sign-timestamp': ts, 'x-aramo-sign-signature': computeEsignWebhookSignature(ts, body, secret), 'x-aramo-sign-subscription-id': 'sub-1', ...extra };
  };
  let keep: Record<string, string | undefined> = {};
  beforeEach(() => {
    keep = { a: process.env['SIGN_WEBHOOK_SIGNING_SECRET'], b: process.env['SIGN_EVENTS_SUBSCRIPTION_SECRET'] };
    process.env['SIGN_WEBHOOK_SIGNING_SECRET'] = 'legacy-shared';
    process.env['SIGN_EVENTS_SUBSCRIPTION_SECRET'] = 'whs_ats_subscription';
  });
  afterEach(() => {
    for (const [k, v] of [['SIGN_WEBHOOK_SIGNING_SECRET', keep['a']], ['SIGN_EVENTS_SUBSCRIPTION_SECRET', keep['b']]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('verifies with the subscription secret; the tenant and document come from the ATS route, never the payload', async () => {
    const body = Buffer.from(JSON.stringify(payload()));
    const c = call(signed(body, 'whs_ats_subscription', { 'x-aramo-sign-event-id': 'ev-1' }), body);
    await expect(c.run()).resolves.toEqual({ received: true, event_id: 'ev-1' });
    expect(c.res.statusCode).toBe(200);
    expect(c.routing.findRouteByEnvelope).toHaveBeenCalledWith('aramo_sign', 'E1');
    expect(c.orchestrator.writeBackEnvelope).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: 't1', envelope_id: 'E1', document_id: 'doc-1', revision_id: 'rev-1', event_id: 'ev-1' }));
  });

  it('a delivery signed with the retired shared secret is refused (401), with or without a subscription header', async () => {
    const body = Buffer.from(JSON.stringify(payload()));
    for (const h of [signed(body, 'legacy-shared'), (({ 'x-aramo-sign-subscription-id': _s, ...rest }) => rest)(signed(body, 'legacy-shared'))]) {
      const c = call(h, body);
      await c.run();
      expect(c.res.statusCode).toBe(401);
      expect(c.orchestrator.writeBackEnvelope).not.toHaveBeenCalled();
    }
  });

  it('no subscription secret configured → 503 (fail closed), even with the old shared secret set', async () => {
    delete process.env['SIGN_EVENTS_SUBSCRIPTION_SECRET'];
    const body = Buffer.from(JSON.stringify(payload()));
    const c = call(signed(body, 'legacy-shared'), body);
    await c.run();
    expect(c.res.statusCode).toBe(503);
  });

  it('the retired private payload shape (tenant_id / event_id / event_type) is malformed → 400', async () => {
    const body = Buffer.from(JSON.stringify({ event_id: 'ev-1', event_type: 'sign.envelope.executed.v1', tenant_id: 't1', envelope_id: 'E1' }));
    const c = call(signed(body, 'whs_ats_subscription'), body);
    await c.run();
    expect(c.res.statusCode).toBe(400);
    expect(c.routing.findRouteByEnvelope).not.toHaveBeenCalled();
  });

  it('an event-id header that disagrees with the signed body → 400', async () => {
    const body = Buffer.from(JSON.stringify(payload()));
    const c = call(signed(body, 'whs_ats_subscription', { 'x-aramo-sign-event-id': 'ev-other' }), body);
    await c.run();
    expect(c.res.statusCode).toBe(400);
  });

  it('an envelope the ATS never routed is acknowledged and ignored (no existence oracle)', async () => {
    const body = Buffer.from(JSON.stringify(payload()));
    const c = call(signed(body, 'whs_ats_subscription'), body, null);
    await expect(c.run()).resolves.toEqual({ received: true, event_id: 'ev-1', ignored: true });
    expect(c.res.statusCode).toBe(200);
    expect(c.orchestrator.writeBackEnvelope).not.toHaveBeenCalled();
  });

  it('declined / voided / expired record the ended signing under the routed tenant', async () => {
    const body = Buffer.from(JSON.stringify(payload({ type: 'sign.envelope.declined.v1', data: { envelope_id: 'E1' } })));
    const c = call(signed(body, 'whs_ats_subscription'), body);
    await c.run();
    expect(c.res.statusCode).toBe(200);
    expect(c.ended.record).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: 't1', envelope_id: 'E1', status: 'DECLINED' }));
  });

  it('progress events are acknowledged and ignored', async () => {
    const body = Buffer.from(JSON.stringify(payload({ type: 'sign.recipient.viewed.v1', data: { envelope_id: 'E1', recipient_id: 'r1' } })));
    const c = call(signed(body, 'whs_ats_subscription'), body);
    await expect(c.run()).resolves.toEqual({ received: true, ignored: true, event_id: 'ev-1' });
  });

  it('an unmappable executed bundle is non-retryable (422); a transient failure is 502; a routing failure is 502', async () => {
    const body = Buffer.from(JSON.stringify(payload()));
    const bad = call(signed(body, 'whs_ats_subscription'), body, ROUTE, async () => { throw new EsignWriteBackUnmappableError('E1', 2); });
    await bad.run();
    expect(bad.res.statusCode).toBe(422);
    const flaky = call(signed(body, 'whs_ats_subscription'), body, ROUTE, async () => { throw new Error('sign down'); });
    await flaky.run();
    expect(flaky.res.statusCode).toBe(502);
    const c = call(signed(body, 'whs_ats_subscription'), body);
    c.routing.findRouteByEnvelope.mockRejectedValueOnce(new Error('db down'));
    await c.run();
    expect(c.res.statusCode).toBe(502);
  });
});

describe('A3-4: write-back correlation from the ATS route (not a Sign document reference)', () => {
  const bundle = (docs: number) => ({
    envelope_id: 'E1',
    documents: Array.from({ length: docs }, (_, i) => ({ envelope_document_id: `ed-${i}`, executed_sha256: 'a'.repeat(64), byte_size: 3, executed_base64: Buffer.from('pdf').toString('base64') })),
    certificate: { certificate_sha256: 'b'.repeat(64), byte_size: 4, certificate_base64: Buffer.from('cert').toString('base64') },
  });
  const input = { tenant_id: 't1', envelope_id: 'E1', document_id: 'doc-1', revision_id: 'rev-1', event_id: 'ev-1', requestId: 'r' };

  it('stores the single executed document against the routed document + revision, idempotent per envelope document', async () => {
    const writeBack = { storeExecuted: vi.fn(async () => undefined) };
    const o = new EsignWriteBackOrchestrator({ fetchExecuted: vi.fn(async () => bundle(1)) } as never, writeBack as never);
    await expect(o.writeBackEnvelope(input)).resolves.toEqual({ envelope_id: 'E1', documents_written: 1 });
    expect(writeBack.storeExecuted).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: 't1', document_id: 'doc-1', revision_id: 'rev-1', idempotency_key: 'esign-writeback:E1:ed-0' }));
  });

  it('zero or several executed documents are unmappable; nothing is stored', async () => {
    for (const n of [0, 2]) {
      const writeBack = { storeExecuted: vi.fn(async () => undefined) };
      const o = new EsignWriteBackOrchestrator({ fetchExecuted: vi.fn(async () => bundle(n)) } as never, writeBack as never);
      await expect(o.writeBackEnvelope(input)).rejects.toBeInstanceOf(EsignWriteBackUnmappableError);
      expect(writeBack.storeExecuted).not.toHaveBeenCalled();
    }
  });
});

describe('availability over the API transport (D-12)', () => {
  function svc(port: unknown) {
    const allowance = { getStatus: vi.fn() };
    const s = new SignatureAvailabilityService(
      { getSelectedProvider: vi.fn(async () => ({ provider: 'aramo_sign' })) } as never,
      { getCapabilities: vi.fn(async () => new Set(['ats', 'sign'])) } as never,
      allowance as never,
      new Map([['aramo_sign', port]]) as never,
    );
    return { s, allowance };
  }
  it('asks Sign with the recruiter’s delegation; never reads Sign’s subscription library', async () => {
    const api = provider();
    vi.spyOn(api, 'availability').mockResolvedValue({ available: false, reason: 'LIMIT_REACHED', allowance: { limit: 100, unlimited: false, used: 100, remaining: 0, period_start: 'a', period_end: 'b', threshold: 'EXHAUSTED' } });
    const { s, allowance } = svc(api);
    await expect(s.evaluate('t1', ['document:create', 'document:execute'], signatureActor(TOKEN))).resolves.toMatchObject({ available: false, reason: 'LIMIT_REACHED', allowance: { used: 100 } });
    // A tenant-level read (no recruiter): entitlement only; Sign decides at send time.
    await expect(s.evaluate('t1')).resolves.toMatchObject({ available: true, allowance: null });
    expect(allowance.getStatus).not.toHaveBeenCalled();
  });
});
