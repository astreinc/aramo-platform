import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_PLATFORM_TENANTS_BATCH_PATH,
  ORG_PLATFORM_TENANT_DETAIL_PATH,
  ORG_PLATFORM_USERS_BATCH_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  OrgPlatformConsoleHttpClient,
  buildOrgCommandRequest,
  buildOrgDirectoryGet,
  orgS2sBodyDigest,
  type OrgPlatformTenantsBatchRequestV1,
  type OrgPlatformUsersBatchRequestV1,
} from '@aramo/org-connections';

const { regex } = MatchersV3;

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-6 — Pact `org-platform-console`.
// The operator console (platform-admin) and its commercial control plane read organization data through
// org-service's operator-console contract (/internal/org/platform/*, caller `platform`; typed divergence PU-DV-1)
// instead of reading the identity schema.
//
// Consumer: platform-admin (joins its existing aramo-org-service pact file, with org-identity-reads and
// org-platform-commands). Provider: aramo-org-service (apps/org-service OrgPlatformConsoleController behind
// OrgS2sRequestGuard; verified by pact/provider/src/verify-org.ts, which registers the returned shapes).
//
// The signature is dynamic, so the contract pins the header FORMAT and the provider re-signs the replayed request
// with its test key (sign-org-token precedent); a POST body is exact (bound by the signed body_sha256).
// Imports only the pure @aramo/org-connections contract.

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';
const ISO = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$';
const STATUS = '^[A-Z_]+$';

// The tenant and owner the provider state seeds ('an organization with branding and an owner exists').
export const ORG_PLATFORM_CONSOLE_PACT_IDS = {
  tenant: '11111111-1111-7111-8111-111111111111',
  owner: '00000000-0000-7000-8000-0b0a00000001',
} as const;
const IDS = ORG_PLATFORM_CONSOLE_PACT_IDS;

const PACT_DIR = resolve(__dirname, '../../../pacts');
const pact = new PactV4({ consumer: 'platform-admin', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' });

function signedHeaders(headers: Record<string, string>, json: boolean) {
  return {
    [ORG_S2S_CALLER_HEADER]: 'platform',
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

function client(mockUrl: string): OrgPlatformConsoleHttpClient {
  return new OrgPlatformConsoleHttpClient({ env: { ORG_SERVICE_URL: mockUrl, ORG_S2S_KEY_PLATFORM: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
}

const nowSec = (): number => Math.floor(Date.now() / 1000);

describe('platform-admin → org operator-console read contracts (R-3)', () => {
  it('platform/tenants/detail: the operator opens a tenant', async () => {
    const signed = buildOrgDirectoryGet({ baseUrl: 'http://org-service:3005', path: ORG_PLATFORM_TENANT_DETAIL_PATH, query: { tenant_id: IDS.tenant }, caller: 'platform', secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given('an organization with branding and an owner exists')
      .uponReceiving('a tenant detail read from platform-admin')
      .withRequest('GET', ORG_PLATFORM_TENANT_DETAIL_PATH, (b) => {
        b.query({ tenant_id: IDS.tenant }).headers(signedHeaders(signed.headers, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          tenant: {
            id: IDS.tenant,
            name: 'Astre Consulting',
            is_active: true,
            created_at: regex(ISO, '2026-12-15T10:00:00.000Z'),
            updated_at: regex(ISO, '2026-12-15T10:00:00.000Z'),
            identity_provider: null,
            status: regex(STATUS, 'PROVISIONED'),
            kind: 'BUSINESS',
            slug: null,
          },
        });
      })
      .executeTest(async (mock) => {
        expect(await client(mock.url).tenantDetail({ tenant_id: IDS.tenant })).toMatchObject({ tenant: { id: IDS.tenant, name: 'Astre Consulting', kind: 'BUSINESS', slug: null } });
      });
  });

  it('platform/tenants/batch: the commercial control plane names its tenants', async () => {
    const request: OrgPlatformTenantsBatchRequestV1 = { tenant_ids: [IDS.tenant] };
    const signed = buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path: ORG_PLATFORM_TENANTS_BATCH_PATH, body: request, caller: 'platform', secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given('an organization with branding and an owner exists')
      .uponReceiving('a tenant batch read from platform-admin')
      .withRequest('POST', ORG_PLATFORM_TENANTS_BATCH_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(request) }).headers(signedHeaders(signed.headers, true)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenants: [{ tenant_id: IDS.tenant, name: 'Astre Consulting', display_name: 'Astre', slug: null, kind: 'BUSINESS', status: regex(STATUS, 'PROVISIONED') }] });
      })
      .executeTest(async (mock) => {
        expect(await client(mock.url).tenantsByIds([IDS.tenant])).toMatchObject([{ tenant_id: IDS.tenant, name: 'Astre Consulting', display_name: 'Astre' }]);
      });
  });

  it('platform/users/batch: the commercial control plane names its actors', async () => {
    const request: OrgPlatformUsersBatchRequestV1 = { user_ids: [IDS.owner] };
    const signed = buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path: ORG_PLATFORM_USERS_BATCH_PATH, body: request, caller: 'platform', secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given('an organization with branding and an owner exists')
      .uponReceiving('a user batch read from platform-admin')
      .withRequest('POST', ORG_PLATFORM_USERS_BATCH_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(request) }).headers(signedHeaders(signed.headers, true)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ users: [{ user_id: IDS.owner, email: 'ada.owner@astre.example', display_name: 'Ada Lovelace' }] });
      })
      .executeTest(async (mock) => {
        expect(await client(mock.url).usersByIds([IDS.owner])).toEqual([{ user_id: IDS.owner, email: 'ada.owner@astre.example', display_name: 'Ada Lovelace' }]);
      });
  });
});
