import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_TENANT_BRANDING_PATH,
  buildOrgTenantBrandingRequest,
  isOrgTenantBrandingV1,
} from '@aramo/org-connections';

const { regex, like } = MatchersV3;

// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-5 — Pact `sign-org-branding`.
// Aramo Sign reads organization details for its templates (organization values, the letterhead name,
// the logo flag and the Personal workspace label from the owner name) through the A1-3
// organization-branding contract, never from identity tables.
//
// Consumer:  sign-service       (apps/sign-service SignTemplateFillService through OrgBrandingHttpClient
//                                (@aramo/template-fill) → GET /internal/org/tenants/branding?tenant_id=…;
//                                it reads the branding fields as stored, a 404 as "no organization on
//                                record", and FAILS CLOSED on anything else). Its interactions join
//                                sign-service-aramo-org-service.json (with sign-org-token).
// Provider:  aramo-org-service  (apps/org-service OrgTenantBrandingController behind
//                                OrgS2sRequestGuard; verified by pact/provider/src/verify-org.ts).
//
// The request is the exact one the client issues (buildOrgTenantBrandingRequest — the same builder
// OrgBrandingHttpClient uses): GET with the tenant_id query, aramo-org-s2s-v1 timestamp + signature
// headers and an accept header. The signature is dynamic, so the contract pins the header FORMAT;
// the provider re-signs the replayed request with its test secret against the STRICT production
// guard (sign-org-token / org-ats-settings precedent). This consumer imports only the pure
// @aramo/org-connections contract (the pact:consumer job runs no prisma generate).

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';

// The tenants the provider states seed (pact/provider/src/verify-org.ts).
const TENANT_WITH_BRANDING = '11111111-1111-7111-8111-111111111111';
const TENANT_UNKNOWN = '33333333-3333-7333-8333-333333333303';

const provider = new PactV4({
  consumer: 'sign-service',
  provider: 'aramo-org-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

function headers(tenantId: string) {
  const signed = buildOrgTenantBrandingRequest({ baseUrl: 'http://org-service:3005', tenant_id: tenantId, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  return {
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, signed.headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, signed.headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    accept: 'application/json',
  };
}

async function read(mockUrl: string, tenantId: string): Promise<{ status: number; body: unknown }> {
  const req = buildOrgTenantBrandingRequest({ baseUrl: mockUrl, tenant_id: tenantId, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  const res = await fetch(req.url, { method: req.method, headers: req.headers });
  return { status: res.status, body: await res.json() };
}

describe('sign-service → GET /internal/org/tenants/branding', () => {
  it('an organization on record: its branding fields as stored and the owner display name', async () => {
    await provider
      .addInteraction()
      .given('an organization with branding and an owner exists')
      .uponReceiving('an organization-branding read from Aramo Sign')
      .withRequest('GET', ORG_TENANT_BRANDING_PATH, (b) => {
        b.query({ tenant_id: TENANT_WITH_BRANDING }).headers(headers(TENANT_WITH_BRANDING));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          tenant_id: TENANT_WITH_BRANDING,
          name: like('Astre Consulting'),
          kind: regex('^(BUSINESS|PERSONAL)$', 'BUSINESS'),
          display_name: like('Astre'),
          legal_name: like('Astre Consulting Services Inc.'),
          logo_url: like('https://cdn.astre.example/logo.png'),
          address_line1: like('1 Main St'),
          address_line2: null,
          city: like('Iselin'),
          state_province: like('NJ'),
          postal_code: like('08830'),
          country_code: like('US'),
          owner_display_name: like('Ada Lovelace'),
        });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url, TENANT_WITH_BRANDING);
        expect(status).toBe(200);
        expect(isOrgTenantBrandingV1(body)).toBe(true);
      });
  });

  it('no organization on record for the tenant → 404 NOT_FOUND tenant_not_found', async () => {
    await provider
      .addInteraction()
      .given('no organization exists for the tenant')
      .uponReceiving('an organization-branding read from Aramo Sign for an unknown tenant')
      .withRequest('GET', ORG_TENANT_BRANDING_PATH, (b) => {
        b.query({ tenant_id: TENANT_UNKNOWN }).headers(headers(TENANT_UNKNOWN));
      })
      .willRespondWith(404, (b) => {
        b.jsonBody({ error: { code: 'NOT_FOUND', message: like('No organization is on record for this tenant'), request_id: like('req-1'), details: { reason: 'tenant_not_found' } } });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url, TENANT_UNKNOWN);
        expect(status).toBe(404);
        expect((body as { error: { details: { reason: string } } }).error.details.reason).toBe('tenant_not_found');
      });
  });
});
