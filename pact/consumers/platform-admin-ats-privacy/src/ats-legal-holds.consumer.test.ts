import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ATS_DOCUMENT_LEGAL_HOLDS_PATH,
  ATS_PRIVACY_S2S_SIGNATURE_HEADER,
  ATS_PRIVACY_S2S_TIMESTAMP_HEADER,
  isAtsDocumentLegalHoldsV1,
  signAtsPrivacyRequest,
} from '@aramo/documents-contracts';

const { regex } = MatchersV3;

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-5 / A3-8 — the private ATS
// privacy read API: how many of a tenant's ATS document artifacts are under legal hold.
//
// Consumer:  platform-admin  (apps/platform-admin AtsDocumentLegalHoldHttpClient →
//                             GET /internal/ats/privacy/legal-holds?tenant_id=…; it reads the count,
//                             checks the tenant echo and FAILS CLOSED on any non-2xx or malformed body).
// Provider:  aramo-core      (apps/ats-service AtsInternalPrivacyController behind AtsPrivacyRequestGuard,
//                             reading the ATS's own ats_documents schema).
//
// Mirrors the EXACT request the client issues: GET with a tenant_id query and an accept header,
// signed with aramo-ats-privacy-s2s-v1 (timestamp + signature headers, keyed by
// ATS_PRIVACY_S2S_SIGNING_SECRET). The signature is dynamic, so the contract pins the header FORMAT; the
// provider re-signs the replayed request with its test secret (verify-api.ts requestFilter) against the
// STRICT production guard (org-ats-settings precedent).

const SECRET = 'pact-test-ats-privacy-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';

const TENANT_ID = '11111111-1111-7111-8111-111111111111';

function signedHeaders(url: string): Record<string, string> {
  return signAtsPrivacyRequest({ method: 'GET', url, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
}

function headerMatchers(url: string) {
  const h = signedHeaders(url);
  return {
    [ATS_PRIVACY_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, h[ATS_PRIVACY_S2S_TIMESTAMP_HEADER] ?? ''),
    [ATS_PRIVACY_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, h[ATS_PRIVACY_S2S_SIGNATURE_HEADER] ?? ''),
    accept: 'application/json',
  };
}

const provider = new PactV4({
  consumer: 'platform-admin',
  provider: 'aramo-core',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

const SIGNING_URL = `http://ats-service:3000${ATS_DOCUMENT_LEGAL_HOLDS_PATH}?tenant_id=${TENANT_ID}`;

async function read(mockUrl: string): Promise<{ status: number; body: unknown }> {
  const url = `${mockUrl}${ATS_DOCUMENT_LEGAL_HOLDS_PATH}?tenant_id=${TENANT_ID}`;
  const res = await fetch(url, { headers: { ...signedHeaders(url), accept: 'application/json' } });
  return { status: res.status, body: await res.json() };
}

describe('platform-admin → GET /internal/ats/privacy/legal-holds', () => {
  it('returns the count of the tenant ATS document artifacts under legal hold', async () => {
    await provider
      .addInteraction()
      .given('a tenant has 2 ATS document artifacts under legal hold')
      .uponReceiving('an ATS document legal-hold read from platform-admin (held)')
      .withRequest('GET', ATS_DOCUMENT_LEGAL_HOLDS_PATH, (b) => {
        b.query({ tenant_id: TENANT_ID }).headers(headerMatchers(SIGNING_URL));
      })
      .willRespondWith(200, (b) => {
        // Exact values: the inspector's hold decision IS this count, for this tenant.
        b.jsonBody({ tenant_id: TENANT_ID, document_artifacts_on_legal_hold: 2 });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url);
        expect(status).toBe(200);
        expect(isAtsDocumentLegalHoldsV1(body)).toBe(true);
        expect(body).toEqual({ tenant_id: TENANT_ID, document_artifacts_on_legal_hold: 2 });
      });
  });

  it('returns 0 when no ATS document artifact of the tenant is under legal hold', async () => {
    await provider
      .addInteraction()
      .given('a tenant has no ATS document artifact under legal hold')
      .uponReceiving('an ATS document legal-hold read from platform-admin (none)')
      .withRequest('GET', ATS_DOCUMENT_LEGAL_HOLDS_PATH, (b) => {
        b.query({ tenant_id: TENANT_ID }).headers(headerMatchers(SIGNING_URL));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenant_id: TENANT_ID, document_artifacts_on_legal_hold: 0 });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url);
        expect(status).toBe(200);
        expect(isAtsDocumentLegalHoldsV1(body)).toBe(true);
        expect(body).toEqual({ tenant_id: TENANT_ID, document_artifacts_on_legal_hold: 0 });
      });
  });
});
