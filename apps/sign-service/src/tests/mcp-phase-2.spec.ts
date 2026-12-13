import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { AuthContextType } from '@aramo/auth';
import { AramoError } from '@aramo/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { digest } from '../app/integrations/credentials.js';
import { SignAgentCopyController, SignMcpController, SignOAuthMetadataController } from '../app/mcp/mcp.controller.js';
import { MCP_TOOLS } from '../app/mcp/mcp-tools.js';
import { McpToolsService } from '../app/mcp/mcp-tools.service.js';

// Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-3, R-4, R-7, R-8 — discovery, the 401 challenge,
// the tool set, confirm-before-send/void, signed-copy links, and "agents never sign".

const TENANT = '11111111-1111-7111-8111-111111111111';
const USER = '22222222-2222-7222-8222-222222222222';
const ENV = '77777777-7777-7777-8777-777777777777';
const auth: AuthContextType = { sub: USER, consumer_type: 'sign', actor_kind: 'user', tenant_id: TENANT, scopes: ['sign:envelope:read', 'sign:envelope:create', 'sign:envelope:send'], iat: 0, exp: 0 };

afterEach(() => vi.restoreAllMocks());

function fakeRes() {
  const headers: Record<string, string> = {};
  const out: { status: number; body: unknown; headers: Record<string, string> } = { status: 200, body: undefined, headers };
  const res = {
    setHeader: (k: string, v: string) => (headers[k] = v),
    status: (s: number) => ((out.status = s), res),
    json: (b: unknown) => ((out.body = b), res),
    send: (b: unknown) => ((out.body = b), res),
    on: () => res,
  };
  return { res, out };
}

describe('discovery (R-3)', () => {
  it('protected-resource and authorization-server metadata point at Sign', () => {
    const c = new SignOAuthMetadataController();
    const a = fakeRes();
    c.resource(a.res as never);
    expect(a.out.body).toMatchObject({ resource: 'https://sign.aramo.ai/mcp', authorization_servers: ['https://sign.aramo.ai'] });
    const b = fakeRes();
    c.authorizationServer(b.res as never);
    expect(b.out.body).toMatchObject({
      issuer: 'https://sign.aramo.ai',
      authorization_endpoint: 'https://sign.aramo.ai/sign/oauth/authorize',
      token_endpoint: 'https://sign.aramo.ai/v1/sign/oauth/token',
      code_challenge_methods_supported: ['S256'],
    });
  });
  it('no or wrong token → 401 with the resource-metadata pointer', async () => {
    const guard = { resolve: vi.fn(async () => { throw Object.assign(new AramoError('AUTH_REQUIRED', 'A valid Aramo Sign access token is required', 401, { requestId: 'r', details: { reason: 'wrong_audience' } })); }) };
    const c = new SignMcpController(guard as never, {} as never);
    const { res, out } = fakeRes();
    await c.handle({ header: () => undefined, requestId: 'r', body: {} } as never, res as never);
    expect(out.status).toBe(401);
    expect(out.headers['WWW-Authenticate']).toBe('Bearer resource_metadata="https://sign.aramo.ai/.well-known/oauth-protected-resource"');
    expect(guard.resolve.mock.calls[0]?.[2]).toMatchObject({ audience: 'aramo-sign-mcp', feature: 'sign.mcp', perGrantLimit: 120 });
  });
  it('an application acting alone is refused (assistants act for a person)', async () => {
    const guard = { resolve: vi.fn(async () => ({ authContext: auth, integration: { mode: 'APPLICATION' }, grant_id: null })) };
    const { res, out } = fakeRes();
    await new SignMcpController(guard as never, {} as never).handle({ header: () => 'Bearer x', requestId: 'r', body: {} } as never, res as never);
    expect(out.status).toBe(403);
  });
});

describe('tool set (R-4)', () => {
  it('ten tools; only send and void are destructive; each names one Sign permission', () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual(['list_agreements', 'get_agreement', 'list_templates', 'create_draft_from_template', 'prepare_send', 'send_agreement', 'remind_signers', 'prepare_void', 'void_agreement', 'get_signed_copy_link']);
    expect(MCP_TOOLS.filter((t) => t.destructive).map((t) => t.name)).toEqual(['send_agreement', 'void_agreement']);
    for (const t of MCP_TOOLS) expect(t.scope).toMatch(/^sign:envelope:(read|create|send)$/);
  });
  it('agents never sign: the MCP code never reaches signing sessions, signing links or field values', () => {
    for (const f of ['mcp-tools.ts', 'mcp-tools.service.ts', 'mcp.controller.ts']) {
      const src = readFileSync(resolve(__dirname, '../app/mcp', f), 'utf8');
      for (const banned of [/signingSession/i, /signing_url/, /RecipientInbox/, /completeSigner/, /\.sign\(/, /fillField/i, /signer\/sessions/]) expect(src).not.toMatch(banned);
    }
  });
});

function toolsHarness(over: { status?: string; ready?: boolean; confirmation?: unknown } = {}) {
  const detail = { id: ENV, subject: 'NDA', status: over.status ?? 'DRAFT', revision: 4, documents: [{ title: 'NDA.pdf' }], recipients: [{ id: 's1', name: 'Priya', email: 'priya@example.com', status: 'PENDING' }] };
  const envelopes = {
    detail: vi.fn(async () => detail),
    readiness: vi.fn(() => (over.ready === false ? { ok: false, problems: ['Add a signature field'] } : { ok: true })),
    send: vi.fn(async () => undefined),
    void: vi.fn(async () => undefined),
    executed: vi.fn(async () => ({ documents: [{ title: 'NDA.pdf' }] })),
  };
  const confirmations: Record<string, unknown>[] = [];
  const links: Record<string, unknown>[] = [];
  const agent = {
    createConfirmation: vi.fn(async (c: Record<string, unknown>) => void confirmations.push(c)),
    useConfirmation: vi.fn(async (hash: string) => (over.confirmation !== undefined ? over.confirmation : confirmations.find((c) => c['token_hash'] === hash) ?? null)),
    createDownloadLink: vi.fn(async (l: Record<string, unknown>) => void links.push(l)),
  };
  const svc = new McpToolsService({} as never, envelopes as never, {} as never, agent as never);
  return { svc, envelopes, confirmations, links };
}

describe('confirm before sending or voiding (R-7)', () => {
  it('prepare_send returns the summary and a single-use code bound to the revision; send uses that revision', async () => {
    const h = toolsHarness();
    const p = (await h.svc.prepare_send(auth, { agreement_id: ENV }, 'r')) as { confirmation: string; will_send: { recipients: unknown[] } };
    expect(p.will_send.recipients).toEqual([{ name: 'Priya', email: 'priya@example.com', status: 'PENDING', role: 'SIGNER' }]);
    expect(h.confirmations[0]).toMatchObject({ token_hash: digest(p.confirmation), envelope_id: ENV, user_id: USER, action: 'SEND', revision: 4 });
    await h.svc.send_agreement(auth, { agreement_id: ENV, confirmation: p.confirmation }, 'r');
    expect(h.envelopes.send).toHaveBeenCalledWith(auth, ENV, {}, 'r', { ip: null, ifMatch: `"${ENV}.4"` });
  });
  it('a draft that is not ready gets its problems, and no code', async () => {
    const h = toolsHarness({ ready: false });
    expect(await h.svc.prepare_send(auth, { agreement_id: ENV }, 'r')).toEqual({ ready: false, problems: ['Add a signature field'] });
    expect(h.confirmations).toHaveLength(0);
  });
  it('send without a valid code, or with a code for another action, is refused and sends nothing', async () => {
    const none = toolsHarness({ confirmation: null });
    await expect(none.svc.send_agreement(auth, { agreement_id: ENV, confirmation: 'sgk_x' }, 'r')).rejects.toMatchObject({ statusCode: 403 });
    expect(none.envelopes.send).not.toHaveBeenCalled();
    const voidCode = toolsHarness({ confirmation: { tenant_id: TENANT, user_id: USER, envelope_id: ENV, action: 'VOID', revision: 4 } });
    await expect(voidCode.svc.send_agreement(auth, { agreement_id: ENV, confirmation: 'sgk_x' }, 'r')).rejects.toMatchObject({ statusCode: 403 });
  });
  it('void needs its own code and carries the confirmed reason', async () => {
    const h = toolsHarness({ status: 'SENT' });
    const p = (await h.svc.prepare_void(auth, { agreement_id: ENV, reason: 'Wrong version' }, 'r')) as { confirmation: string };
    await h.svc.void_agreement(auth, { agreement_id: ENV, confirmation: p.confirmation }, 'r');
    expect(h.envelopes.void).toHaveBeenCalledWith(auth, ENV, { reason: 'Wrong version' }, 'r', `"${ENV}.4"`);
  });
});

describe('signed copies as links (R-8)', () => {
  it('the workspace download rule runs first; one 10-minute link per document; the link serves the PDF', async () => {
    const h = toolsHarness({ status: 'COMPLETED' });
    const out = (await h.svc.get_signed_copy_link(auth, { agreement_id: ENV }, 'r')) as { documents: { url: string }[] };
    expect(h.envelopes.executed).toHaveBeenCalledWith(auth, ENV, 'r');
    const url = out.documents[0]?.url ?? '';
    expect(url).toMatch(/^https:\/\/sign\.aramo\.ai\/v1\/sign\/api\/copies\/sgd_[A-Za-z0-9_-]+\/0$/);
    const token = url.split('/').slice(-2)[0] ?? '';
    const stored = h.links[0] as { token_hash: string; expires_at: Date };
    expect(stored.token_hash).toBe(digest(token));
    const repo = { findDownloadLink: vi.fn(async () => ({ ...stored, tenant_id: TENANT, envelope_id: ENV })) };
    const provider = { getExecutedArtifacts: vi.fn(async () => ({ documents: [{ executed_base64: Buffer.from('%PDF-1.7').toString('base64') }] })) };
    const { res, out: served } = fakeRes();
    await new SignAgentCopyController(repo as never, provider as never).download(token, '0', res as never);
    expect(served.headers['Content-Type']).toBe('application/pdf');
    expect(String(served.body)).toBe('%PDF-1.7');
  });
  it('an expired or unknown link is 404', async () => {
    const repo = { findDownloadLink: vi.fn(async () => ({ expires_at: new Date(Date.now() - 1000) })) };
    const { res, out } = fakeRes();
    await new SignAgentCopyController(repo as never, {} as never).download('sgd_aaaaaaaaaaaaaaaaaaaaaaaa', '0', res as never);
    expect(out.status).toBe(404);
  });
});
