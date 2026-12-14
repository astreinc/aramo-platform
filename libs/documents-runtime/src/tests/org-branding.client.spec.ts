import { ORG_S2S_SIGNATURE_HEADER, ORG_S2S_TIMESTAMP_HEADER, ORG_TENANT_BRANDING_PATH, verifyOrgServiceRequest } from '@aramo/org-connections';
import { describe, expect, it, vi } from 'vitest';

import { OrgBrandingHttpClient, type OrgBrandingFetch } from '../lib/org-branding.client';

// Documents-Service Amendment A1 (LOCKED) A1-3 — the one client of org-service's organization-
// branding contract: signed with aramo-org-s2s-v1 for exactly the tenant asked, 404 ⇒ null (no
// organization on record, as the in-process read answered), and FAIL CLOSED (503
// ORG_SERVICE_UNAVAILABLE) when unconfigured, unreachable, refused or malformed.

const SECRET = 'org-branding-client-secret';
const T = '01900000-0000-7000-8000-0000000000c1';
const BODY = {
  tenant_id: T,
  name: 'Astre',
  kind: 'BUSINESS',
  display_name: 'Astre Consulting',
  legal_name: 'Astre Consulting Services Inc.',
  logo_url: null,
  address_line1: null,
  address_line2: null,
  city: null,
  state_province: null,
  postal_code: null,
  country_code: null,
  owner_display_name: 'Jane Doe',
};

function client(answer: () => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>, env: Record<string, string | undefined> = { ORG_S2S_SIGNING_SECRET: SECRET }) {
  const fetchFn = vi.fn<OrgBrandingFetch>(async () => answer());
  return { c: new OrgBrandingHttpClient(fetchFn, env as NodeJS.ProcessEnv), fetchFn };
}

const ok = (body: unknown) => async () => ({ ok: true, status: 200, json: async () => body });

describe('OrgBrandingHttpClient', () => {
  it('GETs the branding path for the tenant at ORG_SERVICE_URL (default org-service:3005), signed aramo-org-s2s-v1', async () => {
    const { c, fetchFn } = client(ok(BODY));
    expect(await c.read(T, 'r')).toEqual(BODY);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    const u = new URL(String(url));
    expect(`${u.origin}${u.pathname}`).toBe(`http://org-service:3005${ORG_TENANT_BRANDING_PATH}`);
    expect(u.searchParams.get('tenant_id')).toBe(T);
    const verdict = verifyOrgServiceRequest({
      method: 'GET',
      path: u.pathname,
      rawQuery: u.search,
      timestampHeader: init?.headers[ORG_S2S_TIMESTAMP_HEADER],
      signatureHeader: init?.headers[ORG_S2S_SIGNATURE_HEADER],
      secret: SECRET,
      nowSec: Math.floor(Date.now() / 1000),
    });
    expect(verdict).toEqual({ ok: true });

    const other = client(ok(BODY), { ORG_S2S_SIGNING_SECRET: SECRET, ORG_SERVICE_URL: 'http://org.internal:9/' });
    await other.c.read(T);
    expect(String(other.fetchFn.mock.calls[0]?.[0])).toBe(`http://org.internal:9${ORG_TENANT_BRANDING_PATH}?tenant_id=${T}`);
  });

  it('404 ⇒ null (no organization on record)', async () => {
    const { c } = client(async () => ({ ok: false, status: 404, json: async () => ({}) }));
    expect(await c.read(T)).toBeNull();
  });

  it('fails closed: unconfigured (no request), unreachable, non-2xx, malformed, another tenant', async () => {
    const unconfigured = client(ok(BODY), {});
    await expect(unconfigured.c.read(T, 'r')).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE', statusCode: 503, context: { details: { reason: 'not_configured' } } });
    expect(unconfigured.fetchFn).not.toHaveBeenCalled();
    await expect(client(() => Promise.reject(new Error('ECONNREFUSED'))).c.read(T)).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE', context: { details: { reason: 'org_unreachable' } } });
    await expect(client(async () => ({ ok: false, status: 503, json: async () => ({}) })).c.read(T)).rejects.toMatchObject({ context: { details: { reason: 'org_unreachable' } } });
    await expect(client(async () => ({ ok: false, status: 401, json: async () => ({}) })).c.read(T)).rejects.toMatchObject({ context: { details: { reason: 'org_unreachable' } } });
    await expect(client(ok({ ...BODY, kind: 7 })).c.read(T)).rejects.toMatchObject({ context: { details: { reason: 'org_malformed' } } });
    await expect(client(ok({ ...BODY, tenant_id: '01900000-0000-7000-8000-0000000000c2' })).c.read(T)).rejects.toMatchObject({ context: { details: { reason: 'org_malformed' } } });
  });
});
