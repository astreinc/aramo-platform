import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../app/integrations/webhook-target.js', () => ({ checkTargetResolves: vi.fn(async () => null) }));

import { SignClientMetadataResolver, isMetadataClientId } from '../app/mcp/client-metadata.js';

// Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-2 — Client ID Metadata Documents, allowlisted hosts only.

const CID = 'https://claude.ai/oauth/aramo-sign/client.json';
let saved: string | undefined;
beforeEach(() => {
  saved = process.env['SIGN_MCP_CLIENT_METADATA_HOSTS'];
});
afterEach(() => {
  if (saved === undefined) delete process.env['SIGN_MCP_CLIENT_METADATA_HOSTS'];
  else process.env['SIGN_MCP_CLIENT_METADATA_HOSTS'] = saved;
});

function harness(existing: unknown = null) {
  const repo = {
    findApplicationByKey: vi.fn(async () => ({ id: 'mcp-app', status: 'ACTIVE' })),
    findCredentialByClientId: vi.fn(async () => existing),
    createCredential: vi.fn(async () => ({})),
    updateCredentialProfile: vi.fn(async () => undefined),
  };
  return { repo, svc: new SignClientMetadataResolver(repo as never) };
}
const docFetch = (doc: unknown) => vi.fn(async () => new Response(JSON.stringify(doc), { status: 200 })) as unknown as typeof fetch;

describe('Client ID Metadata Documents', () => {
  it('only https URLs on the allowlist qualify', () => {
    const hosts = new Set(['claude.ai']);
    expect(isMetadataClientId(CID, hosts)).toBe(true);
    expect(isMetadataClientId('http://claude.ai/x.json', hosts)).toBe(false);
    expect(isMetadataClientId('https://evil.example/x.json', hosts)).toBe(false);
    expect(isMetadataClientId('sgc_abc', hosts)).toBe(false);
  });
  it('off when no host is configured: nothing is fetched', async () => {
    delete process.env['SIGN_MCP_CLIENT_METADATA_HOSTS'];
    const f = docFetch({});
    await harness().svc.ensure(CID, f);
    expect(f).not.toHaveBeenCalled();
  });
  it('a valid document creates a PUBLIC client of the MCP app with its redirect URIs and name', async () => {
    process.env['SIGN_MCP_CLIENT_METADATA_HOSTS'] = 'claude.ai';
    const h = harness();
    await h.svc.ensure(CID, docFetch({ client_id: CID, client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }));
    expect(h.repo.createCredential).toHaveBeenCalledWith(expect.objectContaining({ application_id: 'mcp-app', client_id: CID, client_type: 'PUBLIC', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], label: 'Claude' }));
  });
  it('a document naming another client_id, or bad redirect URIs, is ignored', async () => {
    process.env['SIGN_MCP_CLIENT_METADATA_HOSTS'] = 'claude.ai';
    const a = harness();
    await a.svc.ensure(CID, docFetch({ client_id: 'https://claude.ai/other.json', redirect_uris: ['https://claude.ai/cb'] }));
    const b = harness();
    await b.svc.ensure(CID, docFetch({ client_id: CID, redirect_uris: ['http://claude.ai/cb'] }));
    expect(a.repo.createCredential).not.toHaveBeenCalled();
    expect(b.repo.createCredential).not.toHaveBeenCalled();
  });
});
