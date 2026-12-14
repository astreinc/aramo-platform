import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';

const { like, uuid, integer } = MatchersV3;

// Documents Amendment A3-4 — the ATS signs ONLY through Aramo Sign's PUBLIC API, as the
// first-party `aramo-ats` application (directive 4c). This is the contract the ATS relies on.
//
// Consumer:  ats-service   (apps/ats-service: SignApiClient + EsignServiceApiProvider +
//                          EsignExecutedArtifactsClient)
// Provider:  sign-service  (verified by pact/provider/src/verify-sign.ts)
//
// Credential and grant flow:
//   - The ATS holds ONE application credential: SIGN_ATS_CLIENT_ID / SIGN_ATS_CLIENT_SECRET
//     (issued by the Sign operator CLI `first-party-credential aramo-ats`).
//   - User-initiated work (create / send / get / remind / void / availability) runs under a
//     USER grant: token exchange of the signed-in recruiter's own Aramo access token
//     (subject_token). Sign verifies the token and decides the delegated authority
//     (the recruiter's `document:execute` → the aramo-ats delegation profile).
//   - The completion write-back has no user: the ATS presents the id of the completion event
//     Sign delivered to its OWN webhook subscription (sign-event grant) and receives a
//     five-minute read grant for exactly that envelope.
//
// Coverage:
//   1. POST /v1/sign/oauth/token  (token-exchange)  200 USER grant
//   2. GET  /v1/sign/api/availability               200 availability          (user grant)
//   3. POST /v1/sign/api/envelopes                  201 EnvelopeSummary       (user grant; UPLOADED PDF)
//   4. POST /v1/sign/api/envelopes/{id}/send        200 EnvelopeSummary       (user grant)
//   5. GET  /v1/sign/api/envelopes/{id}             200 EnvelopeSummary       (user grant)
//   6. POST /v1/sign/oauth/token  (sign-event)      200 event-bound grant
//   7. GET  /v1/sign/api/envelopes/{id}/executed    200 executed bundle       (event grant)
//   8. GET  /v1/sign/api/envelopes/{id}/executed    410 ENVELOPE_PURGED       (event grant, purged)
// No document reference crosses the boundary: the ATS correlates envelopes from its own
// routing store (signature_routing."SignatureRequestRoute").

const provider = new PactV4({
  consumer: 'ats-service',
  provider: 'sign-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

// MUST match pact/provider/src/verify-sign.ts (ATS public-API fixtures).
const ATS_TENANT_ID = 'a7500000-0000-7000-8000-000000000001';
const ATS_USER_GRANT = 'sgt_pact_ats_user_grant_0123456789abcdefghij';
const ATS_EVENT_GRANT = 'sgt_pact_ats_event_grant_0123456789abcdefghi';
const ATS_CLIENT_ID = 'sgc_pact_ats';
const ATS_CLIENT_SECRET = 'sgs_pact_ats_secret_0123456789abcdefghijklmnop';
// A PLACEHOLDER: the provider's requestFilter swaps in a real RS256 recruiter access token.
const ATS_RECRUITER_SUBJECT_TOKEN = 'pact-ats-recruiter-access-token';
const ATS_EVENT_ID = 'a7500000-0000-7000-8000-0000000000e1';
const ATS_EXEC_ENVELOPE_ID = 'a7500000-0000-7000-8000-0000000000f1';
const ATS_DRAFT_ENVELOPE_ID = 'a7500000-0000-7000-8000-0000000000a1';
const ATS_PURGED_EVENT_GRANT = 'sgt_pact_ats_purged_grant_0123456789abcdefgh';
const ATS_PURGED_ENVELOPE_ID = 'a7500000-0000-7000-8000-0000000000f3';

// A minimal one-page (612 x 792) PDF — the frozen revision bytes the ATS uploads.
const PDF_BASE64 =
  'JVBERi0xLjcKJYGBgYEKCjEgMCBvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgMyAwIFIgXQovQ291bnQgMQo+PgplbmRvYmoKCjIgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2VzIDEgMCBSCj4+CmVuZG9iagoKMyAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDEgMCBSCi9SZXNvdXJjZXMgPDwKPj4KL01lZGlhQm94IFsgMCAwIDYxMiA3OTIgXQo+PgplbmRvYmoKCnhyZWYKMCA0CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxNiAwMDAwMCBuIAowMDAwMDAwMDc2IDAwMDAwIG4gCjAwMDAwMDAxMjYgMDAwMDAgbiAKCnRyYWlsZXIKPDwKL1NpemUgNAovUm9vdCAyIDAgUgo+PgoKc3RhcnR4cmVmCjIxNwolJUVPRg==';

const envelopeSummary = (status: string) => ({
  envelope_id: uuid(),
  status: like(status),
  signers: [{ signer_id: uuid(), email: like('jane@example.com'), status: like('PENDING') }],
});

describe('ats-service → Aramo Sign public API (Documents Amendment A3-4)', () => {
  it('exchanges the recruiter’s access token for a USER grant (application credential + subject token)', async () => {
    const body = {
      client_id: ATS_CLIENT_ID,
      client_secret: ATS_CLIENT_SECRET,
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: ATS_RECRUITER_SUBJECT_TOKEN,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    };
    await provider
      .addInteraction()
      .given('an ATS recruiter may delegate to Aramo Sign')
      .uponReceiving('a token exchange from the ATS for the signed-in recruiter')
      .withRequest('POST', '/v1/sign/oauth/token', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          access_token: like('sgt_x'),
          token_type: 'Bearer',
          expires_in: integer(300),
          scope: like('sign:envelope:read sign:envelope:create sign:envelope:send'),
          tenant_id: ATS_TENANT_ID,
          installation_id: uuid(),
          mode: 'USER',
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        expect(res.status).toBe(200);
        expect(((await res.json()) as { tenant_id: string }).tenant_id).toBe(ATS_TENANT_ID);
      });
  });

  it('reads Sign-owned availability', async () => {
    await provider
      .addInteraction()
      .given('an ATS user grant is live')
      .uponReceiving('a Sign API availability read from the ATS')
      .withRequest('GET', '/v1/sign/api/availability', (b) => {
        b.headers({ authorization: `Bearer ${ATS_USER_GRANT}` });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ available: like(true), reason: null, allowance: like({ used: 0, period_start: '2026-10-01T00:00:00.000Z' }) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/api/availability`, { headers: { authorization: `Bearer ${ATS_USER_GRANT}` } });
        expect(res.status).toBe(200);
      });
  });

  it('creates an envelope from the UPLOADED frozen PDF (no document reference)', async () => {
    const body = {
      subject: 'Right to Represent',
      documents: [{ content_base64: PDF_BASE64, filename: 'a7500000-0000-7000-8000-0000000000d2.pdf', title: 'Right to Represent', ordinal: 1 }],
      signers: [{ name: 'Jane Doe', email: 'jane@example.com', signing_order: 1 }],
      fields: [{ document_ordinal: 1, signer_signing_order: 1, field_type: 'SIGNATURE', page_number: 0, x: 72, y: 100, width: 150, height: 30, required: true }],
    };
    await provider
      .addInteraction()
      .given('an ATS user grant is live')
      .uponReceiving('a Sign API create-envelope request from the ATS with an uploaded PDF')
      .withRequest('POST', '/v1/sign/api/envelopes', (b) => {
        b.headers({ 'Content-Type': 'application/json', authorization: `Bearer ${ATS_USER_GRANT}` }).jsonBody(body);
      })
      .willRespondWith(201, (b) => {
        b.jsonBody(envelopeSummary('DRAFT'));
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/api/envelopes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', authorization: `Bearer ${ATS_USER_GRANT}` },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(201);
      });
  });

  it('sends a draft envelope under the recruiter’s grant', async () => {
    await provider
      .addInteraction()
      .given('an ATS draft envelope is ready to send')
      .uponReceiving('a Sign API send request from the ATS')
      .withRequest('POST', `/v1/sign/api/envelopes/${ATS_DRAFT_ENVELOPE_ID}/send`, (b) => {
        b.headers({ authorization: `Bearer ${ATS_USER_GRANT}` });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody(envelopeSummary('SENT'));
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/api/envelopes/${ATS_DRAFT_ENVELOPE_ID}/send`, { method: 'POST', headers: { authorization: `Bearer ${ATS_USER_GRANT}` } });
        expect(res.status).toBe(200);
      });
  });

  it('reads an envelope by its id (the id comes from the ATS routing record)', async () => {
    await provider
      .addInteraction()
      .given('an ATS draft envelope is ready to send')
      .uponReceiving('a Sign API envelope read from the ATS')
      .withRequest('GET', `/v1/sign/api/envelopes/${ATS_DRAFT_ENVELOPE_ID}`, (b) => {
        b.headers({ authorization: `Bearer ${ATS_USER_GRANT}` });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody(envelopeSummary('DRAFT'));
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/api/envelopes/${ATS_DRAFT_ENVELOPE_ID}`, { headers: { authorization: `Bearer ${ATS_USER_GRANT}` } });
        expect(res.status).toBe(200);
      });
  });

  it('exchanges a delivered completion event for an event-bound read grant (client credential required)', async () => {
    const body = { client_id: ATS_CLIENT_ID, client_secret: ATS_CLIENT_SECRET, grant_type: 'urn:aramo:params:oauth:grant-type:sign-event', event_id: ATS_EVENT_ID };
    await provider
      .addInteraction()
      .given('a completion event was delivered to the ATS')
      .uponReceiving('an event-bound grant request from the ATS write-back')
      .withRequest('POST', '/v1/sign/oauth/token', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          access_token: like('sgt_x'),
          token_type: 'Bearer',
          expires_in: integer(300),
          scope: 'sign:envelope:read',
          tenant_id: ATS_TENANT_ID,
          installation_id: uuid(),
          mode: 'APPLICATION',
          envelope_id: ATS_EXEC_ENVELOPE_ID,
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        expect(res.status).toBe(200);
      });
  });

  it('pulls the executed document and certificate with the event grant', async () => {
    await provider
      .addInteraction()
      .given('an ATS event grant is live')
      .uponReceiving('an executed-artifact pull from the ATS write-back over the Sign API')
      .withRequest('GET', `/v1/sign/api/envelopes/${ATS_EXEC_ENVELOPE_ID}/executed`, (b) => {
        b.headers({ authorization: `Bearer ${ATS_EVENT_GRANT}` });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          envelope_id: ATS_EXEC_ENVELOPE_ID,
          documents: [
            {
              envelope_document_id: uuid(),
              executed_sha256: like('b'.repeat(64)),
              byte_size: integer(8),
              executed_base64: like('JVBERi0xLjQ='),
            },
          ],
          certificate: { certificate_sha256: like('c'.repeat(64)), byte_size: integer(4), certificate_base64: like('Y2VydA==') },
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/api/envelopes/${ATS_EXEC_ENVELOPE_ID}/executed`, { headers: { authorization: `Bearer ${ATS_EVENT_GRANT}` } });
        expect(res.status).toBe(200);
      });
  });

  it('a pull of an envelope Sign has purged answers 410 ENVELOPE_PURGED (terminal for the write-back)', async () => {
    await provider
      .addInteraction()
      .given('an ATS event grant is live for a purged envelope')
      .uponReceiving('an executed-artifact pull from the ATS write-back for a purged envelope')
      .withRequest('GET', `/v1/sign/api/envelopes/${ATS_PURGED_ENVELOPE_ID}/executed`, (b) => {
        b.headers({ authorization: `Bearer ${ATS_PURGED_EVENT_GRANT}` });
      })
      .willRespondWith(410, (b) => {
        b.jsonBody({ error: { code: 'ENVELOPE_PURGED', message: like('envelope documents were purged') } });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/api/envelopes/${ATS_PURGED_ENVELOPE_ID}/executed`, { headers: { authorization: `Bearer ${ATS_PURGED_EVENT_GRANT}` } });
        expect(res.status).toBe(410);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe('ENVELOPE_PURGED');
      });
  });
});
