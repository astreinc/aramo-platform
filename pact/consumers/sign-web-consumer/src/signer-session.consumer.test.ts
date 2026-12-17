import { createHash, createHmac } from 'node:crypto';
import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const { like, uuid, eachLike, integer, regex } = MatchersV3;

// DOC-4C (R1 seam A) — the public signer-session transport contract.
//
// Consumer:  sign-web        (apps/sign-web/src/sign-api.ts — the browser client
//                             the Talent uses to sign; tenant is resolved
//                             server-side FROM the capability token, never sent).
// Provider:  sign-service   (apps/sign-service, EsignSignerController at
//                             `v1/sign/signing`).
//
// Mirrors the EXACT operations sign-api.ts consumes (method / path / body). Per
// the established harness convention (esign.consumer.test.ts) the interactions
// are issued as raw fetches matching the client — the production client uses
// relative paths and is not import-invokable against the mock. `decline`
// (esign-http.controller.ts:187) is OMITTED (DOC-4C-R2 — sign-api.ts never
// calls it).
//
// Each op carries a DISTINCT capability token so the provider seeds an
// INDEPENDENT signer-session fixture per interaction — SignatureEvent is
// append-only (no delete), so shared-envelope re-seeding is impossible.
//
// Coverage (sign-api.ts:31-44):
//   1. POST /v1/sign/signing/exchange              200 { session_id, envelope_id, signer_id }
//   2. POST /v1/sign/signing/disclosure            200 { accepted: true }
//   3. POST /v1/sign/signing/fields/{id}/fill      200 { filled: true }
//   4. POST /v1/sign/signing/complete              200 { envelope_status }
//   5. POST /v1/sign/signing/disclosure-text       200 { disclosure_version, text, text_sha256 }  (Aramo Sign launch, A-7)
//   6. POST /v1/sign/signing/executed              200 { subject, completed_at, documents[], certificate_base64 }  (signer's signed copy)
// Aramo-Sign-Unified-Product-Amendment-M-A5 §7:
//   7. POST /v1/sign/signing/copy                  200 { subject, sent_at, documents[] }  (ON_SEND copy: source only)
//   8. POST /v1/sign/signing/disclosure            200 { accepted: true }  (hosted session, with attested_name)
//   9. POST /v1/sign/signing/fields/{id}/fill      200 — a check box unchecked with 'false' (M-A6 §2.3)
//   10. POST /v1/sign/signing/document              200 — field configuration + the server-filled name (M-A6 §2.4)
//   11. POST /v1/sign/signing/document              200 — each field's field_key + condition (FIELD-PARITY-2 B-6)
//   12. POST /v1/sign/signing/fields/{id}/fill      200 — value null clears a stored value (FIELD-PARITY-2 B-6 follow-up)
//   13. POST /v1/sign/signing/document              200 — profile_prefill on a signed-in session (field-test batch 1 SIG-11 + A1)
// TEMPLATES-PARITY-1 item 7b — 10, 11 and 13 also carry completed_by_others (empty: one signer).
// SIGN-REUSE-VALUES-1 — 10, 11 and 13 also carry reuse_offer: null (no envelope from a template), and:
//   14. POST /v1/sign/signing/reuse-values          404 reuse_offer_unavailable (an emailed link: never an offer)
// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-10 — the public form page (apps/sign-web/src/guest/form-api.ts;
// the form's link token in the path, no session, no cookies):
//   15. GET  /v1/sign/forms/public/{token}          200 { form_name, account_name, state: 'open', robot_check }
//   16. POST /v1/sign/forms/public/{token}/start    202 { sent: true, expires_at, resend_after_seconds }
//   17. POST /v1/sign/forms/public/{token}/verify   400 otp_mismatch — a wrong code (the seeded code is
//       another one); the envelope path behind a right code is covered by the sign-service unit tests.

const provider = new PactV4({
  consumer: 'sign-web',
  provider: 'sign-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

// Fixed values — MUST match the per-op seeds in pact/provider/src/verify-sign.ts.
const TOKEN_EXCHANGE = 'sign-web-pact-token-exchange';
const TOKEN_DISCLOSURE = 'sign-web-pact-token-disclosure';
const TOKEN_FILL = 'sign-web-pact-token-fill';
const TOKEN_COMPLETE = 'sign-web-pact-token-complete';
const TOKEN_DISCLOSURE_TEXT = 'sign-web-pact-token-disclosure-text';
const TOKEN_EXECUTED = 'sign-web-pact-token-executed';
const TOKEN_COPY = 'sign-web-pact-token-copy';
const TOKEN_HOSTED_DISCLOSURE = 'sign-web-pact-token-hosted-disclosure';
// A-7 — the server-held v1 disclosure. Acceptance must echo its exact version + hash.
const DISCLOSURE_V1_TEXT = 'By continuing you consent to sign this document electronically.';
const DISCLOSURE_V1_SHA256 = createHash('sha256').update(DISCLOSURE_V1_TEXT, 'utf8').digest('hex');
// exchange is the only op that echoes ids in its response.
const EX_ENVELOPE_ID = '7a000000-0000-7000-8000-0000000000a1';
const EX_SIGNER_ID = '7a000000-0000-7000-8000-0000000000a2';
const EX_SESSION_ID = '7a000000-0000-7000-8000-0000000000a3';
const FILL_FIELD_ID = '7a000000-0000-7000-8000-0000000000c4';
// M-A6 §2 — uncheck a check box ('false'); the document view with the
// server-filled profile name and the check box configuration.
const TOKEN_UNCHECK = 'sign-web-pact-token-uncheck';
const UNCHECK_FIELD_ID = '7a000000-0000-7000-8000-000000000a04';
const TOKEN_VIEW = 'sign-web-pact-token-view';
const VIEW_NAME_FIELD_ID = '7a000000-0000-7000-8000-000000000b04';
const VIEW_BOX_FIELD_ID = '7a000000-0000-7000-8000-000000000b07';
// FIELD-PARITY-2 B-6 — the conditional-field view. The provider derives every id from the
// envelope_id param (last digit: 2 document, 4 trigger box, 5 dependent field) and seeds the
// session for the token param.
const COND_ENVELOPE_ID = '7a0000f2-0000-7000-8000-000000000001';
const condChild = (n: number): string => `${COND_ENVELOPE_ID.slice(0, -1)}${String(n)}`;
const TOKEN_CONDITIONAL = 'sign-web-pact-token-conditional';
// FIELD-PARITY-2 B-6 follow-up — a stored text answer cleared (the provider derives the field id:
// last digit 4).
const CLEAR_ENVELOPE_ID = '7a0000f3-0000-7000-8000-000000000001';
const CLEAR_FIELD_ID = `${CLEAR_ENVELOPE_ID.slice(0, -1)}4`;
const TOKEN_CLEAR = 'sign-web-pact-token-clear';
// Field-test batch 1 SIG-11 — a signed-in (Sign now) session whose user has a Sign profile (the
// provider derives the document id: last digit 2).
const PREFILL_ENVELOPE_ID = '7a0000f4-0000-7000-8000-000000000001';
const TOKEN_PREFILL = 'sign-web-pact-token-profile-prefill';
// SIGN-REUSE-VALUES-1 — an emailed-link session asks to use an offer it never had (the
// conditional-field state, seeded under its own envelope id and token).
const REUSE_ENVELOPE_ID = '7a0000f5-0000-7000-8000-000000000001';
const TOKEN_REUSE = 'sign-web-pact-token-reuse-values';
const REUSE_SOURCE_ID = '7a0000f6-0000-7000-8000-000000000001';

describe('sign-web → POST /v1/sign/signing/exchange', () => {
  it('exchanges a capability token for a signer session', async () => {
    await provider
      .addInteraction()
      .given('a signer session is issued for the envelope')
      .uponReceiving('a token exchange from the Sign Web client')
      .withRequest('POST', '/v1/sign/signing/exchange', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({ token: TOKEN_EXCHANGE });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ session_id: uuid(EX_SESSION_ID), envelope_id: uuid(EX_ENVELOPE_ID), signer_id: uuid(EX_SIGNER_ID) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_EXCHANGE }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { envelope_id: string };
        expect(body.envelope_id).toBe(EX_ENVELOPE_ID);
      });
  });
});

describe('sign-web → POST /v1/sign/signing/disclosure', () => {
  it('records the signer disclosure acceptance', async () => {
    await provider
      .addInteraction()
      .given('a signer session is ready to accept disclosure')
      .uponReceiving('a disclosure acceptance from the Sign Web client')
      .withRequest('POST', '/v1/sign/signing/disclosure', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({
          token: TOKEN_DISCLOSURE,
          disclosure_version: 'v1',
          disclosure_text_hash: DISCLOSURE_V1_SHA256,
        });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ accepted: like(true) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/disclosure`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_DISCLOSURE, disclosure_version: 'v1', disclosure_text_hash: DISCLOSURE_V1_SHA256 }),
        });
        expect(res.status).toBe(200);
      });
  });
});

describe('sign-web → POST /v1/sign/signing/fields/{id}/fill', () => {
  it('fills a signature field', async () => {
    await provider
      .addInteraction()
      .given('a signer session has accepted disclosure with a fillable field')
      .uponReceiving('a field fill from the Sign Web client')
      .withRequest('POST', `/v1/sign/signing/fields/${FILL_FIELD_ID}/fill`, (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({
          token: TOKEN_FILL,
          value: 'Jane Doe',
          signature_method: 'TYPED',
        });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ filled: like(true) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/fields/${FILL_FIELD_ID}/fill`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_FILL, value: 'Jane Doe', signature_method: 'TYPED' }),
        });
        expect(res.status).toBe(200);
      });
  });
});

describe('sign-web → POST /v1/sign/signing/complete', () => {
  it('completes the signer and returns the derived envelope status', async () => {
    await provider
      .addInteraction()
      .given('a signer session is ready to complete with another pending signer')
      .uponReceiving('a completion from the Sign Web client')
      .withRequest('POST', '/v1/sign/signing/complete', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({ token: TOKEN_COMPLETE });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ envelope_status: like('IN_PROGRESS') });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_COMPLETE }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { envelope_status: string };
        expect(typeof body.envelope_status).toBe('string');
      });
  });
});

beforeAll(() => undefined);
afterAll(() => undefined);

describe('sign-web → POST /v1/sign/signing/disclosure-text', () => {
  it('returns the current server-held disclosure', async () => {
    await provider
      .addInteraction()
      .given('a signer session is open on a signable envelope')
      .uponReceiving('a disclosure text read from the Sign Web client')
      .withRequest('POST', '/v1/sign/signing/disclosure-text', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({ token: TOKEN_DISCLOSURE_TEXT });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ disclosure_version: like('v1'), text: like(DISCLOSURE_V1_TEXT), text_sha256: like(DISCLOSURE_V1_SHA256) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/disclosure-text`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_DISCLOSURE_TEXT }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { text_sha256: string };
        expect(body.text_sha256).toMatch(/^[0-9a-f]{64}$/);
      });
  });
});

describe('sign-web → POST /v1/sign/signing/executed', () => {
  it("returns the signer's signed copy for a valid access link", async () => {
    await provider
      .addInteraction()
      .given('a signer has a signed-copy access link for a completed envelope')
      .uponReceiving('a signed-copy download from the Sign Web client')
      .withRequest('POST', '/v1/sign/signing/executed', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({ token: TOKEN_EXECUTED });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          subject: like('Offer Letter'),
          completed_at: like('2026-10-18T12:00:00.000Z'),
          documents: [{ title: like('offer.pdf'), content_type: like('application/pdf'), executed_base64: like('JVBERi0xLjQ=') }],
          certificate_base64: like('Y2VydA=='),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/executed`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_EXECUTED }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { documents: unknown[] };
        expect(body.documents.length).toBe(1);
      });
  });
});

// M-A5 §2.2 — a copy recipient's ON_SEND copy: the SOURCE documents only, with no
// recipient list and no signer data.
describe('sign-web → POST /v1/sign/signing/copy', () => {
  it('returns the source documents for a valid copy link', async () => {
    await provider
      .addInteraction()
      .given('a copy recipient has a copy link for a sent envelope')
      .uponReceiving('a copy view from the Sign Web client')
      .withRequest('POST', '/v1/sign/signing/copy', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({ token: TOKEN_COPY });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          subject: like('Offer Letter'),
          sent_at: like('2026-10-28T12:00:00.000Z'),
          documents: [{ title: like('offer.pdf'), content_type: like('application/pdf'), source_base64: like('JVBERi0xLjQ=') }],
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/copy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_COPY }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        expect(Object.keys(body).sort()).toEqual(['documents', 'sent_at', 'subject']);
      });
  });
});

// M-A5 §3.4 — in a hosted (in-person) session the disclosure carries the name the
// signer confirms.
describe('sign-web → POST /v1/sign/signing/disclosure (hosted)', () => {
  it('records a hosted signer disclosure acceptance with the attested name', async () => {
    const body = { token: TOKEN_HOSTED_DISCLOSURE, disclosure_version: 'v1', disclosure_text_hash: DISCLOSURE_V1_SHA256, attested_name: 'Pat Walk-in' };
    await provider
      .addInteraction()
      .given('a hosted signer session is ready to accept disclosure')
      .uponReceiving('a hosted disclosure acceptance with the attested name')
      .withRequest('POST', '/v1/sign/signing/disclosure', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ accepted: like(true) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/disclosure`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(200);
      });
  });
});

describe('sign-web → POST /v1/sign/signing/fields/{id}/fill (M-A6 check box)', () => {
  it("unchecks a check box with 'false'", async () => {
    await provider
      .addInteraction()
      .given('a signer session has accepted disclosure with a check box')
      .uponReceiving('a check box uncheck from the Sign Web client')
      .withRequest('POST', `/v1/sign/signing/fields/${UNCHECK_FIELD_ID}/fill`, (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({ token: TOKEN_UNCHECK, value: 'false' });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ filled: like(true) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/fields/${UNCHECK_FIELD_ID}/fill`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_UNCHECK, value: 'false' }),
        });
        expect(res.status).toBe(200);
      });
  });
});

describe('sign-web → POST /v1/sign/signing/document (M-A6 field configuration)', () => {
  it('returns the server-filled profile name and the check box configuration', async () => {
    await provider
      .addInteraction()
      .given('a signer session has accepted disclosure with a profile name and a check box')
      .uponReceiving('a document view with Name and Checkbox fields from the Sign Web client')
      .withRequest('POST', '/v1/sign/signing/document', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({ token: TOKEN_VIEW });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          documents: [{ document_id: uuid('7a000000-0000-7000-8000-000000000b06'), title: like('offer.pdf'), ordinal: like(1) }],
          fields: [
            {
              field_id: uuid(VIEW_NAME_FIELD_ID),
              field_type: 'SIGNER_NAME',
              required: true,
              filled: true,
              value: like('Jane Doe'),
              name_mode: 'SIGNER_PROFILE',
              server_filled: true,
            },
            {
              field_id: uuid(VIEW_BOX_FIELD_ID),
              field_type: 'CHECKBOX',
              required: true,
              filled: false,
              value: null,
              label: like('I agree to the terms'),
              group_key: null,
              group_rule: null,
              min_selected: null,
              name_mode: null,
              server_filled: false,
            },
          ],
          // TEMPLATES-PARITY-1 item 7b — no other recipient has signed: nothing completed by others.
          completed_by_others: [],
          // SIGN-REUSE-VALUES-1 — no earlier copy of this form to offer.
          reuse_offer: null,
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/document`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_VIEW }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { fields: { server_filled: boolean; value: string | null }[] };
        expect(body.fields[0]?.server_filled).toBe(true);
        expect(body.fields[0]?.value).toBe('Jane Doe');
      });
  });
});

// FIELD-PARITY-2 (Aramo-Sign-Field-Placement-Conditional-Fields-Directive-v1_0-LOCKED) §4.2 B-6 —
// every signer-view field carries its field_key and its condition ("show only when"; null =
// always shown), which the page feeds to the one visibility rule (@aramo/sign-client).
describe('sign-web → POST /v1/sign/signing/document (FIELD-PARITY-2 conditional fields)', () => {
  it('returns each field’s field_key and condition', async () => {
    await provider
      .addInteraction()
      .given('a signer session has accepted disclosure with a conditional field', { envelope_id: COND_ENVELOPE_ID, token: TOKEN_CONDITIONAL })
      .uponReceiving('a document view with a conditional field from the Sign Web client')
      .withRequest('POST', '/v1/sign/signing/document', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({ token: TOKEN_CONDITIONAL });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          documents: [{ document_id: uuid(condChild(2)), title: like('offer.pdf'), ordinal: like(1) }],
          fields: [
            {
              field_id: uuid(condChild(4)),
              field_type: 'CHECKBOX',
              required: false,
              filled: false,
              value: null,
              field_key: like('co'),
              condition: null,
            },
            {
              field_id: uuid(condChild(5)),
              field_type: 'TEXT',
              required: true,
              filled: false,
              value: null,
              field_key: like('co_name'),
              condition: { trigger_key: like('co'), when: like('checked') },
            },
          ],
          // TEMPLATES-PARITY-1 item 7b — no other recipient has signed: nothing completed by others.
          completed_by_others: [],
          // SIGN-REUSE-VALUES-1 — no earlier copy of this form to offer.
          reuse_offer: null,
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/document`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_CONDITIONAL }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { fields: { field_key: string | null; condition: { trigger_key: string; when: string } | null }[] };
        expect(body.fields[0]?.condition).toBeNull();
        expect(body.fields[1]?.condition?.trigger_key).toBe(body.fields[0]?.field_key);
        expect(body.fields[1]?.condition?.when).toBe('checked');
      });
  });
});

// Aramo-Sign-Field-Test-Batch-1 §2 SIG-4 (+A1) — the document view carries profile_prefill for a
// signed-in (Sign now / inbox) session: the signer's own profile values and the recipient email,
// decided by the server (the page stays session-free). The page pre-fills Email and offers the rest.
describe('sign-web → POST /v1/sign/signing/document (SIG-11 profile_prefill)', () => {
  it('returns the signed-in signer’s profile values', async () => {
    await provider
      .addInteraction()
      .given('a signed-in self-sign session with a Sign profile has accepted the disclosure', { envelope_id: PREFILL_ENVELOPE_ID, token: TOKEN_PREFILL })
      .uponReceiving('a document view on a signed-in session with a Sign profile from the Sign Web client')
      .withRequest('POST', '/v1/sign/signing/document', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({ token: TOKEN_PREFILL });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          documents: eachLike({ document_id: uuid(`${PREFILL_ENVELOPE_ID.slice(0, -1)}2`), title: like('offer.pdf'), ordinal: like(1) }),
          fields: eachLike({ field_id: uuid(`${PREFILL_ENVELOPE_ID.slice(0, -1)}4`), field_type: like('SIGNATURE') }),
          // TEMPLATES-PARITY-1 item 7b — no other recipient has signed: nothing completed by others.
          completed_by_others: [],
          // SIGN-REUSE-VALUES-1 — no earlier copy of this form to offer.
          reuse_offer: null,
          profile_prefill: {
            FIRST_NAME: like('Sam'),
            LAST_NAME: like('Sender'),
            EMAIL: like('sam.sender@example.com'),
            COMPANY: like('Pact Sign Co'),
            TITLE: like('Account Manager'),
          },
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/document`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_PREFILL }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { profile_prefill: Record<string, string> | null };
        expect(body.profile_prefill?.['TITLE']).toBe('Account Manager');
      });
  });
});

// FIELD-PARITY-2 B-6 follow-up — value null clears a value the server holds (sign-api.ts fillField).
describe('sign-web → POST /v1/sign/signing/fields/{id}/fill (FIELD-PARITY-2 clear)', () => {
  it('clears a stored value with value null', async () => {
    await provider
      .addInteraction()
      .given('a signer session has accepted disclosure with a stored text answer', { envelope_id: CLEAR_ENVELOPE_ID, token: TOKEN_CLEAR })
      .uponReceiving('a stored value cleared from the Sign Web client')
      .withRequest('POST', `/v1/sign/signing/fields/${CLEAR_FIELD_ID}/fill`, (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({ token: TOKEN_CLEAR, value: null });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ filled: like(true) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/fields/${CLEAR_FIELD_ID}/fill`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_CLEAR, value: null }),
        });
        expect(res.status).toBe(200);
      });
  });
});

// Aramo-Sign-Mobile-Amendment-M-A15 §4.2 — "Save as my default" on the signing page is a
// signed-in (inbox / Sign now) session only. An emailed-link session is refused with a
// stable reason; the page keeps signing (a failed save never blocks it).
describe('sign-web → POST /v1/sign/signing/saved-mark (M-A15)', () => {
  it('refuses a save from an emailed-link session (403 saved_mark_not_allowed)', async () => {
    await provider
      .addInteraction()
      .given('a signer session has accepted disclosure with a fillable field')
      .uponReceiving('a save-as-default request from an emailed-link signing session')
      .withRequest('POST', '/v1/sign/signing/saved-mark', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({
          token: TOKEN_FILL,
          slot: 'signature',
          kind: 'DRAWN',
          image_data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
        });
      })
      .willRespondWith(403, (b) => {
        b.jsonBody({ error: { code: like('INSUFFICIENT_PERMISSIONS'), message: like('not available'), details: { reason: 'saved_mark_not_allowed' } } });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/saved-mark`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token: TOKEN_FILL,
            slot: 'signature',
            kind: 'DRAWN',
            image_data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
          }),
        });
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: { details: { reason: string } } };
        expect(body.error.details.reason).toBe('saved_mark_not_allowed');
      });
  });
});

// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — "Use" on the offer to fill in from the last copy. Only a
// signed-in session ever gets an offer; an emailed-link session asking for one is refused with a
// stable reason and nothing is recorded (sign-api.ts reuseValues).
describe('sign-web → POST /v1/sign/signing/reuse-values (SIGN-REUSE-VALUES-1)', () => {
  it('refuses an emailed-link session (404 reuse_offer_unavailable)', async () => {
    await provider
      .addInteraction()
      .given('a signer session has accepted disclosure with a conditional field', { envelope_id: REUSE_ENVELOPE_ID, token: TOKEN_REUSE })
      .uponReceiving('a reuse-values request from an emailed-link signing session')
      .withRequest('POST', '/v1/sign/signing/reuse-values', (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody({ token: TOKEN_REUSE, source_envelope_id: REUSE_SOURCE_ID });
      })
      .willRespondWith(404, (b) => {
        b.jsonBody({ error: { code: like('NOT_FOUND'), message: like('not available'), details: { reason: 'reuse_offer_unavailable' } } });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/signing/reuse-values`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: TOKEN_REUSE, source_envelope_id: REUSE_SOURCE_ID }),
        });
        expect(res.status).toBe(404);
        const body = (await res.json()) as { error: { details: { reason: string } } };
        expect(body.error.details.reason).toBe('reuse_offer_unavailable');
      });
  });
});

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-10 — the public form steps. MUST match the form seeded by
// pact/provider/src/verify-sign.ts (id, nonce, secret): the link token is
// HMAC-SHA256(secret, "sign-form-link:" + id + ":" + nonce), base64url (FORMS-1-DV-3).
const FORM_ID = 'e5f00000-0000-7000-8000-000000000001';
const FORM_LINK_SECRET = 'pact-sign-forms-1-link-secret';
const FORM_LINK_NONCE = 'pactSignForms1LinkNonce'.padEnd(43, '0');
const FORM_TOKEN = createHmac('sha256', FORM_LINK_SECRET).update(`sign-form-link:${FORM_ID}:${FORM_LINK_NONCE}`, 'utf8').digest('base64url');
const FORM_BASE = `/v1/sign/forms/public/${FORM_TOKEN}`;
const FORM_ISO = regex('^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$', '2026-12-16T10:10:00.000Z');
const FORM_RESPONDENT = { name: 'Riley Respondent', email: 'riley.respondent@example.com' };

describe('sign-web → the public form page (FORMS-1)', () => {
  it('reads an open form by its link token', async () => {
    await provider
      .addInteraction()
      .given('a published form is accepting responses')
      .uponReceiving('a public form read from the form page')
      .withRequest('GET', FORM_BASE)
      .willRespondWith(200, (b) => {
        b.jsonBody({ form_name: like('Volunteer waiver'), account_name: like('Pact Sign Co'), state: 'open', robot_check: like(true) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${FORM_BASE}`, { method: 'GET', credentials: 'omit' });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { state: string };
        expect(body.state).toBe('open');
      });
  });

  it('sends a code to the respondent email (202)', async () => {
    const input = { ...FORM_RESPONDENT, robot_token: 'pact-robot-token' };
    await provider
      .addInteraction()
      .given('a published form is accepting responses')
      .uponReceiving('a form start (name, email, robot check) from the form page')
      .withRequest('POST', `${FORM_BASE}/start`, (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody(input);
      })
      .willRespondWith(202, (b) => {
        b.jsonBody({ sent: true, expires_at: FORM_ISO, resend_after_seconds: integer(60) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${FORM_BASE}/start`, {
          method: 'POST',
          credentials: 'omit',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        });
        expect(res.status).toBe(202);
        const body = (await res.json()) as { sent: boolean };
        expect(body.sent).toBe(true);
      });
  });

  it('refuses a wrong code (400 otp_mismatch) and creates nothing', async () => {
    const input = { ...FORM_RESPONDENT, code: '000000' };
    await provider
      .addInteraction()
      .given('a form code was sent to the respondent')
      .uponReceiving('a form verify with a wrong code from the form page')
      .withRequest('POST', `${FORM_BASE}/verify`, (b) => {
        b.headers({ 'Content-Type': 'application/json' }).jsonBody(input);
      })
      .willRespondWith(400, (b) => {
        b.jsonBody({ error: { code: like('VALIDATION_ERROR'), message: like('That code is not right'), details: { reason: 'otp_mismatch', attempts_left: integer(4) } } });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${FORM_BASE}/verify`, {
          method: 'POST',
          credentials: 'omit',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        });
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error: { details: { reason: string } } };
        expect(body.error.details.reason).toBe('otp_mismatch');
      });
  });
});
