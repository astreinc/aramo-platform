import { describe, expect, it, vi } from 'vitest';

import {
  ORG_PLATFORM_BATCH_MAX,
  ORG_PLATFORM_ME_PATH,
  ORG_PLATFORM_PROVISION_PRECHECK_PATH,
  ORG_PLATFORM_TENANTS_BATCH_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  OrgCommandRefusedError,
  OrgCommandUnavailableError,
  OrgPlatformConsoleHttpClient,
  orgPlatformInvitePrecheckRequestProblem,
  orgPlatformOperatorsRequestProblem,
  orgPlatformProvisionPrecheckRequestProblem,
  orgPlatformTenantsBatchRequestProblem,
  orgS2sBodyDigest,
  verifyOrgServiceRequest,
  type OrgCommandFetch,
} from '../index.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-4 + D-7 (a) — the operator console's org read
// client: signed aramo-org-s2s-v2 as `platform` (ORG_S2S_KEY_PLATFORM), never retried, batches split at
// ORG_PLATFORM_BATCH_MAX, every answer validated, 404 → null on a keyed read, an operator-visible refusal re-raised,
// everything else fails closed.

const SECRET = 'platform-console-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000d1';
const USER = '01900000-0000-7000-8000-0000000000d2';
const ENV = { ORG_SERVICE_URL: 'http://org.test', ORG_S2S_KEY_PLATFORM: SECRET } as NodeJS.ProcessEnv;
const ME = { user_id: USER, tenant_id: TENANT, email: 'ops@aramo.ai', display_name: null, tenant_name: 'Aramo', tenant_display_name: null, role_keys: ['super_admin'] };

function respond(status: number, body: unknown): OrgCommandFetch {
  return vi.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }));
}
const client = (f: OrgCommandFetch, env: NodeJS.ProcessEnv = ENV) => new OrgPlatformConsoleHttpClient({ fetchFn: f, env });
const uuid = (i: number) => `01900000-0000-7000-8000-${i.toString(16).padStart(12, '0')}`;

describe('OrgPlatformConsoleHttpClient', () => {
  it('signs a GET as `platform` with the query signed; a 404 on a keyed read is null', async () => {
    const f = respond(200, ME);
    await expect(client(f).me({ tenant_id: TENANT, user_id: USER })).resolves.toEqual(ME);
    const [url, init] = (f as ReturnType<typeof vi.fn>).mock.calls[0] as [string, { method: string; headers: Record<string, string> }];
    const u = new URL(url);
    expect(u.pathname).toBe(ORG_PLATFORM_ME_PATH);
    expect(init.headers[ORG_S2S_CALLER_HEADER]).toBe('platform');
    expect(
      verifyOrgServiceRequest({
        method: 'GET',
        path: u.pathname,
        rawQuery: u.search,
        callerHeader: init.headers[ORG_S2S_CALLER_HEADER],
        timestampHeader: init.headers['x-aramo-org-s2s-timestamp'],
        signatureHeader: init.headers['x-aramo-org-s2s-signature'],
        allowedCallers: ['platform'],
        keyFor: () => SECRET,
        nowSec: Math.floor(Date.now() / 1000),
      }),
    ).toEqual({ ok: true, caller: 'platform' });
    await expect(client(respond(404, { error: {} })).me({ tenant_id: TENANT, user_id: USER })).resolves.toBeNull();
    await expect(client(respond(404, { error: {} })).tenantDetail({ tenant_id: TENANT })).resolves.toBeNull();
  });

  it('a batch read is split at the batch maximum, each part signed with its body digest; an id never asked for fails closed', async () => {
    const ids = Array.from({ length: ORG_PLATFORM_BATCH_MAX + 1 }, (_, i) => uuid(i + 1));
    const f = vi.fn(async (_url: string, init: { body?: string }) => {
      const asked = (JSON.parse(init.body ?? '{}') as { tenant_ids: string[] }).tenant_ids;
      return { ok: true, status: 200, json: async () => ({ tenants: asked.map((t) => ({ tenant_id: t, name: 'n', display_name: null, slug: null, kind: 'BUSINESS', status: 'ACTIVE' })) }) };
    });
    const out = await client(f as unknown as OrgCommandFetch).tenantsByIds([...ids, ids[0] as string]);
    expect(out).toHaveLength(ORG_PLATFORM_BATCH_MAX + 1);
    expect(f).toHaveBeenCalledTimes(2);
    const [url, init] = f.mock.calls[0] as unknown as [string, { body: string }];
    const u = new URL(url);
    expect(u.pathname).toBe(ORG_PLATFORM_TENANTS_BATCH_PATH);
    expect(u.searchParams.get(ORG_S2S_BODY_DIGEST_PARAM)).toBe(orgS2sBodyDigest(JSON.parse(init.body) as object));
    await expect(client(f as unknown as OrgCommandFetch).tenantsByIds([])).resolves.toEqual([]);
    const stray = respond(200, { tenants: [{ tenant_id: uuid(999), name: 'n', display_name: null, slug: null, kind: 'BUSINESS', status: 'ACTIVE' }] });
    await expect(client(stray).tenantsByIds([TENANT])).rejects.toBeInstanceOf(OrgCommandUnavailableError);
  });

  it('a refusal meant for the operator is re-raised with its code; a 5xx, a malformed answer, a transport error or no key fails closed', async () => {
    const req = { name: 'Acme', owner_email: 'owner@acme.test', slug: null, kind: 'BUSINESS', request_id: 'req-1' };
    const refused = respond(409, { error: { code: 'TENANT_ALREADY_EXISTS', message: 'A tenant with this name already exists', request_id: 'x', details: { name: 'Acme' } } });
    await expect(client(refused).provisionPrecheck(req)).rejects.toBeInstanceOf(OrgCommandRefusedError);
    const ok = respond(200, { passed: true });
    await expect(client(ok).provisionPrecheck(req)).resolves.toEqual({ passed: true });
    expect(new URL(((ok as ReturnType<typeof vi.fn>).mock.calls[0] as [string])[0]).pathname).toBe(ORG_PLATFORM_PROVISION_PRECHECK_PATH);
    await expect(client(respond(500, { error: {} })).provisionPrecheck(req)).rejects.toBeInstanceOf(OrgCommandUnavailableError);
    await expect(client(respond(200, { passed: false })).provisionPrecheck(req)).rejects.toBeInstanceOf(OrgCommandUnavailableError);
    await expect(client(vi.fn(async () => { throw new Error('ECONNREFUSED'); })).dashboard()).rejects.toBeInstanceOf(OrgCommandUnavailableError);
    const noKey = respond(200, ME);
    await expect(client(noKey, { ORG_SERVICE_URL: 'http://org.test' } as NodeJS.ProcessEnv).me({ tenant_id: TENANT, user_id: USER })).rejects.toMatchObject({ reason: 'not_configured' });
    expect(noKey).not.toHaveBeenCalled();
  });

  it('an empty operator id list answers empty without a call; null asks for the whole roster', async () => {
    const f = respond(200, { tenant_id: TENANT, operators: [{ user_id: USER, role_keys: ['super_admin'], scope_keys: ['platform:tenant:read'] }] });
    await expect(client(f).operators({ tenant_id: TENANT, user_ids: [] })).resolves.toEqual({ tenant_id: TENANT, operators: [] });
    expect(f).not.toHaveBeenCalled();
    await expect(client(f).operators({ tenant_id: TENANT, user_ids: null })).resolves.toMatchObject({ operators: [{ user_id: USER }] });
  });
});

describe('the request checks (exact keys; the first bad field)', () => {
  it('names the bad field', () => {
    expect(orgPlatformTenantsBatchRequestProblem({ tenant_ids: [TENANT] })).toBeNull();
    expect(orgPlatformTenantsBatchRequestProblem({ tenant_ids: [] })).toBe('tenant_ids');
    expect(orgPlatformTenantsBatchRequestProblem({ tenant_ids: [TENANT], more: true })).toBe('more');
    expect(orgPlatformOperatorsRequestProblem({ tenant_id: TENANT, user_ids: null })).toBeNull();
    expect(orgPlatformOperatorsRequestProblem({ tenant_id: TENANT, user_ids: ['x'] })).toBe('user_ids');
    expect(orgPlatformProvisionPrecheckRequestProblem({ name: 'A', owner_email: 'a@b.test', slug: null, kind: 'BUSINESS', request_id: 'r' })).toBeNull();
    expect(orgPlatformProvisionPrecheckRequestProblem({ name: '', owner_email: 'a@b.test', slug: null, kind: 'BUSINESS', request_id: 'r' })).toBe('name');
    expect(orgPlatformInvitePrecheckRequestProblem({ tenant_id: TENANT, email: 'a@b.test', role_keys: ['recruiter'], request_id: 'r' })).toBeNull();
    expect(orgPlatformInvitePrecheckRequestProblem({ tenant_id: TENANT, email: 'a@b.test', role_keys: [], request_id: 'r' })).toBe('role_keys');
  });
});
