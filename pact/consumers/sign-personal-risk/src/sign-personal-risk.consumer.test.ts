import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  SIGN_PERSONAL_RISK_CLEAR_REVIEW_PATH,
  SIGN_PERSONAL_RISK_CLOSED_TENANTS_PATH,
  SIGN_PERSONAL_RISK_PHONE_HELD_PATH,
  SIGN_PERSONAL_RISK_REVIEW_STATES_PATH,
  SIGN_PERSONAL_RISK_SEED_PATH,
  SIGN_PERSONAL_RISK_STATE_PATH,
  SIGN_S2S_BODY_DIGEST_PARAM,
  SIGN_S2S_CALLER_PARAM,
  SIGN_S2S_KEY_ENV,
  SIGN_S2S_SIGNATURE_HEADER,
  SIGN_S2S_TIMESTAMP_HEADER,
  SignPersonalRiskHttpClient,
  buildSignS2sGet,
  buildSignS2sPost,
  signS2sBodyDigest,
  type SignS2sCaller,
} from '@aramo/identity-contracts';

const { regex, like, boolean, eachLike } = MatchersV3;

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5 (stream S4b) — Pact
// `sign-personal-risk`. The Personal risk state (TenantRiskState) is Sign's; the other services reach it
// through sign-service's signed aramo-sign-s2s-v1 contracts (@aramo/identity-contracts personal-risk.contract).
//
// Consumers:
//   platform-admin  GET  /internal/sign/personal-risk/state          (the operator console's account read)
//                   GET  /internal/sign/personal-risk/review-states  (the review queue)
//                   POST /internal/sign/personal-risk/clear-review   (one of the four audited actions)
//   org-service     POST /internal/sign/personal-risk/closed-tenants (the pilot cap's closed accounts)
//                   POST /internal/sign/personal-risk/phone-held     (the "phone already used" check)
//                   POST /internal/sign/personal-risk/seed           (the new Personal tenant's risk state)
// Provider: sign-service (SignPersonalRiskInternalController behind SignS2sRequestGuard; verified by
// pact/provider/src/verify-sign.ts, which re-signs each replayed request with its test key).

const SECRET = 'pact-test-sign-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';
const SHA_FORMAT = '^[0-9a-f]{64}$';
const ISO_FORMAT = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{3})?Z$';

// The tenants the provider state names (pact/provider/src/verify-sign.ts).
export const SIGN_PERSONAL_RISK_PACT_IDS = {
  review_tenant: '00000000-0000-7000-8000-05a100000001',
  closed_tenant: '00000000-0000-7000-8000-05a100000002',
  seed_tenant: '00000000-0000-7000-8000-05a100000003',
  operator: '00000000-0000-7000-8000-05a1000000aa',
  phone: '+15555550123',
} as const;
const IDS = SIGN_PERSONAL_RISK_PACT_IDS;
const STATE = 'Personal accounts with risk states exist';
const REQUEST_ID = '00000000-0000-7000-8000-05a1000000ff';

const PACT_DIR = resolve(__dirname, '../../../pacts');
const pacts: Record<SignS2sCaller, PactV4> = {
  org: new PactV4({ consumer: 'org-service', provider: 'sign-service', dir: PACT_DIR, logLevel: 'warn' }),
  platform: new PactV4({ consumer: 'platform-admin', provider: 'sign-service', dir: PACT_DIR, logLevel: 'warn' }),
};

function signedHeaders(headers: Record<string, string>, json: boolean) {
  return {
    [SIGN_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, headers[SIGN_S2S_TIMESTAMP_HEADER] ?? ''),
    [SIGN_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, headers[SIGN_S2S_SIGNATURE_HEADER] ?? ''),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

function client(caller: SignS2sCaller, mockUrl: string): SignPersonalRiskHttpClient {
  return new SignPersonalRiskHttpClient({ caller, env: { SIGN_SERVICE_URL: mockUrl, [SIGN_S2S_KEY_ENV[caller]]: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function postQuery(caller: SignS2sCaller, body: object) {
  return { [SIGN_S2S_CALLER_PARAM]: caller, [SIGN_S2S_BODY_DIGEST_PARAM]: regex(SHA_FORMAT, signS2sBodyDigest(body)) };
}

function postHeaders(caller: SignS2sCaller, path: string, body: object) {
  const signed = buildSignS2sPost({ baseUrl: 'http://sign-service:3003', path, body, caller, secret: SECRET, nowSec: nowSec() });
  return signedHeaders(signed.headers, true);
}

/** The wire risk state (phone number and step-up code columns never leave Sign). */
function riskState(tenant_id: string, state: string) {
  return {
    tenant_id,
    state,
    step_up_required: boolean(false),
    review_pending: boolean(state === 'review'),
    phone_verified_at: null,
    restricted_until: null,
    reason: like('pact review'),
    decided_by: null,
    step_up_cleared_by: null,
    review_clears_phone_step: boolean(false),
    created_at: regex(ISO_FORMAT, '2026-12-15T12:00:00.000Z'),
    updated_at: regex(ISO_FORMAT, '2026-12-15T12:00:00.000Z'),
  };
}

describe('platform-admin → sign personal risk', () => {
  it('state: the risk state of one Personal account', async () => {
    const query = { tenant_id: IDS.review_tenant };
    const signed = buildSignS2sGet({ baseUrl: 'http://sign-service:3003', path: SIGN_PERSONAL_RISK_STATE_PATH, query, caller: 'platform', secret: SECRET, nowSec: nowSec() });
    await pacts.platform
      .addInteraction()
      .given(STATE)
      .uponReceiving('a Personal risk state read from platform-admin')
      .withRequest('GET', SIGN_PERSONAL_RISK_STATE_PATH, (b) => {
        b.query({ [SIGN_S2S_CALLER_PARAM]: 'platform', ...query }).headers(signedHeaders(signed.headers, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody(riskState(IDS.review_tenant, 'review'));
      })
      .executeTest(async (mock) => {
        const out = await client('platform', mock.url).state(IDS.review_tenant, REQUEST_ID);
        expect(out?.tenant_id).toBe(IDS.review_tenant);
      });
  });

  it('review-states: the accounts held for review or restricted', async () => {
    const query = { limit: '200' };
    const signed = buildSignS2sGet({ baseUrl: 'http://sign-service:3003', path: SIGN_PERSONAL_RISK_REVIEW_STATES_PATH, query, caller: 'platform', secret: SECRET, nowSec: nowSec() });
    await pacts.platform
      .addInteraction()
      .given(STATE)
      .uponReceiving('a Personal review states read from platform-admin')
      .withRequest('GET', SIGN_PERSONAL_RISK_REVIEW_STATES_PATH, (b) => {
        b.query({ [SIGN_S2S_CALLER_PARAM]: 'platform', ...query }).headers(signedHeaders(signed.headers, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ items: eachLike(riskState(IDS.review_tenant, 'review')), phone_verification_available: boolean(false) });
      })
      .executeTest(async (mock) => {
        const out = await client('platform', mock.url).reviewStates(200, REQUEST_ID);
        expect(out.items.length).toBeGreaterThan(0);
      });
  });

  it('clear-review: the operator clears a held account', async () => {
    const request = { tenant_id: IDS.review_tenant, actor_id: IDS.operator, reason: 'pact clear' };
    await pacts.platform
      .addInteraction()
      .given(STATE)
      .uponReceiving('a Personal clear-review from platform-admin')
      .withRequest('POST', SIGN_PERSONAL_RISK_CLEAR_REVIEW_PATH, (b) => {
        b.query(postQuery('platform', request)).headers(postHeaders('platform', SIGN_PERSONAL_RISK_CLEAR_REVIEW_PATH, request)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ ...riskState(IDS.review_tenant, 'clear'), decided_by: IDS.operator, reason: like('pact clear') });
      })
      .executeTest(async (mock) => {
        const out = await client('platform', mock.url).clearReview(request, REQUEST_ID);
        expect(out.state).toBe('clear');
      });
  });
});

describe('org-service → sign personal risk', () => {
  it('closed-tenants: which of the named accounts are closed', async () => {
    const request = { tenant_ids: [IDS.review_tenant, IDS.closed_tenant] };
    await pacts.org
      .addInteraction()
      .given(STATE)
      .uponReceiving('a Personal closed tenants read from org-service')
      .withRequest('POST', SIGN_PERSONAL_RISK_CLOSED_TENANTS_PATH, (b) => {
        b.query(postQuery('org', request)).headers(postHeaders('org', SIGN_PERSONAL_RISK_CLOSED_TENANTS_PATH, request)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenant_ids: [IDS.closed_tenant] });
      })
      .executeTest(async (mock) => {
        const out = await client('org', mock.url).closedTenants(request.tenant_ids, REQUEST_ID);
        expect(out).toEqual([IDS.closed_tenant]);
      });
  });

  it('phone-held: whether another account already holds the phone', async () => {
    const request = { phone_e164: IDS.phone, except_tenant_id: null };
    await pacts.org
      .addInteraction()
      .given(STATE)
      .uponReceiving('a Personal phone check from org-service')
      .withRequest('POST', SIGN_PERSONAL_RISK_PHONE_HELD_PATH, (b) => {
        b.query(postQuery('org', request)).headers(postHeaders('org', SIGN_PERSONAL_RISK_PHONE_HELD_PATH, request)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ held: boolean(true) });
      })
      .executeTest(async (mock) => {
        const out = await client('org', mock.url).phoneHeld(request, REQUEST_ID);
        expect(typeof out).toBe('boolean');
      });
  });

  it('seed: the new Personal tenant risk state', async () => {
    const request = {
      tenant_id: IDS.seed_tenant,
      state: 'clear' as const,
      step_up_required: false,
      phone_e164: null,
      phone_verified_at: null,
      reason: null,
      now: '2026-12-15T12:00:00.000Z',
    };
    await pacts.org
      .addInteraction()
      .given(STATE)
      .uponReceiving('a Personal risk state seed from org-service')
      .withRequest('POST', SIGN_PERSONAL_RISK_SEED_PATH, (b) => {
        b.query(postQuery('org', request)).headers(postHeaders('org', SIGN_PERSONAL_RISK_SEED_PATH, request)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenant_id: IDS.seed_tenant });
      })
      .executeTest(async (mock) => {
        await client('org', mock.url).seed(request, REQUEST_ID);
      });
  });
});
