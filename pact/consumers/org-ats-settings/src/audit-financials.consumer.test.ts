import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ATS_AUDIT_FINANCIALS_PATH,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  isAtsAuditFinancialsResponseV1,
  signOrgServiceRequest,
} from '@aramo/org-connections';

const { regex } = MatchersV3;

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-4 / M-8 — the ONE read
// org-service makes of ATS data: is the financials audit enabled for a tenant (the Settings S4
// precondition for granting the auditor-with-financials role).
//
// Consumer:  org-service  (apps/org-service AtsAuditFinancialsGateClient →
//                          GET /internal/ats/settings/audit-financials?tenant_id=…; it reads only
//                          `enabled` and FAILS CLOSED on any non-2xx or malformed body).
// Provider:  aramo-core   (apps/ats-service AtsInternalSettingsController behind
//                          OrgServiceRequestGuard).
//
// Mirrors the EXACT request the client issues: GET with a tenant_id query and an accept header,
// signed with aramo-org-s2s-v2 (timestamp + signature headers, caller org, keyed by ORG_TO_ATS_S2S_KEY — Phase 3 Amendment A2-1).
// The signature is dynamic, so the contract pins the header FORMAT; the provider re-signs the
// replayed request with its test secret (verify-api.ts requestFilter) against the STRICT
// production guard (sign-source-consumer ES-2 precedent).

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';

const TENANT_ID = '11111111-1111-7111-8111-111111111111';

function signedHeaders(url: string): Record<string, string> {
  return signOrgServiceRequest({ method: 'GET', url, caller: 'org', secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
}

function headerMatchers(url: string) {
  const h = signedHeaders(url);
  return {
    [ORG_S2S_CALLER_HEADER]: 'org',
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, h[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, h[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    accept: 'application/json',
  };
}

const provider = new PactV4({
  consumer: 'org-service',
  provider: 'aramo-core',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

const SIGNING_URL = `http://ats-service:3000${ATS_AUDIT_FINANCIALS_PATH}?tenant_id=${TENANT_ID}`;

async function read(mockUrl: string): Promise<{ status: number; body: unknown }> {
  const url = `${mockUrl}${ATS_AUDIT_FINANCIALS_PATH}?tenant_id=${TENANT_ID}`;
  const res = await fetch(url, { headers: { ...signedHeaders(url), accept: 'application/json' } });
  return { status: res.status, body: await res.json() };
}

describe('org-service → GET /internal/ats/settings/audit-financials', () => {
  it('returns enabled=true when the tenant turned the financials audit on', async () => {
    await provider
      .addInteraction()
      .given('an organization tenant has the financials audit enabled')
      .uponReceiving('a financials-audit setting read from the organization service (enabled)')
      .withRequest('GET', ATS_AUDIT_FINANCIALS_PATH, (b) => {
        b.query({ tenant_id: TENANT_ID }).headers(headerMatchers(SIGNING_URL));
      })
      .willRespondWith(200, (b) => {
        // Exact value: the client's grant decision IS this boolean.
        b.jsonBody({ enabled: true });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url);
        expect(status).toBe(200);
        expect(isAtsAuditFinancialsResponseV1(body)).toBe(true);
        expect((body as { enabled: boolean }).enabled).toBe(true);
      });
  });

  it('returns enabled=false when the tenant has no financials audit setting (the default)', async () => {
    await provider
      .addInteraction()
      .given('an organization tenant has no financials audit setting')
      .uponReceiving('a financials-audit setting read from the organization service (default)')
      .withRequest('GET', ATS_AUDIT_FINANCIALS_PATH, (b) => {
        b.query({ tenant_id: TENANT_ID }).headers(headerMatchers(SIGNING_URL));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ enabled: false });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url);
        expect(status).toBe(200);
        expect(isAtsAuditFinancialsResponseV1(body)).toBe(true);
        expect((body as { enabled: boolean }).enabled).toBe(false);
      });
  });
});

beforeAll(() => undefined);
afterAll(() => undefined);
