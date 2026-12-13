import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';

const { like } = MatchersV3;

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-8 — the public Sign API as an outside
// application uses it (consumer: sign-public-api; provider: sign-service). The provider seeds
// the same live grant and client as the aramo-core contract; what is pinned here is the
// public shape: the envelope list page and token revocation (RFC 7009).

const provider = new PactV4({
  consumer: 'sign-public-api',
  provider: 'sign-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

// MUST match pact/provider/src/verify-sign.ts (ATS API-transport fixtures).
const USER_GRANT = 'sgt_pact_ats_user_grant_0123456789abcdefghij';
const CLIENT_ID = 'sgc_pact_ats';
const CLIENT_SECRET = 'sgs_pact_ats_secret_0123456789abcdefghijklmnop';

describe('sign-public-api → Sign API', () => {
  it('lists the integration’s envelopes (one page, with a cursor)', async () => {
    await provider
      .addInteraction()
      .given('an ATS user grant is live')
      .uponReceiving('a public API envelope list request')
      .withRequest('GET', '/v1/sign/api/envelopes', (b) => b.query({ limit: '10' }).headers({ Authorization: `Bearer ${USER_GRANT}` }))
      .willRespondWith(200, (b) => b.jsonBody({ items: like([]), next_cursor: null }))
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/api/envelopes?limit=10`, { headers: { Authorization: `Bearer ${USER_GRANT}` } });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: unknown[]; next_cursor: string | null };
        expect(Array.isArray(body.items)).toBe(true);
      });
  });

  it('revokes a token (always 200 for an authenticated client)', async () => {
    await provider
      .addInteraction()
      .given('the ATS Sign client is registered')
      .uponReceiving('a public API token revocation')
      .withRequest('POST', '/v1/sign/oauth/revoke', (b) => b.headers({ 'Content-Type': 'application/json' }).jsonBody({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, token: 'sgr_unknown_refresh_token_0123456789' }))
      .willRespondWith(200, (b) => b.jsonBody({}))
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/oauth/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, token: 'sgr_unknown_refresh_token_0123456789' }),
        });
        expect(res.status).toBe(200);
      });
  });
});
