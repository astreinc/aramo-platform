import { createHmac } from 'node:crypto';
import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const { like } = MatchersV3;

// Documents Amendment A3-4 — the Sign → ATS lifecycle webhook is the ATS's PUBLIC-API
// webhook subscription (payload public-v1). Sign delivers it through its subscription
// delivery worker exactly as it delivers to any third-party subscriber; there is no
// first-party legacy body and no shared webhook secret any more.
//
// Consumer:  sign-service  (apps/sign-service WebhookDeliveryService → POST
//                            /v1/integrations/sign/webhooks, HMAC+timestamp signed with the
//                            subscription's own secret).
// Provider:  aramo-core     (apps/ats-service SignPublicWebhookController, verified with
//                            SIGN_EVENTS_SUBSCRIPTION_SECRET).
//
// SCOPE: this proves the receiver CONTRACT — path, method, delivery headers, the public-v1
// payload SHAPE, and that the provider ACKNOWLEDGES a valid event. The public-v1 payload
// carries no tenant: the ATS resolves the tenant from its own signature-routing store, and an
// envelope it never routed is acknowledged and ignored (no existence oracle), which is the
// path these interactions take. The full executed → write-back path is proven by the OC-6 E2E.
//
// The signature/timestamp headers are dynamic (like()): during provider verification the
// harness re-signs over the exact forwarded bytes with a FRESH timestamp (see
// pact/provider/src/verify-api.ts requestFilter), so production timestamp tolerance is NOT
// weakened. HMAC accept/reject semantics are covered by the receiver unit tests.
//
// TEST-ONLY secret; matches the SIGN_EVENTS_SUBSCRIPTION_SECRET the aramo-core provider
// verifies with.
export const PACT_SIGN_SUBSCRIPTION_SECRET = 'pact-test-sign-subscription-secret';

const provider = new PactV4({
  consumer: 'sign-service',
  provider: 'aramo-core',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

const ENVELOPE_ID = 'e5190000-0000-7000-8000-000000000001';
const SUBSCRIPTION_ID = '5b5c0000-0000-7000-8000-000000000001';
const OCCURRED_AT = '2026-09-27T12:00:00.000Z';

interface PublicEvent {
  id: string;
  type: string;
  occurred_at: string;
  data: Record<string, unknown>;
}

function signedHeaders(event: PublicEvent, rawBody: string): Record<string, string> {
  const ts = String(Math.floor(Date.now() / 1000));
  return {
    'content-type': 'application/json',
    'x-aramo-sign-timestamp': ts,
    'x-aramo-sign-signature': createHmac('sha256', PACT_SIGN_SUBSCRIPTION_SECRET).update(`${ts}.${rawBody}`).digest('base64'),
    'x-aramo-sign-event-id': event.id,
    'x-aramo-sign-subscription-id': SUBSCRIPTION_ID,
  };
}

async function record(description: string, event: PublicEvent, dataMatcher: Record<string, unknown>): Promise<void> {
  await provider
    .addInteraction()
    .given('aramo-core can receive an E-Sign lifecycle webhook')
    .uponReceiving(description)
    .withRequest('POST', '/v1/integrations/sign/webhooks', (b) => {
      // content-type is owned by jsonBody() below — do NOT also set it here (a duplicate
      // content-type breaks the pact proxy's bodyParser.json).
      b.headers({
        'x-aramo-sign-timestamp': like('1790000000'),
        'x-aramo-sign-signature': like('c2lnbmF0dXJl'),
        // The delivery's event id must equal the signed body's id (the receiver refuses a
        // mismatch), so it is recorded exactly.
        'x-aramo-sign-event-id': event.id,
        'x-aramo-sign-subscription-id': like(SUBSCRIPTION_ID),
      }).jsonBody({
        id: event.id,
        type: event.type,
        occurred_at: like(OCCURRED_AT),
        data: dataMatcher,
      });
    })
    .willRespondWith(200, (b) => {
      b.jsonBody({ received: like(true) });
    })
    .executeTest(async (mock) => {
      const rawBody = JSON.stringify(event);
      const res = await fetch(`${mock.url}/v1/integrations/sign/webhooks`, {
        method: 'POST',
        headers: signedHeaders(event, rawBody),
        body: rawBody,
      });
      expect(res.status).toBe(200);
    });
}

describe('sign-service → POST /v1/integrations/sign/webhooks (public-v1)', () => {
  it('acknowledges a valid, signed sign.envelope.sent.v1 event', async () => {
    const event = { id: '0b0c0000-0000-7000-8000-000000000001', type: 'sign.envelope.sent.v1', occurred_at: OCCURRED_AT, data: { envelope_id: ENVELOPE_ID } };
    await record('a signed public-v1 sign.envelope.sent.v1 event from the subscription delivery worker', event, {
      envelope_id: like(ENVELOPE_ID),
    });
  });

  // Pipeline & RTR Recon Remediation Directive v1.0 R2 (DEF-12) — Sign publishes envelopes that
  // ENDED without execution; aramo-core acknowledges each (an envelope not routed for a governed
  // document is acknowledged and ignored — no existence oracle).
  for (const ended of ['declined', 'expired', 'voided'] as const) {
    it(`acknowledges a valid, signed sign.envelope.${ended}.v1 event`, async () => {
      const event = {
        id: `0b0c0000-0000-7000-8000-00000000000${ended.length}`,
        type: `sign.envelope.${ended}.v1`,
        occurred_at: OCCURRED_AT,
        data: { envelope_id: ENVELOPE_ID },
      };
      await record(`a signed public-v1 sign.envelope.${ended}.v1 event from the subscription delivery worker`, event, {
        envelope_id: like(ENVELOPE_ID),
      });
    });
  }

  // Aramo Sign Retention and Purge directive (ebd41d99) R-14 / LD-6 / LD-8 — the envelope-purge
  // parity event carries the purge fields under data.purge. aramo-core acknowledges it (it
  // records the fact on the routed Document, or ignores an unrouted envelope) and never touches
  // its own stored copy.
  it('acknowledges a valid, signed sign.envelope.purge.v1 event', async () => {
    const event = {
      id: '0b0c0000-0000-7000-8000-0000000000a1',
      type: 'sign.envelope.purge.v1',
      occurred_at: OCCURRED_AT,
      data: { envelope_id: ENVELOPE_ID, purge: { purge_state: 'executed', purge_due_at: null, reason: 'retention' } },
    };
    await record('a signed public-v1 sign.envelope.purge.v1 event from the subscription delivery worker', event, {
      envelope_id: like(ENVELOPE_ID),
      purge: { purge_state: like('executed'), purge_due_at: null, reason: like('retention') },
    });
  });
});

beforeAll(() => undefined);
afterAll(() => undefined);
