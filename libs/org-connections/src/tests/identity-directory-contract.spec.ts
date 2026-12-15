import { describe, expect, it, vi } from 'vitest';

import {
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_TENANT_BY_ID_PATH,
  ORG_USERS_BATCH_PATH,
  ORG_USER_BY_ID_PATH,
  OrgDirectoryUnavailableError,
  OrgIdentityDirectoryHttpClient,
  listAllOrgTenantUsers,
  orgS2sBodyDigest,
  orgUsersBatchRequestProblem,
  verifyOrgServiceRequest,
  type OrgDirectoryFetch,
} from '../index.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 — the read contracts' client: every
// read is signed aramo-org-s2s-v2 by the caller (the requested tenant in the signed query or the batch
// body bound by body_sha256), validated against its V1 shape, a read's 404 is null, and anything else
// fails closed with the caller's error.

const SECRET = 'directory-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000f1';
const USER = '01900000-0000-7000-8000-0000000000f2';
const OTHER_TENANT = '01900000-0000-7000-8000-0000000000f3';
const ENV = { ORG_SERVICE_URL: 'http://org.test', ORG_S2S_KEY_SIGN: SECRET } as NodeJS.ProcessEnv;
const USER_ROW = { user_id: USER, tenant_id: TENANT, email: 'a@example.test', display_name: 'A', is_active: true, deactivated_at: null };
const TENANT_ROW = {
  tenant_id: TENANT,
  kind: 'BUSINESS',
  status: 'ACTIVE',
  is_active: true,
  name: 'acme',
  display_name: 'Acme',
  legal_name: null,
  organization_name: 'Acme',
  slug: 'acme',
  legal_hold: false,
  owner_user_id: USER,
  profile: { address_line1: null, address_line2: null, city: null, state_province: null, postal_code: null, country_code: 'US', primary_contact_email: null },
  created_at: '2026-12-01T00:00:00.000Z',
};

function respond(status: number, body: unknown): OrgDirectoryFetch {
  return vi.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }));
}

function client(fetchFn: OrgDirectoryFetch, env: NodeJS.ProcessEnv = ENV) {
  return new OrgIdentityDirectoryHttpClient({ caller: 'sign', fetchFn, env });
}

describe('OrgIdentityDirectoryHttpClient', () => {
  it('users/by-email (DV-4 narrowed per PO ruling 2026-12-15): exactly { user_id, is_active }; a wider answer is malformed', async () => {
    await expect(client(respond(200, { user_id: USER, is_active: true })).userByEmail({ tenant_id: TENANT, email: 'a@example.test' })).resolves.toEqual({ user_id: USER, is_active: true });
    await expect(client(respond(200, USER_ROW)).userByEmail({ tenant_id: TENANT, email: 'a@example.test' })).rejects.toBeInstanceOf(OrgDirectoryUnavailableError);
    await expect(client(respond(404, {})).userByEmail({ tenant_id: TENANT, email: 'a@example.test' })).resolves.toBeNull();
  });

  it('signs the read as the caller with the tenant in the signed query', async () => {
    const f = respond(200, USER_ROW);
    await expect(client(f).user({ tenant_id: TENANT, user_id: USER })).resolves.toEqual(USER_ROW);
    const [url, init] = (f as ReturnType<typeof vi.fn>).mock.calls[0] as [string, { method: string; headers: Record<string, string> }];
    const u = new URL(url);
    expect(u.pathname).toBe(ORG_USER_BY_ID_PATH);
    expect(u.searchParams.get('tenant_id')).toBe(TENANT);
    expect(init.headers[ORG_S2S_CALLER_HEADER]).toBe('sign');
    const verdict = verifyOrgServiceRequest({
      method: 'GET',
      path: u.pathname,
      rawQuery: u.search,
      callerHeader: init.headers[ORG_S2S_CALLER_HEADER],
      timestampHeader: init.headers['x-aramo-org-s2s-timestamp'],
      signatureHeader: init.headers['x-aramo-org-s2s-signature'],
      allowedCallers: ['sign'],
      keyFor: () => SECRET,
      nowSec: Math.floor(Date.now() / 1000),
    });
    expect(verdict.ok).toBe(true);
  });

  it('a read 404 is null; a 5xx, a transport error, a malformed or foreign-tenant answer and an unset key fail closed', async () => {
    await expect(client(respond(404, {})).tenant({ tenant_id: TENANT })).resolves.toBeNull();
    await expect(client(respond(200, TENANT_ROW)).tenant({ tenant_id: TENANT })).resolves.toEqual(TENANT_ROW);
    await expect(client(respond(503, {})).tenant({ tenant_id: TENANT })).rejects.toBeInstanceOf(OrgDirectoryUnavailableError);
    await expect(client(vi.fn(async () => Promise.reject(new Error('ECONNREFUSED')))).tenant({ tenant_id: TENANT })).rejects.toMatchObject({ reason: 'org_unreachable' });
    await expect(client(respond(200, { ...TENANT_ROW, legal_hold: 'no' })).tenant({ tenant_id: TENANT })).rejects.toMatchObject({ reason: 'org_malformed' });
    // R-3 billing_country? + domain_authoritative (SU-DV-2): typed when present, absent tolerated (the caller fails closed).
    const billing = { ...TENANT_ROW, billing_country: 'IN', domain_authoritative: true };
    await expect(client(respond(200, billing)).tenant({ tenant_id: TENANT })).resolves.toEqual(billing);
    await expect(client(respond(200, { ...TENANT_ROW, billing_country: 7 })).tenant({ tenant_id: TENANT })).rejects.toMatchObject({ reason: 'org_malformed' });
    await expect(client(respond(200, { ...TENANT_ROW, domain_authoritative: 'yes' })).tenant({ tenant_id: TENANT })).rejects.toMatchObject({ reason: 'org_malformed' });
    await expect(client(respond(200, { ...TENANT_ROW, tenant_id: OTHER_TENANT })).tenant({ tenant_id: TENANT })).rejects.toMatchObject({ reason: 'org_malformed' });
    await expect(client(respond(200, { ...USER_ROW, tenant_id: OTHER_TENANT })).user({ tenant_id: TENANT, user_id: USER })).rejects.toMatchObject({ reason: 'org_malformed' });
    await expect(client(respond(200, TENANT_ROW), { ORG_SERVICE_URL: 'http://org.test' } as NodeJS.ProcessEnv).tenant({ tenant_id: TENANT })).rejects.toMatchObject({ reason: 'not_configured' });
    // A non-404 failure of a list read is never "empty".
    await expect(client(respond(404, {})).seats({ tenant_id: TENANT, product: 'sign' })).rejects.toMatchObject({ reason: 'status_404' });
  });

  it('the caller error replaces the default one', async () => {
    const c = new OrgIdentityDirectoryHttpClient({ caller: 'sign', fetchFn: respond(500, {}), env: ENV, unavailable: (reason) => new Error(`custom ${reason}`) });
    await expect(c.tenant({ tenant_id: TENANT })).rejects.toThrow('custom status_500');
  });

  it('batches user ids in posts of ≤ 200, the body bound by the signed body_sha256; dedups', async () => {
    const ids = Array.from({ length: 450 }, (_, i) => `01900000-0000-7000-8000-${String(i).padStart(12, '0')}`);
    const f = vi.fn(async (_url: string, init: { body?: string }) => {
      const body = JSON.parse(init.body ?? '{}') as { user_ids: string[] };
      return { ok: true, status: 200, json: async () => ({ tenant_id: TENANT, users: body.user_ids.slice(0, 1).map((id) => ({ ...USER_ROW, user_id: id })) }) };
    });
    const out = await client(f as unknown as OrgDirectoryFetch).users({ tenant_id: TENANT, user_ids: [...ids, ids[0] as string] });
    expect(f).toHaveBeenCalledTimes(3);
    expect(out).toHaveLength(3);
    for (const call of f.mock.calls) {
      const [url, init] = call as unknown as [string, { method: string; body: string }];
      const u = new URL(url);
      expect(u.pathname).toBe(ORG_USERS_BATCH_PATH);
      expect(init.method).toBe('POST');
      expect(u.searchParams.get(ORG_S2S_BODY_DIGEST_PARAM)).toBe(orgS2sBodyDigest(JSON.parse(init.body)));
      expect((JSON.parse(init.body) as { user_ids: string[] }).user_ids.length).toBeLessThanOrEqual(200);
    }
  });

  it('a batch answer naming an id that was not asked for fails closed', async () => {
    const f = respond(200, { tenant_id: TENANT, users: [{ ...USER_ROW, user_id: OTHER_TENANT }] });
    await expect(client(f).users({ tenant_id: TENANT, user_ids: [USER] })).rejects.toMatchObject({ reason: 'org_malformed' });
  });

  it('listAllOrgTenantUsers follows the cursor to the last page', async () => {
    const item = { membership_id: USER, user_id: USER, tenant_id: TENANT, is_active: true, invite_status: 'ACTIVE', deactivated_at: null, role_keys: [], email: 'a@example.test', display_name: null };
    const pages = [
      { tenant_id: TENANT, items: [item], next_cursor: 'b186NTAw' },
      { tenant_id: TENANT, items: [item], next_cursor: null },
    ];
    const tenantUsers = vi.fn(async () => pages.shift() as (typeof pages)[number]);
    await expect(listAllOrgTenantUsers({ tenantUsers }, TENANT)).resolves.toHaveLength(2);
    expect(tenantUsers).toHaveBeenNthCalledWith(2, { tenant_id: TENANT, cursor: 'b186NTAw', limit: 500 }, undefined);
  });

  it('tenants/idp-policy (D-7(b) S3b): { tenant_id, enforced, pin } only; a foreign tenant or a bad shape fails closed', async () => {
    const ok = new OrgIdentityDirectoryHttpClient({ caller: 'sign', env: ENV, fetchFn: async (url) => {
      expect(url).toBe(`http://org.test/internal/org/tenants/idp-policy?tenant_id=${TENANT}`);
      return { ok: true, status: 200, json: async () => ({ tenant_id: TENANT, enforced: true, pin: 'google', extra: 1 }) };
    } });
    expect(await ok.idpPolicy({ tenant_id: TENANT })).toEqual({ tenant_id: TENANT, enforced: true, pin: 'google' });
    const foreign = new OrgIdentityDirectoryHttpClient({ caller: 'sign', env: ENV, fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ tenant_id: OTHER_TENANT, enforced: false, pin: null }) }) });
    await expect(foreign.idpPolicy({ tenant_id: TENANT })).rejects.toBeInstanceOf(OrgDirectoryUnavailableError);
    const bad = new OrgIdentityDirectoryHttpClient({ caller: 'sign', env: ENV, fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ tenant_id: TENANT, enforced: 'yes', pin: null }) }) });
    await expect(bad.idpPolicy({ tenant_id: TENANT })).rejects.toBeInstanceOf(OrgDirectoryUnavailableError);
  });

  it('builds paths from the contract constants', () => {
    expect(ORG_TENANT_BY_ID_PATH).toBe('/internal/org/tenants/by-id');
  });
});

describe('orgUsersBatchRequestProblem', () => {
  it('accepts { tenant_id, user_ids 1..200 uuids } only', () => {
    expect(orgUsersBatchRequestProblem({ tenant_id: TENANT, user_ids: [USER] })).toBeNull();
    expect(orgUsersBatchRequestProblem({ tenant_id: TENANT, user_ids: [] })).toBe('user_ids');
    expect(orgUsersBatchRequestProblem({ tenant_id: 'x', user_ids: [USER] })).toBe('tenant_id');
    expect(orgUsersBatchRequestProblem({ tenant_id: TENANT, user_ids: ['x'] })).toBe('user_ids');
    expect(orgUsersBatchRequestProblem({ tenant_id: TENANT, user_ids: [USER], more: 1 })).toBe('more');
    expect(orgUsersBatchRequestProblem([])).toBe('body');
  });
});
