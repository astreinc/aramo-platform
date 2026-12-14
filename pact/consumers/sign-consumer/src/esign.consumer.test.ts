import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';

const { integer } = MatchersV3;

// aramo-core (apps/ats-service) → sign-service: the Sign-owned talent-erasure contract.
//
// Aramo-Sign-Domain-Isolation-Reconciliation-V1-Directive-v1_0-LOCKED §3 H-2 — the legacy
// unauthenticated provider seam is retired. Documents Amendment A3-4 — the ATS's use of the
// PUBLIC Sign API (token exchange, upload create, send, get, the event grant and the executed
// pull) is its own consumer: pact/consumers/ats-sign-public-api (consumer ats-service). This
// file keeps only the internal talent-erasure contract. apps/ats-service never touches the
// sign schema.

const provider = new PactV4({
  consumer: 'aramo-core',
  provider: 'sign-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

// MUST match pact/provider/src/verify-sign.ts (ATS fixtures).
const ATS_TENANT_ID = 'a7500000-0000-7000-8000-000000000001';
const ATS_CLIENT_ID = 'sgc_pact_ats';
const ATS_CLIENT_SECRET = 'sgs_pact_ats_secret_0123456789abcdefghijklmnop';

// Aramo-Sign-Domain-Isolation-Reconciliation-V1-Directive-v1_0-LOCKED §2 R-3, §4 D-1/D-2 — the
// Sign-owned talent-erasure contract the ATS erasure engine calls (apps/ats-service
// SignTalentErasureClient) instead of reading or writing the sign schema. Internal only;
// authenticated as the first-party aramo-ats Sign API client (HTTP Basic).
const ATS_BASIC = `Basic ${Buffer.from(`${ATS_CLIENT_ID}:${ATS_CLIENT_SECRET}`, 'utf8').toString('base64')}`;
const ERASE_RECORD_ID = 'a7500000-0000-7000-8000-0000000000c1';
const ERASE_RUN_ID = 'a7500000-0000-7000-8000-0000000000c2';
// A document no provider fixture covers with an envelope (a7500000-…-d1 is under one).
const ERASE_DOC_REF = 'a7500000-0000-7000-8000-0000000000c3';
// Documents Amendment A3-4 (ADDITIVE) — an envelope the ATS routed for the talent's document,
// named by envelope id (ATS envelopes now carry an uploaded file and no document reference).
// No provider fixture has this envelope, so Sign answers no holder.
const ERASE_ENVELOPE_REF = 'a7500000-0000-7000-8000-0000000000c4';

describe('aramo-core → Sign talent-erasure contract', () => {
  it('asks Sign which of its records block erasing a talent', async () => {
    const body = { tenant_id: ATS_TENANT_ID, record_ids: [ERASE_RECORD_ID], document_refs: [ERASE_DOC_REF], envelope_refs: [ERASE_ENVELOPE_REF] };
    await provider
      .addInteraction()
      .given('the ATS Sign client is registered')
      .uponReceiving('a talent-erasure preflight from the ATS erasure engine')
      .withRequest('POST', '/v1/sign/s2s/talent-erasure/preflight', (b) => {
        b.headers({ 'Content-Type': 'application/json', authorization: ATS_BASIC }).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ holders: [], erasable: { idempotency_keys: integer(0), api_idempotency_keys: integer(0), outbox_events: integer(0) } });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/s2s/talent-erasure/preflight`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', authorization: ATS_BASIC },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(200);
      });
  });

  it('asks Sign to erase its own rows naming the talent', async () => {
    const body = { tenant_id: ATS_TENANT_ID, record_ids: [ERASE_RECORD_ID], document_refs: [], envelope_refs: [], run_id: ERASE_RUN_ID };
    await provider
      .addInteraction()
      .given('the ATS Sign client is registered')
      .uponReceiving('a talent-erasure request from the ATS erasure engine')
      .withRequest('POST', '/v1/sign/s2s/talent-erasure/erase', (b) => {
        b.headers({ 'Content-Type': 'application/json', authorization: ATS_BASIC }).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ status: 'erased', run_id: ERASE_RUN_ID, counts: { idempotency_keys: integer(0), api_idempotency_keys: integer(0), outbox_events: integer(0) } });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/s2s/talent-erasure/erase`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', authorization: ATS_BASIC },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(200);
      });
  });
});
