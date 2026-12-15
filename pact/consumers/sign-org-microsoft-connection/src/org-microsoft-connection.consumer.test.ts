import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_MICROSOFT_CONNECTION_PATH,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  buildOrgMicrosoftConnectionRequest,
  isOrgMicrosoftConnectionV1,
} from '@aramo/org-connections';

const { regex, like } = MatchersV3;

// Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-2 — Pact
// `sign-org-microsoft-connection`.
//
// Consumer:  sign-service       (apps/sign-service OrgMicrosoftConnectionClient, bound to
//                                ORG_MICROSOFT_READER_V1 → GET /internal/org/microsoft/connection;
//                                it reads the OrgMicrosoftConnectionV1 shape, and 404 not_connected
//                                as "no connection").
// Provider:  aramo-org-service  (apps/org-service OrgMicrosoftInternalConnectionController behind
//                                OrgS2sRequestGuard; verified by pact/provider/src/verify-org.ts).
//
// The request is the exact one the client issues (buildOrgMicrosoftConnectionRequest): GET with the
// tenant_id query, aramo-org-s2s-v2 caller `sign` (pinned) + timestamp + signature headers. The
// signature is dynamic, so the contract pins the header FORMAT; the provider re-signs the replayed
// request with its test key for the declared caller against the STRICT production guard
// (sign-org-token precedent). Writes into sign-service-aramo-org-service.json (with sign-org-token
// and sign-org-branding).

const SECRET = 'pact-test-org-s2s-key-sign';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';
const ISO = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{3})?Z$';
const MS_TENANT = '72f988bf-86f1-41af-91ab-2d7cd011db47';

// The tenants the provider states seed (verify-org.ts SOC_* constants).
export const SIGN_ORG_CONNECTION_TENANTS = {
  connectedWithSites: '22222222-2222-7222-8222-222222222211',
  signOff: '22222222-2222-7222-8222-222222222202',
  revoked: '22222222-2222-7222-8222-222222222214',
  none: '22222222-2222-7222-8222-222222222203',
} as const;

const provider = new PactV4({
  consumer: 'sign-service',
  provider: 'aramo-org-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

function headers(tenantId: string) {
  const signed = buildOrgMicrosoftConnectionRequest({ baseUrl: 'http://org-service:3005', tenant_id: tenantId, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  return {
    [ORG_S2S_CALLER_HEADER]: 'sign',
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, signed.headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, signed.headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    accept: 'application/json',
  };
}

async function read(mockUrl: string, tenantId: string): Promise<{ status: number; body: unknown }> {
  const req = buildOrgMicrosoftConnectionRequest({ baseUrl: mockUrl, tenant_id: tenantId, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  const res = await fetch(req.url, { method: req.method, headers: req.headers });
  return { status: res.status, body: await res.json() };
}

function site(siteId: string, url: string, name: string) {
  return {
    site_id: like(siteId),
    site_url: like(url),
    display_name: like(name),
    granted: true,
    granted_at: regex(ISO, '2026-12-14T10:00:00.000Z'),
    revoked_at: null,
  };
}

describe('sign-service → GET /internal/org/microsoft/connection (A2-2)', () => {
  it('connected with two granted SharePoint sites → the v1 connection', async () => {
    const t = SIGN_ORG_CONNECTION_TENANTS.connectedWithSites;
    await provider
      .addInteraction()
      .given('an organization has a connected Microsoft 365 with two granted SharePoint sites')
      .uponReceiving('a Microsoft connection read from sign-service (connected, two granted sites)')
      .withRequest('GET', ORG_MICROSOFT_CONNECTION_PATH, (b) => {
        b.query({ tenant_id: t }).headers(headers(t));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          status: 'CONNECTED',
          ms_tenant_id: MS_TENANT,
          sign_enabled: true,
          ats_enabled: false,
          sites: [
            site('contoso.sharepoint.com,11111111-1111-4111-8111-111111111111,22222222-2222-4222-8222-222222222222', 'https://contoso.sharepoint.com/sites/legal', 'Legal'),
            site('contoso.sharepoint.com,33333333-3333-4333-8333-333333333333,44444444-4444-4444-8444-444444444444', 'https://contoso.sharepoint.com/sites/hr', 'HR'),
          ],
        });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url, t);
        expect(status).toBe(200);
        expect(isOrgMicrosoftConnectionV1(body)).toBe(true);
        expect((body as { sites: unknown[] }).sites).toHaveLength(2);
      });
  });

  it('connected with Sign not enabled → the connection with sign_enabled false', async () => {
    const t = SIGN_ORG_CONNECTION_TENANTS.signOff;
    await provider
      .addInteraction()
      .given('an organization has a connected Microsoft 365 with Sign not enabled')
      .uponReceiving('a Microsoft connection read from sign-service (Sign not enabled)')
      .withRequest('GET', ORG_MICROSOFT_CONNECTION_PATH, (b) => {
        b.query({ tenant_id: t }).headers(headers(t));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ status: 'CONNECTED', ms_tenant_id: MS_TENANT, sign_enabled: false, ats_enabled: false, sites: [] });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url, t);
        expect(status).toBe(200);
        expect(isOrgMicrosoftConnectionV1(body)).toBe(true);
        expect((body as { sign_enabled: boolean }).sign_enabled).toBe(false);
      });
  });

  it('a revoked connection → status REVOKED', async () => {
    const t = SIGN_ORG_CONNECTION_TENANTS.revoked;
    await provider
      .addInteraction()
      .given('an organization has a revoked Microsoft 365 connection')
      .uponReceiving('a Microsoft connection read from sign-service (revoked)')
      .withRequest('GET', ORG_MICROSOFT_CONNECTION_PATH, (b) => {
        b.query({ tenant_id: t }).headers(headers(t));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ status: 'REVOKED', ms_tenant_id: MS_TENANT, sign_enabled: true, ats_enabled: false, sites: [] });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url, t);
        expect(status).toBe(200);
        expect(isOrgMicrosoftConnectionV1(body)).toBe(true);
        expect((body as { status: string }).status).toBe('REVOKED');
      });
  });

  it('no connection → 404 NOT_FOUND not_connected (the client reads null)', async () => {
    const t = SIGN_ORG_CONNECTION_TENANTS.none;
    await provider
      .addInteraction()
      .given('an organization has no Microsoft 365 connection')
      .uponReceiving('a Microsoft connection read from sign-service (not connected)')
      .withRequest('GET', ORG_MICROSOFT_CONNECTION_PATH, (b) => {
        b.query({ tenant_id: t }).headers(headers(t));
      })
      .willRespondWith(404, (b) => {
        b.jsonBody({ error: { code: 'NOT_FOUND', message: like('Microsoft 365 is not connected for this organization.'), request_id: like('req-1'), details: { reason: 'not_connected' } } });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url, t);
        expect(status).toBe(404);
        expect((body as { error: { details: { reason: string } } }).error.details.reason).toBe('not_connected');
      });
  });
});
