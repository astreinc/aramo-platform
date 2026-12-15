import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_TENANT_LEGAL_HOLDS_PATH,
  ORG_USERS_LIFECYCLE_PATH,
  OrgSignRetentionDirectoryHttpClient,
  buildOrgDirectoryGet,
  buildOrgUsersLifecycleRequest,
  orgS2sBodyDigest,
  type OrgUsersLifecycleRequestV1,
} from '@aramo/org-connections';

const { regex, eachLike } = MatchersV3;

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — Pact `org-sign-retention`. Sign's
// batch jobs (retention purge, convenience-data retention, talent-erasure hold check) read the tenants under
// legal hold and the (tenant, user) lifecycle at an instant from org-service instead of the identity schema.
//
// Consumer: sign-service (joins its existing aramo-org-service pact file). Provider: aramo-org-service
// (apps/org-service sign-retention controllers behind OrgS2sRequestGuard; verified by
// pact/provider/src/verify-org.ts). Each test drives OrgSignRetentionDirectoryHttpClient itself; the signature
// is dynamic, so the contract pins the header FORMAT and the provider re-signs the replayed request with its
// test key (sign-org-token precedent). Imports only the pure @aramo/org-connections contract.

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';
const UUID_FORMAT = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

// The tenant and member the provider state seeds (pact/provider/src/verify-org.ts).
const IDS = {
  tenant: '11111111-1111-7111-8111-111111111111',
  member: '00000000-0000-7000-8000-05e700000001',
} as const;
const STATE = 'a tenant under legal hold with a deactivated member exists';
const AS_OF = new Date('2026-06-01T00:00:00.000Z');

const PACT_DIR = resolve(__dirname, '../../../pacts');
const pact = new PactV4({ consumer: 'sign-service', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' });

function signedHeaders(headers: Record<string, string>, json: boolean) {
  return {
    [ORG_S2S_CALLER_HEADER]: 'sign',
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

function client(mockUrl: string): OrgSignRetentionDirectoryHttpClient {
  return new OrgSignRetentionDirectoryHttpClient({ env: { ORG_SERVICE_URL: mockUrl, ORG_S2S_KEY_SIGN: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
}

describe('sign-service → org Sign batch-job reads (R-6)', () => {
  it('tenants/legal-holds: the held tenants the sweeps exclude', async () => {
    const signed = buildOrgDirectoryGet({ baseUrl: 'http://org-service:3005', path: ORG_TENANT_LEGAL_HOLDS_PATH, query: {}, caller: 'sign', secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
    await pact
      .addInteraction()
      .given(STATE)
      .uponReceiving('a legal-holds read from sign-service')
      .withRequest('GET', ORG_TENANT_LEGAL_HOLDS_PATH, (b) => {
        b.headers(signedHeaders(signed.headers, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenant_ids: eachLike(regex(UUID_FORMAT, IDS.tenant)) });
      })
      .executeTest(async (mock) => {
        expect(await client(mock.url).tenantsUnderLegalHold()).toContain(IDS.tenant);
      });
  });

  it('users/lifecycle: the E-1 triggers of an owner at the grace cutoff', async () => {
    const request: OrgUsersLifecycleRequestV1 = { as_of: AS_OF.toISOString(), pairs: [{ tenant_id: IDS.tenant, user_id: IDS.member }] };
    const signed = buildOrgUsersLifecycleRequest({ baseUrl: 'http://org-service:3005', request, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
    await pact
      .addInteraction()
      .given(STATE)
      .uponReceiving('a users lifecycle read from sign-service')
      .withRequest('POST', ORG_USERS_LIFECYCLE_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(request) }).headers(signedHeaders(signed.headers, true)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        // The seeded member's account and membership were deactivated on 2026-01-01; the tenant is not closed.
        b.jsonBody({
          as_of: request.as_of,
          items: [{ tenant_id: IDS.tenant, user_id: IDS.member, tenant_closed: false, membership_inactive: true, user_inactive: true }],
        });
      })
      .executeTest(async (mock) => {
        const out = await client(mock.url).usersLifecycle({ as_of: AS_OF, pairs: request.pairs });
        expect(out).toEqual([{ tenant_id: IDS.tenant, user_id: IDS.member, tenant_closed: false, membership_inactive: true, user_inactive: true }]);
      });
  });
});
