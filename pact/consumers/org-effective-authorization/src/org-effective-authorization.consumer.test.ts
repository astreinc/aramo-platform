import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_EFFECTIVE_AUTHORIZATION_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  OrgEffectiveAuthorizationHttpClient,
  buildOrgEffectiveAuthorizationRequest,
  orgS2sBodyDigest,
  type OrgEffectiveAuthorizationRequestV1,
  type OrgS2sProductCaller,
} from '@aramo/org-connections';

const { regex, eachLike } = MatchersV3;

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — Pact `org-effective-authorization`.
// Every service other than org-service resolves a principal's effective scopes through org-service's
// one authorization endpoint instead of reading the identity schema itself.
//
// Consumers: auth-service  (apps/auth-service JwtAuthGuard and /session through
//                           OrgEffectiveAuthorizationHttpClient, caller `auth` — a token's revision);
//                           its interactions are auth-service-aramo-org-service.json.
//            sign-service  (apps/sign-service delegated-grant refresh, caller `sign` —
//                           token_authz_version null: the CURRENT revision, typed divergence
//                           D7B-S1-DV-1); its interaction joins sign-service-aramo-org-service.json.
// Provider:  aramo-org-service (apps/org-service OrgEffectiveAuthorizationController behind
//                           OrgS2sRequestGuard; verified by pact/provider/src/verify-org.ts).
//
// The request is the exact one the client issues (buildOrgEffectiveAuthorizationRequest — the builder
// OrgEffectiveAuthorizationHttpClient uses; each test drives the client itself): POST, the JSON body
// bound by the signed body_sha256 query (deterministic for the fixed body), aramo-org-s2s-v2 caller
// (pinned) + timestamp + signature headers. The signature is dynamic, so the contract pins the header
// FORMAT; the provider re-signs the replayed request with its test key against the STRICT production
// guard (sign-org-token / sign-org-branding precedent). This consumer imports only the pure
// @aramo/org-connections contract (the pact:consumer job runs no prisma generate).

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';

// The tenant and principals the provider states seed (pact/provider/src/verify-org.ts).
export const ORG_AUTHORIZATION_PACT_IDS = {
  tenant: '11111111-1111-7111-8111-111111111111',
  holder: '00000000-0000-7000-8000-0a2e00000001',
  moved: '00000000-0000-7000-8000-0a2e00000002',
  unrecorded: '00000000-0000-7000-8000-0a2e00000003',
} as const;

const PACT_DIR = resolve(__dirname, '../../../pacts');
const authService = new PactV4({ consumer: 'auth-service', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' });
const signService = new PactV4({ consumer: 'sign-service', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' });

function interactionRequest(caller: OrgS2sProductCaller, body: OrgEffectiveAuthorizationRequestV1) {
  const signed = buildOrgEffectiveAuthorizationRequest({ baseUrl: 'http://org-service:3005', request: body, caller, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  return {
    digest: orgS2sBodyDigest(body),
    headers: {
      [ORG_S2S_CALLER_HEADER]: caller,
      [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, signed.headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
      [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, signed.headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
      'content-type': 'application/json',
      accept: 'application/json',
    },
  };
}

function client(caller: OrgS2sProductCaller, keyEnv: string, mockUrl: string): OrgEffectiveAuthorizationHttpClient {
  return new OrgEffectiveAuthorizationHttpClient({ caller, portalScopes: [], env: { ORG_SERVICE_URL: mockUrl, [keyEnv]: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
}

function recruiterRequest(principal: string): OrgEffectiveAuthorizationRequestV1 & { token_authz_version: number } {
  return { tenant_id: ORG_AUTHORIZATION_PACT_IDS.tenant, principal_id: principal, consumer_type: 'recruiter', actor_kind: 'user', token_authz_version: 1 };
}

describe('auth-service → POST /internal/org/authorization/effective', () => {
  it('a token at the current revision resolves to the held recruiter scopes', async () => {
    const body = recruiterRequest(ORG_AUTHORIZATION_PACT_IDS.holder);
    const r = interactionRequest('auth', body);
    await authService
      .addInteraction()
      .given('a tenant user holds a role with a recruiter scope')
      .uponReceiving('an effective-authorization request from auth-service (current revision)')
      .withRequest('POST', ORG_EFFECTIVE_AUTHORIZATION_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: r.digest }).headers(r.headers).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ status: 'ok', scopes: eachLike('requisition:read') });
      })
      .executeTest(async (mock) => {
        const out = await client('auth', 'ORG_S2S_KEY_AUTH', mock.url).resolve(body);
        expect(out.status).toBe('ok');
        expect(out.status === 'ok' ? out.scopes : []).toContain('requisition:read');
      });
  });

  it('a token minted before the revision moved on is stale', async () => {
    const body = recruiterRequest(ORG_AUTHORIZATION_PACT_IDS.moved);
    const r = interactionRequest('auth', body);
    await authService
      .addInteraction()
      .given('a tenant user whose authorization revision moved on')
      .uponReceiving('an effective-authorization request from auth-service (old revision)')
      .withRequest('POST', ORG_EFFECTIVE_AUTHORIZATION_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: r.digest }).headers(r.headers).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ status: 'stale' });
      })
      .executeTest(async (mock) => {
        expect(await client('auth', 'ORG_S2S_KEY_AUTH', mock.url).resolve(body)).toEqual({ status: 'stale' });
      });
  });
});

describe('sign-service → POST /internal/org/authorization/effective (no token: the current revision)', () => {
  it('a principal with no role and a tenant without Sign resolves to no Sign scopes', async () => {
    const body: OrgEffectiveAuthorizationRequestV1 = {
      tenant_id: ORG_AUTHORIZATION_PACT_IDS.tenant,
      principal_id: ORG_AUTHORIZATION_PACT_IDS.unrecorded,
      consumer_type: 'sign',
      actor_kind: 'user',
      token_authz_version: null,
    };
    const r = interactionRequest('sign', body);
    await signService
      .addInteraction()
      .given('no authorization is on record for the principal')
      .uponReceiving('a current-revision authorization request from sign-service')
      .withRequest('POST', ORG_EFFECTIVE_AUTHORIZATION_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: r.digest }).headers(r.headers).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ status: 'ok', scopes: [] });
      })
      .executeTest(async (mock) => {
        const out = await client('sign', 'ORG_S2S_KEY_SIGN', mock.url).resolveCurrent({
          tenant_id: body.tenant_id,
          principal_id: body.principal_id,
          consumer_type: 'sign',
          actor_kind: 'user',
        });
        expect(out).toEqual({ status: 'ok', scopes: [] });
      });
  });
});
