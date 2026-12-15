import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_MICROSOFT_TOKEN_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  buildOrgMicrosoftTokenRequest,
  isOrgMicrosoftTokenResponseV1,
  orgS2sBodyDigest,
} from '@aramo/org-connections';

const { regex, like } = MatchersV3;

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 / §3 — Pact `sign-org-token`.
//
// Consumer:  sign-service       (apps/sign-service OrgMicrosoftTokenClient →
//                                POST /internal/org/microsoft/token?body_sha256=…; it reads
//                                access_token / expires_at, and details.reason on a refusal).
// Provider:  aramo-org-service  (apps/org-service OrgMicrosoftInternalTokenController behind
//                                OrgS2sRequestGuard; verified by pact/provider/src/verify-org.ts).
//
// The request is the exact one the client issues: POST, JSON body { tenant_id, product: 'sign' },
// the body's canonical SHA-256 pinned in the signed body_sha256 query (deterministic for the fixed
// tenant), aramo-org-s2s-v2 caller (pinned: sign) + timestamp + signature headers. The signature is dynamic, so the
// contract pins the header FORMAT; the provider re-signs the replayed request with its test secret
// against the STRICT production guard (org-ats-settings / sign-source-consumer precedent).

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';
const ISO = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{3})?Z$';

export const SIGN_ORG_TOKEN_TENANTS = {
  connected: '22222222-2222-7222-8222-222222222201',
  signOff: '22222222-2222-7222-8222-222222222202',
  none: '22222222-2222-7222-8222-222222222203',
} as const;

const provider = new PactV4({
  consumer: 'sign-service',
  provider: 'aramo-org-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

function interactionRequest(tenantId: string) {
  const signed = buildOrgMicrosoftTokenRequest({ baseUrl: 'http://org-service:3005', tenant_id: tenantId, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  return {
    body: { tenant_id: tenantId, product: 'sign' as const },
    digest: orgS2sBodyDigest({ tenant_id: tenantId, product: 'sign' }),
    headers: {
      [ORG_S2S_CALLER_HEADER]: 'sign',
      [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, signed.headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
      [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, signed.headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
      'content-type': 'application/json',
    },
  };
}

async function ask(mockUrl: string, tenantId: string): Promise<{ status: number; body: unknown }> {
  const req = buildOrgMicrosoftTokenRequest({ baseUrl: mockUrl, tenant_id: tenantId, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
  return { status: res.status, body: await res.json() };
}

describe('sign-service → POST /internal/org/microsoft/token', () => {
  it('a connected organization with Sign enabled gets an app-only Graph token', async () => {
    const t = SIGN_ORG_TOKEN_TENANTS.connected;
    const r = interactionRequest(t);
    await provider
      .addInteraction()
      .given('an organization has a connected Microsoft 365 with Sign enabled')
      .uponReceiving('a SharePoint token request from sign-service (connected, Sign enabled)')
      .withRequest('POST', ORG_MICROSOFT_TOKEN_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: r.digest }).headers(r.headers).jsonBody(r.body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ access_token: like('eyJ0eXAiOiJKV1QifQ.pact.token'), expires_at: regex(ISO, '2026-12-14T11:00:00.000Z') });
      })
      .executeTest(async (mock) => {
        const { status, body } = await ask(mock.url, t);
        expect(status).toBe(200);
        expect(isOrgMicrosoftTokenResponseV1(body)).toBe(true);
      });
  });

  it('Sign not enabled for the connection → 409 ORG_MICROSOFT_CONFLICT product_not_enabled', async () => {
    const t = SIGN_ORG_TOKEN_TENANTS.signOff;
    const r = interactionRequest(t);
    await provider
      .addInteraction()
      .given('an organization has a connected Microsoft 365 with Sign not enabled')
      .uponReceiving('a SharePoint token request from sign-service (Sign not enabled)')
      .withRequest('POST', ORG_MICROSOFT_TOKEN_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: r.digest }).headers(r.headers).jsonBody(r.body);
      })
      .willRespondWith(409, (b) => {
        b.jsonBody({ error: { code: 'ORG_MICROSOFT_CONFLICT', message: like('Aramo Sign may not use this Microsoft 365 connection.'), request_id: like('req-1'), details: { reason: 'product_not_enabled' } } });
      })
      .executeTest(async (mock) => {
        const { status, body } = await ask(mock.url, t);
        expect(status).toBe(409);
        expect((body as { error: { details: { reason: string } } }).error.details.reason).toBe('product_not_enabled');
      });
  });

  it('no Microsoft 365 connection → 409 ORG_MICROSOFT_CONFLICT not_connected', async () => {
    const t = SIGN_ORG_TOKEN_TENANTS.none;
    const r = interactionRequest(t);
    await provider
      .addInteraction()
      .given('an organization has no Microsoft 365 connection')
      .uponReceiving('a SharePoint token request from sign-service (not connected)')
      .withRequest('POST', ORG_MICROSOFT_TOKEN_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: r.digest }).headers(r.headers).jsonBody(r.body);
      })
      .willRespondWith(409, (b) => {
        b.jsonBody({ error: { code: 'ORG_MICROSOFT_CONFLICT', message: like('Microsoft 365 is not connected for this organization.'), request_id: like('req-1'), details: { reason: 'not_connected' } } });
      })
      .executeTest(async (mock) => {
        const { status, body } = await ask(mock.url, t);
        expect(status).toBe(409);
        expect((body as { error: { details: { reason: string } } }).error.details.reason).toBe('not_connected');
      });
  });
});
