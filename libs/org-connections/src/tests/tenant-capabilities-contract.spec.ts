import { describe, expect, it } from 'vitest';

import {
  ORG_TENANT_CAPABILITIES_PATH,
  OrgTenantCapabilitiesHttpClient,
  OrgTenantCapabilitiesUnavailableError,
  isOrgTenantCapabilitiesV1,
  type OrgTenantCapabilitiesFetch,
} from '../lib/tenant-capabilities-contract.js';
import { ORG_S2S_CALLER_HEADER, ORG_S2S_KEY_ENV } from '../index.js';
import { orgS2sRouteCallers } from '../lib/org-s2s-routes.js';

// D-7(b) R-3 + D-4 — PO ruling 2026-12-15: tenants/capabilities (caller sign ONLY), the Sign API token plan check.

const T = '01900000-0000-7000-8000-0000000cab11';
const env = { ORG_SERVICE_URL: 'http://org:1', [ORG_S2S_KEY_ENV.sign]: 'k' } as NodeJS.ProcessEnv;

function answer(body: unknown, status = 200, seen?: { url?: string; headers?: Record<string, string> }): OrgTenantCapabilitiesFetch {
  return async (url, init) => {
    if (seen !== undefined) {
      seen.url = url;
      seen.headers = init.headers;
    }
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
}

describe('tenants/capabilities', () => {
  it('is a sign-only route', () => {
    expect(orgS2sRouteCallers(ORG_TENANT_CAPABILITIES_PATH)).toEqual(['sign']);
  });

  it('the answer shape: exact keys, known-format capability strings', () => {
    expect(isOrgTenantCapabilitiesV1({ tenant_id: T, capabilities: ['core', 'sign'] })).toBe(true);
    expect(isOrgTenantCapabilitiesV1({ tenant_id: T, capabilities: [] })).toBe(true);
    expect(isOrgTenantCapabilitiesV1({ tenant_id: T, capabilities: ['Sign'] })).toBe(false);
    expect(isOrgTenantCapabilitiesV1({ tenant_id: T, capabilities: ['sign'], extra: 1 })).toBe(false);
    expect(isOrgTenantCapabilitiesV1({ tenant_id: T })).toBe(false);
  });

  it('a signed GET as sign, tenant_id in the query; the capabilities as a set', async () => {
    const seen: { url?: string; headers?: Record<string, string> } = {};
    const caps = await new OrgTenantCapabilitiesHttpClient({ env, fetchFn: answer({ tenant_id: T, capabilities: ['core', 'sign'] }, 200, seen) }).capabilities(T);
    expect([...caps]).toEqual(['core', 'sign']);
    expect(seen.url).toBe(`http://org:1${ORG_TENANT_CAPABILITIES_PATH}?tenant_id=${T}`);
    expect(seen.headers?.[ORG_S2S_CALLER_HEADER]).toBe('sign');
  });

  it('fails closed: no key, non-2xx, malformed, another tenant, transport error', async () => {
    await expect(new OrgTenantCapabilitiesHttpClient({ env: {} as NodeJS.ProcessEnv, fetchFn: answer({}) }).capabilities(T)).rejects.toMatchObject({ reason: 'not_configured' });
    await expect(new OrgTenantCapabilitiesHttpClient({ env, fetchFn: answer({}, 503) }).capabilities(T)).rejects.toBeInstanceOf(OrgTenantCapabilitiesUnavailableError);
    await expect(new OrgTenantCapabilitiesHttpClient({ env, fetchFn: answer({ tenant_id: T, capabilities: 'sign' }) }).capabilities(T)).rejects.toMatchObject({ reason: 'org_malformed' });
    await expect(new OrgTenantCapabilitiesHttpClient({ env, fetchFn: answer({ tenant_id: '01900000-0000-7000-8000-0000000cab12', capabilities: ['sign'] }) }).capabilities(T)).rejects.toMatchObject({ reason: 'org_malformed' });
    const down: OrgTenantCapabilitiesFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    await expect(new OrgTenantCapabilitiesHttpClient({ env, fetchFn: down }).capabilities(T)).rejects.toMatchObject({ reason: 'org_unreachable' });
  });

  it('the caller maps a failure to its own error', async () => {
    const mine = new Error('mine');
    await expect(new OrgTenantCapabilitiesHttpClient({ env, fetchFn: answer({}, 500), unavailable: () => mine }).capabilities(T)).rejects.toBe(mine);
  });
});
