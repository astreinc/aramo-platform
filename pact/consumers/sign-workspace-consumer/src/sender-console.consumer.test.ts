import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const { like, uuid, integer, eachLike, regex, boolean, fromProviderState } = MatchersV3;

// Client Rule Consolidation C1 (480ecdbb) — the server-sent `actions` object: every key is a
// boolean the server decides; the consumer pins the shape, not the values (they follow the
// caller, the envelope state and the deployment's feature switches).
const SENDER_ACTIONS = {
  edit: boolean(false),
  send: boolean(false),
  delete_draft: boolean(false),
  void: boolean(false),
  remind: boolean(false),
  delete: boolean(false),
  restore: boolean(false),
  download: boolean(false),
  certificate: boolean(false),
  sign: boolean(false),
  host_in_person: boolean(false),
  purge: boolean(false),
  dequeue_purge: boolean(false),
  // SIGN-CORRECT-1 — the 14th key: correct the recipients of a sent envelope.
  correct: boolean(false),
};

// PX-1 (PX-V1 §12) — the authenticated SENDER-console transport contract.
//
// Consumer:  esign-web       (apps/esign-web/src/api.ts `senderApi` — the Aramo
//                             Sign sender console at esign.aramo.ai; tenant, user
//                             and authority are resolved server-side from the
//                             `sign` session, never sent).
// Provider:  sign-service   (apps/sign-service, EsignSenderController at
//                             `v1/sign/sender`).
//
// Mirrors the EXACT request shapes senderApi issues through the fe-foundation
// ApiClient (method / path / JSON body, `X-Aramo-Consumer: sign`, and the
// browser-attached consumer-isolated session cookie `aramo_access_token_sign`).
// Per the established harness convention (sign-web-consumer, sign-consumer,
// ats-web) the interactions are issued as raw fetches matching the client: the
// production client is an apps/esign-web module using relative paths and a
// browser cookie jar, and an app module is not import-invokable from a pact
// project without crossing the nx project boundary.
//
// The session cookie value is a PLACEHOLDER; the provider verifier rewrites it
// to a real RS256 `sign` access token for the seeded sender (verify-sign.ts
// requestFilter). The 401 interaction carries no cookie and is left untouched.
//
// Each mutating op targets its OWN envelope id so the provider seeds an
// INDEPENDENT fixture per interaction — SignatureEvent is append-only (no
// delete), so shared-envelope re-seeding is impossible.
//
// Coverage (api.ts senderApi):
//   1. GET  /v1/sign/sender/context                         200 SenderContext
//   2. GET  /v1/sign/sender/envelopes                       200 { items, counts }
//   3. POST /v1/sign/sender/envelopes                       201 { id, status, subject }
//   4. POST /v1/sign/sender/envelopes/{id}/documents        201 UploadedDocument
//   5. PUT  /v1/sign/sender/envelopes/{id}/recipients       200 EnvelopeDetail
//   6. PUT  /v1/sign/sender/envelopes/{id}/fields           200 EnvelopeDetail (also M-A6: CHECKBOX with
//      label + SELECT_ONE group, and SIGNER_NAME with name_mode SIGNER_PROFILE)
//   7. POST /v1/sign/sender/envelopes/{id}/send             200 EnvelopeDetail (SENT)
//   8. POST /v1/sign/sender/envelopes/{id}/void             200 EnvelopeDetail (VOIDED)
//   9. GET  /v1/sign/sender/envelopes (no session)          401 AUTH_REQUIRED
//  10. POST /v1/sign/billing/checkout (governed subscription) 409 ESIGN_BILLING_CONFLICT
//      details.reason governed_subscription_open (CCP-A6, Conversion Rule C-1 / C-4: the
//      Settings → Plan & billing checkout of apps/sign-web/src/workspace/api.ts)
//  10a. POST /v1/sign/billing/checkout (term not a term)   400 VALIDATION_ERROR details.reason term_invalid
//      (Sign Monthly and Annual-Commitment Pricing v1.0 §3.3/§3.6: `term` is MONTHLY | ANNUAL_COMMIT)
//  11. GET  /v1/sign/billing/account (held activation)      200 pending_activation (CCP-A6-R, C-8)
//      GET  /v1/sign/billing/account (arranged plan)        200 subscription.arranged (CCP-PERSONAL-ARRANGED-1 P-7)
//      POST /v1/sign/billing/seats (not owner / admin)       403 seat_manage_role_required (per-seat pricing)
//  12. GET  /v1/sign/billing/self-service                   200 every action unavailable,
//      reason SELF_SERVICE_TERMS_NOT_APPROVED (CCP-C7: the designed disabled state, PBD §10;
//      billingApi.selfService of apps/sign-web/src/workspace/api.ts)
//  13. POST /v1/sign/billing/self-service/cancel            503 ESIGN_BILLING_UNAVAILABLE
//      details.reason self_service_terms_not_approved (CCP-C7; billingApi.selfServiceCancel)
//  13a. GET /v1/sign/billing/usage                          200 { enabled: false, period: null }
//      (Sign Feature Parity D-2: metered billing off by default; billingApi.usage)
// Aramo Sign Mobile (M-A3 §3/§5/§6) — the same contracts serve web and mobile:
//  14. GET   /v1/sign/sender/envelopes/{id}                 200 EnvelopeDetail + ETag "{id}.{revision}"
//  15. PATCH /v1/sign/sender/envelopes/{id} (If-Match)      200 sets the sender message
//  16. PATCH /v1/sign/sender/envelopes/{id} (stale If-Match) 412 revision_mismatch
//  17. POST  /v1/sign/sender/contacts                       201 SenderContact
// Privacy Notice 1.1 remediation E-6 — the in-service notice of an upcoming legal version:
// Aramo-Sign-Unified-Product-Amendment-M-A5 §1 / §2 / §7:
//  19. PUT   /v1/sign/sender/envelopes/{id}/recipients (a signer + a copy recipient with its timing)
//  18. GET   /v1/sign/legal/notices                         200 { notices: [] } (nothing announced:
//      the shipped upcoming-change list is empty; legalApi.notices of apps/sign-web/src/workspace/api.ts)
// W2 Inbox Discovery (LOCKED Gate-5 plan A3.1-A3.5, A4 Pact row) — inboxApi / senderApi of
// apps/sign-web/src/workspace/api.ts ("Waiting for me" and Envelopes):
//  20. GET   /v1/sign/inbox                                 200 a discovered item (opaque handle id)
//  21. GET   /v1/sign/inbox                                 200 an upcoming item (my_status upcoming)
//  22. POST  /v1/sign/inbox/{handle}/sign                   200 { signing_url, expires_at }
//  23. POST  /v1/sign/inbox/{handle}/sign (stale handle)    404 inbox_item_not_found
//  24. GET   /v1/sign/sender/envelopes                      200 items carry awaiting_you
//  25. GET   /v1/sign/sender/envelopes                      200 awaiting_you + my_inbox_item_id (handle)
// SIGN-CORRECT-1 (LOCKED 6cb97ccd) §5 — senderApi.correct of apps/sign-web/src/workspace/api.ts:
//  26. POST  /v1/sign/sender/envelopes/{id}/correct (If-Match) 200 — a not-yet-signed recipient's
//      name and email changed; the envelope as corrected, with the correction listed (the seeded
//      sender organization's OPERATOR plan counts as paid, P-3).
// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-10 — formsApi of apps/sign-web/src/workspace/forms-api.ts:
//  27. GET   /v1/sign/sender/forms                     200 { items: [SignForm] } — the sender's published form
//  28. POST  /v1/sign/sender/forms                     201 SignForm — a form from a one-role template, no presets
//      (sign.forms is switched on by the provider for these states only; it ships dark, F-D7).

const provider = new PactV4({
  consumer: 'sign-workspace',
  provider: 'sign-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

// Fixed values — MUST match the per-op seeds in pact/provider/src/verify-sign.ts.
const BASE = '/v1/sign/sender';
const SESSION_COOKIE = 'aramo_access_token_sign=esign-web-pact-session';
const AUTH_HEADERS = { 'X-Aramo-Consumer': 'sign', Cookie: SESSION_COOKIE };
const JSON_HEADERS = { ...AUTH_HEADERS, 'Content-Type': 'application/json' };

const TENANT_ID = 'e5000000-0000-7000-8000-000000000001';
const USER_ID = 'e5000000-0000-7000-8000-000000000002';
// list
const LIST_ENVELOPE_ID = 'e5000000-0000-7000-8000-0000000000a1';
// upload
const UPLOAD_ENVELOPE_ID = 'e5000000-0000-7000-8000-0000000000b1';
// PDF-ATTACH-1 — its own draft envelope (an id no other interaction seeds).
const ATTACH_ENVELOPE_ID = 'e5000000-0000-7000-8000-0000000000b3';
// recipients
const RECIPIENTS_ENVELOPE_ID = 'e5000000-0000-7000-8000-0000000000c1';
// fields (document + recipient)
const FIELDS_ENVELOPE_ID = 'e5000000-0000-7000-8000-0000000000d1';
const FIELDS_DOC_ID = 'e5000000-0000-7000-8000-0000000000d2';
const FIELDS_SIGNER_ID = 'e5000000-0000-7000-8000-0000000000d3';
// send (document + recipient + SIGNATURE field)
const SEND_ENVELOPE_ID = 'e5000000-0000-7000-8000-0000000000e1';
// void (SENT)
const VOID_ENVELOPE_ID = 'e5000000-0000-7000-8000-0000000000f1';
// Sign Mobile — detail + ETag, message with If-Match, stale If-Match. Each a fresh
// fixture: a seeded DRAFT (envelope row + one ledger event) is at revision 2, the
// sender-authored fixture (envelope, document, recipient, field, event) at revision 5.
const ETAG_ENVELOPE_ID = 'e5000000-0000-7000-8000-000000000101';
const MESSAGE_ENVELOPE_ID = 'e5000000-0000-7000-8000-000000000111';
const STALE_ENVELOPE_ID = 'e5000000-0000-7000-8000-000000000121';
// M-A6 §2 — Name and Checkbox authoring: one draft (document + recipient) each.
const CHECKBOX_ENVELOPE_ID = 'e5000000-0000-7000-8000-000000000131';
const NAME_ENVELOPE_ID = 'e5000000-0000-7000-8000-000000000141';
// SIGN-CORRECT-1 — a sent envelope of its own (document + recipient + SIGNATURE field).
const CORRECT_ENVELOPE_ID = 'e5000000-0000-7000-8000-0000000001c1';
const childOf = (envelopeId: string, n: number): string => `${envelopeId.slice(0, -1)}${String(n)}`;

const ISO = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$';
const iso = (example: string) => regex(ISO, example);
const STATUS = '^(DRAFT|SENT|IN_PROGRESS|COMPLETED|DECLINED|VOIDED|EXPIRED)$';

// A minimal, deterministic single-page US-Letter (612x792 pt) PDF.
async function letterPdfBase64(): Promise<string> {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.addPage([612, 792]);
  const bytes = await pdf.save({ useObjectStreams: false });
  return Buffer.from(bytes).toString('base64');
}

// PDF-ATTACH-1 — a one-page PDF carrying an attached file (a Content Credentials manifest).
async function attachedPdfBase64(): Promise<string> {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.addPage([612, 792]);
  const stream = pdf.context.register(pdf.context.flateStream('{"c2pa":"manifest"}', { Type: 'EmbeddedFile', Subtype: 'application/c2pa' }));
  const spec = pdf.context.register(pdf.context.obj({ Type: 'Filespec', F: PDFString.of('Content Credentials'), EF: { F: stream } }));
  pdf.catalog.set(PDFName.of('Names'), pdf.context.obj({ EmbeddedFiles: { Names: [PDFString.of('Content Credentials'), spec] } }));
  pdf.catalog.set(PDFName.of('AF'), pdf.context.obj([spec]));
  return Buffer.from(await pdf.save({ useObjectStreams: false })).toString('base64');
}

// The EnvelopeDetail body (api.ts EnvelopeDetail), with the status pinned.
function detailBody(envelopeId: string, status: string, opts: { documents?: boolean; recipients?: boolean; fields?: boolean; sentAt?: boolean; voidedAt?: boolean }) {
  const doc = {
    id: uuid('e5000000-0000-7000-8000-0000000000d2'),
    title: like('Offer letter'),
    ordinal: integer(1),
    content_type: like('application/pdf'),
    byte_size: integer(1024),
    source_sha256: regex('^[0-9a-f]{64}$', 'a'.repeat(64)),
    field_count: integer(1),
  };
  const recipient = {
    id: uuid('e5000000-0000-7000-8000-0000000000d3'),
    name: like('Jane Doe'),
    email: like('jane@example.com'),
    status: regex('^(PENDING|VIEWED|SIGNED|DECLINED)$', 'PENDING'),
    signing_order: integer(1),
    viewed_at: null,
    signed_at: null,
    declined_at: null,
    decline_reason: null,
  };
  const field = {
    id: uuid('e5000000-0000-7000-8000-0000000000d4'),
    envelope_document_id: uuid('e5000000-0000-7000-8000-0000000000d2'),
    signer_id: uuid('e5000000-0000-7000-8000-0000000000d3'),
    field_type: 'SIGNATURE',
    page_number: integer(0),
    x: like(72),
    y: like(100),
    width: like(180),
    height: like(40),
    required: like(true),
    filled: like(false),
  };
  return {
    id: envelopeId,
    subject: like('Offer letter'),
    status,
    created_at: iso('2026-10-18T10:00:00.000Z'),
    sent_at: opts.sentAt === true ? iso('2026-10-18T10:05:00.000Z') : null,
    completed_at: null,
    declined_at: null,
    voided_at: opts.voidedAt === true ? iso('2026-10-18T10:10:00.000Z') : null,
    expires_at: opts.sentAt === true ? iso('2026-10-25T10:05:00.000Z') : null,
    signing_window_days: integer(7),
    sender: { id: uuid(USER_ID), name: like('Sam Sender') },
    editable: status === 'DRAFT',
    documents: opts.documents === true ? eachLike(doc) : [],
    recipients: opts.recipients === true ? eachLike(recipient) : [],
    fields: opts.fields === true ? eachLike(field) : [],
  };
}

let pdfBase64 = '';

beforeAll(async () => {
  pdfBase64 = await letterPdfBase64();
});

describe('esign-web → GET /v1/sign/sender/context', () => {
  it('resolves the sender workspace context server-side', async () => {
    await provider
      .addInteraction()
      .given('an esign sender session exists')
      .uponReceiving('a sender context read from the Aramo Sign console')
      .withRequest('GET', `${BASE}/context`, (b) => {
        b.headers(AUTH_HEADERS);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          user: { id: uuid(USER_ID), email: like('sam.sender@example.com'), display_name: like('Sam Sender') },
          tenant: { id: uuid(TENANT_ID), name: like('Pact Sign Co'), kind: 'BUSINESS' },
          workspace: 'sign',
          permissions: { read: true, create: true, send: true },
          can_send: true,
          personal_sending_enabled: false,
          organization_url: like('https://pact-sign.aramo.ai/org/profile'),
          app_home_url: like('https://pact-sign.aramo.ai/'),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/context`, { headers: AUTH_HEADERS });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { workspace: string; can_send: boolean; tenant: { kind: string } };
        expect(body.workspace).toBe('sign');
        expect(body.tenant.kind).toBe('BUSINESS');
        expect(body.can_send).toBe(true);
      });
  });
});

describe('esign-web → GET /v1/sign/sender/envelopes', () => {
  it('lists the tenant envelopes with status counts', async () => {
    await provider
      .addInteraction()
      .given('a sender-authored envelope exists', { envelope_id: LIST_ENVELOPE_ID })
      .uponReceiving('an envelope list read from the Aramo Sign console')
      .withRequest('GET', `${BASE}/envelopes`, (b) => {
        b.headers(AUTH_HEADERS);
      })
      .willRespondWith(200, (b) => {
        // Every envelope in the tenant is listed (a business workspace reads the
        // whole tenant), so the item template carries only the fields that are
        // non-null for EVERY lifecycle state; nullable timestamps and the
        // per-envelope recipients array (empty on a fresh draft) are left to the
        // detail interactions below.
        b.jsonBody({
          items: eachLike({
            id: uuid(LIST_ENVELOPE_ID),
            subject: like('Offer letter'),
            status: regex(STATUS, 'DRAFT'),
            created_at: iso('2026-10-18T10:00:00.000Z'),
            last_activity_at: iso('2026-10-18T10:00:00.000Z'),
            document_count: integer(1),
            actions: SENDER_ACTIONS,
          }),
          counts: like({ DRAFT: 1 }),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes`, { headers: AUTH_HEADERS });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: { id: string }[]; counts: Record<string, number> };
        expect(body.items.length).toBeGreaterThan(0);
        expect(typeof body.counts).toBe('object');
      });
  });
});

describe('esign-web → POST /v1/sign/sender/envelopes', () => {
  it('creates a DRAFT envelope', async () => {
    await provider
      .addInteraction()
      .given('an esign sender session exists')
      .uponReceiving('a draft envelope create from the Aramo Sign console')
      .withRequest('POST', `${BASE}/envelopes`, (b) => {
        b.headers(JSON_HEADERS).jsonBody({ subject: 'Offer letter' });
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({ id: uuid('e5000000-0000-7000-8000-0000000000aa'), status: 'DRAFT', subject: 'Offer letter' });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ subject: 'Offer letter' }),
        });
        expect(res.status).toBe(201);
        const body = (await res.json()) as { status: string };
        expect(body.status).toBe('DRAFT');
      });
  });
});

describe('esign-web → POST /v1/sign/sender/envelopes/{id}/documents', () => {
  it('uploads a PDF to a draft envelope and returns its PDF-native page geometry', async () => {
    const upload = { filename: 'offer-letter.pdf', title: 'Offer letter', content_base64: pdfBase64 };
    await provider
      .addInteraction()
      .given('a sender draft envelope exists', { envelope_id: UPLOAD_ENVELOPE_ID })
      .uponReceiving('a PDF upload from the Aramo Sign console')
      .withRequest('POST', `${BASE}/envelopes/${UPLOAD_ENVELOPE_ID}/documents`, (b) => {
        b.headers(JSON_HEADERS).jsonBody(upload);
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({
          id: uuid('e5000000-0000-7000-8000-0000000000b2'),
          title: 'Offer letter',
          ordinal: integer(1),
          byte_size: integer(1024),
          page_count: 1,
          pages: [{ width: 612, height: 792 }],
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${UPLOAD_ENVELOPE_ID}/documents`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify(upload),
        });
        expect(res.status).toBe(201);
        const body = (await res.json()) as { page_count: number; pages: { width: number; height: number }[] };
        expect(body.page_count).toBe(1);
        expect(body.pages[0]).toEqual({ width: 612, height: 792 });
      });
  });
});

describe('esign-web → POST /v1/sign/sender/envelopes/{id}/documents (PDF-ATTACH-1)', () => {
  it('a PDF with an attached file is accepted with the attachment removed, and says how many were removed', async () => {
    const upload = { filename: 'incorporation.pdf', title: 'Incorporation', content_base64: await attachedPdfBase64() };
    await provider
      .addInteraction()
      .given('a sender draft envelope exists', { envelope_id: ATTACH_ENVELOPE_ID })
      .uponReceiving('a PDF upload with an attached file from the Aramo Sign console')
      .withRequest('POST', `${BASE}/envelopes/${ATTACH_ENVELOPE_ID}/documents`, (b) => {
        b.headers(JSON_HEADERS).jsonBody(upload);
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({
          id: uuid('e5000000-0000-7000-8000-0000000000b4'),
          title: 'Incorporation',
          page_count: 1,
          pages: [{ width: 612, height: 792 }],
          attachments_removed: 1,
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${ATTACH_ENVELOPE_ID}/documents`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify(upload),
        });
        expect(res.status).toBe(201);
        const body = (await res.json()) as { attachments_removed?: number };
        expect(body.attachments_removed).toBe(1);
      });
  });
});

describe('esign-web → PUT /v1/sign/sender/envelopes/{id}/recipients', () => {
  it('replaces the draft recipients', async () => {
    const recipients = { recipients: [{ name: 'Jane Doe', email: 'jane@example.com' }] };
    await provider
      .addInteraction()
      .given('a sender draft envelope exists', { envelope_id: RECIPIENTS_ENVELOPE_ID })
      .uponReceiving('a recipients replace from the Aramo Sign console')
      .withRequest('PUT', `${BASE}/envelopes/${RECIPIENTS_ENVELOPE_ID}/recipients`, (b) => {
        b.headers(JSON_HEADERS).jsonBody(recipients);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody(detailBody(RECIPIENTS_ENVELOPE_ID, 'DRAFT', { recipients: true }));
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${RECIPIENTS_ENVELOPE_ID}/recipients`, {
          method: 'PUT',
          headers: JSON_HEADERS,
          body: JSON.stringify(recipients),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { recipients: unknown[] };
        expect(body.recipients.length).toBe(1);
      });
  });
});

// Aramo-Sign-Unified-Product-Amendment-M-A5 §1 / §2 — recipient kinds: a copy
// recipient (with its copy timing) beside a signer; omitted kind = SIGNER.
describe('esign-web → PUT recipients with a copy recipient (M-A5)', () => {
  it('replaces the draft recipients with a signer and a recipient who receives a copy', async () => {
    const recipients = {
      recipients: [
        { name: 'Jane Doe', email: 'jane@example.com', recipient_kind: 'SIGNER', copy_delivery: null },
        { name: 'Casey Copy', email: 'casey@example.com', recipient_kind: 'RECEIVES_COPY', copy_delivery: 'ON_COMPLETION' },
      ],
    };
    await provider
      .addInteraction()
      .given('a sender draft envelope exists', { envelope_id: RECIPIENTS_ENVELOPE_ID })
      .uponReceiving('a recipients replace with a copy recipient from the Aramo Sign console')
      .withRequest('PUT', `${BASE}/envelopes/${RECIPIENTS_ENVELOPE_ID}/recipients`, (b) => {
        b.headers(JSON_HEADERS).jsonBody(recipients);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          id: RECIPIENTS_ENVELOPE_ID,
          status: 'DRAFT',
          recipients: [
            { id: uuid('e5000000-0000-7000-8000-0000000000d4'), name: 'Jane Doe', email: 'jane@example.com', status: 'PENDING', signing_order: 1, recipient_kind: 'SIGNER', copy_delivery: null, assigned_to_me: false, can_remind: false },
            { id: uuid('e5000000-0000-7000-8000-0000000000d5'), name: 'Casey Copy', email: 'casey@example.com', status: 'PENDING', signing_order: 2, recipient_kind: 'RECEIVES_COPY', copy_delivery: 'ON_COMPLETION', assigned_to_me: false, can_remind: false },
          ],
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${RECIPIENTS_ENVELOPE_ID}/recipients`, {
          method: 'PUT',
          headers: JSON_HEADERS,
          body: JSON.stringify(recipients),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { recipients: { recipient_kind: string }[] };
        expect(body.recipients.map((r) => r.recipient_kind)).toEqual(['SIGNER', 'RECEIVES_COPY']);
      });
  });
});

// Aramo-Sign-Multi-Signer-Amendment §5/§8 — several signers, and signing in order.
describe('esign-web → multiple signers', () => {
  it('replaces the draft recipients with three signers (each with its own signing position)', async () => {
    const recipients = {
      recipients: [
        { name: 'Jane Doe', email: 'jane@example.com' },
        { name: 'Raj Patel', email: 'raj@example.com' },
        { name: 'Lee Chen', email: 'lee@example.com' },
      ],
    };
    await provider
      .addInteraction()
      .given('a sender draft envelope exists', { envelope_id: RECIPIENTS_ENVELOPE_ID })
      .uponReceiving('a three-signer recipients replace from the Aramo Sign console')
      .withRequest('PUT', `${BASE}/envelopes/${RECIPIENTS_ENVELOPE_ID}/recipients`, (b) => {
        b.headers(JSON_HEADERS).jsonBody(recipients);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          id: RECIPIENTS_ENVELOPE_ID,
          status: 'DRAFT',
          recipients: eachLike(
            { id: uuid('e5000000-0000-7000-8000-0000000000d3'), name: like('Jane Doe'), email: like('jane@example.com'), status: 'PENDING', signing_order: integer(1) },
            3,
          ),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${RECIPIENTS_ENVELOPE_ID}/recipients`, {
          method: 'PUT',
          headers: JSON_HEADERS,
          body: JSON.stringify(recipients),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { recipients: unknown[] };
        expect(body.recipients.length).toBe(3);
      });
  });

  it('switches a draft to signing in order', async () => {
    await provider
      .addInteraction()
      .given('a sender draft envelope exists', { envelope_id: RECIPIENTS_ENVELOPE_ID })
      .uponReceiving('a routing change to Sign in order from the Aramo Sign console')
      .withRequest('PATCH', `${BASE}/envelopes/${RECIPIENTS_ENVELOPE_ID}`, (b) => {
        b.headers(JSON_HEADERS).jsonBody({ routing_mode: 'SEQUENTIAL' });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ id: RECIPIENTS_ENVELOPE_ID, status: 'DRAFT', routing_mode: 'SEQUENTIAL' });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${RECIPIENTS_ENVELOPE_ID}`, {
          method: 'PATCH',
          headers: JSON_HEADERS,
          body: JSON.stringify({ routing_mode: 'SEQUENTIAL' }),
        });
        expect(res.status).toBe(200);
        expect(((await res.json()) as { routing_mode: string }).routing_mode).toBe('SEQUENTIAL');
      });
  });
});

describe('esign-web → PUT /v1/sign/sender/envelopes/{id}/fields', () => {
  it('replaces the draft fields (PDF-native geometry, validated against the source page)', async () => {
    const fields = {
      fields: [
        {
          envelope_document_id: FIELDS_DOC_ID,
          signer_id: FIELDS_SIGNER_ID,
          field_type: 'SIGNATURE',
          page_number: 0,
          x: 72,
          y: 100,
          width: 180,
          height: 40,
          required: true,
        },
      ],
    };
    await provider
      .addInteraction()
      .given('a sender draft envelope with a document and a recipient exists', { envelope_id: FIELDS_ENVELOPE_ID })
      .uponReceiving('a fields replace from the Aramo Sign console')
      .withRequest('PUT', `${BASE}/envelopes/${FIELDS_ENVELOPE_ID}/fields`, (b) => {
        b.headers(JSON_HEADERS).jsonBody(fields);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody(detailBody(FIELDS_ENVELOPE_ID, 'DRAFT', { documents: true, recipients: true, fields: true }));
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${FIELDS_ENVELOPE_ID}/fields`, {
          method: 'PUT',
          headers: JSON_HEADERS,
          body: JSON.stringify(fields),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { fields: { field_type: string }[] };
        expect(body.fields[0]?.field_type).toBe('SIGNATURE');
      });
  });
});

// M-A6 §2 — the sender authors Name and Checkbox fields with their configuration
// (never a value). The response echoes the stored configuration on each field.
describe('esign-web → PUT /v1/sign/sender/envelopes/{id}/fields (M-A6 Name and Checkbox)', () => {
  it('stores a check box with its label and group', async () => {
    const box = (y: number) => ({
      envelope_document_id: childOf(CHECKBOX_ENVELOPE_ID, 2),
      signer_id: childOf(CHECKBOX_ENVELOPE_ID, 3),
      field_type: 'CHECKBOX',
      page_number: 0,
      x: 72,
      y,
      width: 14,
      height: 14,
      required: true,
      label: 'Option',
      group_key: 'plan',
      group_rule: 'SELECT_ONE',
    });
    const body = { fields: [box(100), box(130)] };
    await provider
      .addInteraction()
      .given('a sender draft envelope with a document and a recipient exists', { envelope_id: CHECKBOX_ENVELOPE_ID })
      .uponReceiving('a check box fields replace from the Aramo Sign console')
      .withRequest('PUT', `${BASE}/envelopes/${CHECKBOX_ENVELOPE_ID}/fields`, (b) => {
        b.headers(JSON_HEADERS).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          id: CHECKBOX_ENVELOPE_ID,
          status: 'DRAFT',
          fields: eachLike({
            id: uuid(childOf(CHECKBOX_ENVELOPE_ID, 4)),
            field_type: 'CHECKBOX',
            required: true,
            filled: false,
            label: 'Option',
            group_key: 'plan',
            group_rule: 'SELECT_ONE',
            min_selected: null,
            name_mode: null,
          }, 2),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${CHECKBOX_ENVELOPE_ID}/fields`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) });
        expect(res.status).toBe(200);
        const out = (await res.json()) as { fields: { group_rule: string }[] };
        expect(out.fields[0]?.group_rule).toBe('SELECT_ONE');
      });
  });

  it('stores a name field filled from the signer profile', async () => {
    const body = {
      fields: [
        {
          envelope_document_id: childOf(NAME_ENVELOPE_ID, 2),
          signer_id: childOf(NAME_ENVELOPE_ID, 3),
          field_type: 'SIGNER_NAME',
          page_number: 0,
          x: 72,
          y: 100,
          width: 200,
          height: 22,
          required: true,
          name_mode: 'SIGNER_PROFILE',
        },
      ],
    };
    await provider
      .addInteraction()
      .given('a sender draft envelope with a document and a recipient exists', { envelope_id: NAME_ENVELOPE_ID })
      .uponReceiving('a name field replace from the Aramo Sign console')
      .withRequest('PUT', `${BASE}/envelopes/${NAME_ENVELOPE_ID}/fields`, (b) => {
        b.headers(JSON_HEADERS).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          id: NAME_ENVELOPE_ID,
          status: 'DRAFT',
          fields: eachLike({
            id: uuid(childOf(NAME_ENVELOPE_ID, 4)),
            field_type: 'SIGNER_NAME',
            name_mode: 'SIGNER_PROFILE',
            label: null,
            group_key: null,
            group_rule: null,
            min_selected: null,
          }),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${NAME_ENVELOPE_ID}/fields`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) });
        expect(res.status).toBe(200);
        const out = (await res.json()) as { fields: { name_mode: string }[] };
        expect(out.fields[0]?.name_mode).toBe('SIGNER_PROFILE');
      });
  });
});

describe('esign-web → POST /v1/sign/sender/envelopes/{id}/send', () => {
  it('sends a ready draft envelope', async () => {
    await provider
      .addInteraction()
      .given('a sender draft envelope is ready to send', { envelope_id: SEND_ENVELOPE_ID })
      .uponReceiving('a send from the Aramo Sign console')
      .withRequest('POST', `${BASE}/envelopes/${SEND_ENVELOPE_ID}/send`, (b) => {
        b.headers(JSON_HEADERS).jsonBody({});
      })
      .willRespondWith(200, (b) => {
        b.jsonBody(detailBody(SEND_ENVELOPE_ID, 'SENT', { documents: true, recipients: true, fields: true, sentAt: true }));
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${SEND_ENVELOPE_ID}/send`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { status: string };
        expect(body.status).toBe('SENT');
      });
  });
});

describe('esign-web → POST /v1/sign/sender/envelopes/{id}/void', () => {
  it('voids a sent envelope with a reason', async () => {
    await provider
      .addInteraction()
      .given('a sent sender envelope exists', { envelope_id: VOID_ENVELOPE_ID })
      .uponReceiving('a void from the Aramo Sign console')
      .withRequest('POST', `${BASE}/envelopes/${VOID_ENVELOPE_ID}/void`, (b) => {
        b.headers(JSON_HEADERS).jsonBody({ reason: 'Sent to the wrong recipient' });
      })
      .willRespondWith(200, (b) => {
        b.jsonBody(detailBody(VOID_ENVELOPE_ID, 'VOIDED', { documents: true, recipients: true, fields: true, sentAt: true, voidedAt: true }));
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${VOID_ENVELOPE_ID}/void`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ reason: 'Sent to the wrong recipient' }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { status: string };
        expect(body.status).toBe('VOIDED');
      });
  });
});

describe('sign-workspace → POST /v1/sign/sender/envelopes/{id}/correct (SIGN-CORRECT-1)', () => {
  it('changes the name and email of a recipient who has not signed, with If-Match', async () => {
    const etag = `"${CORRECT_ENVELOPE_ID}.5"`;
    const signerId = childOf(CORRECT_ENVELOPE_ID, 3);
    const body = { operations: [{ op: 'change', signer_id: signerId, name: 'Jane Roe', email: 'jane.roe@example.com' }] };
    await provider
      .addInteraction()
      .given('a sent sender envelope exists', { envelope_id: CORRECT_ENVELOPE_ID })
      .uponReceiving('a recipient correction from the Aramo Sign console')
      .withRequest('POST', `${BASE}/envelopes/${CORRECT_ENVELOPE_ID}/correct`, (b) => {
        b.headers({ ...JSON_HEADERS, 'If-Match': etag }).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.headers({ ETag: regex(`^"${CORRECT_ENVELOPE_ID}\\.\\d+"$`, `"${CORRECT_ENVELOPE_ID}.6"`) });
        b.jsonBody({
          id: CORRECT_ENVELOPE_ID,
          status: 'SENT',
          revision: integer(6),
          actions: SENDER_ACTIONS,
          recipients: eachLike({
            id: uuid(signerId),
            name: like('Jane Roe'),
            email: like('jane.roe@example.com'),
            status: regex('^(PENDING|VIEWED|SIGNED|DECLINED)$', 'PENDING'),
            can_correct: boolean(true),
          }),
          corrections: eachLike({
            signer_id: uuid(signerId),
            operation: regex('^(CHANGED|REMOVED|ADDED)$', 'CHANGED'),
            to_name: like('Jane Roe'),
            to_email: like('jane.roe@example.com'),
            corrected_at: regex('^\\d{4}-\\d{2}-\\d{2}T.*Z$', '2026-12-02T10:00:00.000Z'),
          }),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${CORRECT_ENVELOPE_ID}/correct`, {
          method: 'POST',
          headers: { ...JSON_HEADERS, 'If-Match': etag },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(200);
        const out = (await res.json()) as { corrections: Array<{ operation: string }> };
        expect(out.corrections[0]?.operation).toBe('CHANGED');
      });
  });
});

describe('Sign Mobile → GET /v1/sign/sender/envelopes/{id} (ETag)', () => {
  it('returns the revision validator, the sender message and the two expiry fields', async () => {
    await provider
      .addInteraction()
      .given('a sender-authored envelope exists', { envelope_id: ETAG_ENVELOPE_ID })
      .uponReceiving('an envelope detail read with its ETag')
      .withRequest('GET', `${BASE}/envelopes/${ETAG_ENVELOPE_ID}`, (b) => {
        b.headers(AUTH_HEADERS);
      })
      .willRespondWith(200, (b) => {
        b.headers({ ETag: regex(`^"${ETAG_ENVELOPE_ID}\\.\\d+"$`, `"${ETAG_ENVELOPE_ID}.5"`) });
        b.jsonBody({
          ...detailBody(ETAG_ENVELOPE_ID, 'DRAFT', { documents: true, recipients: true, fields: true }),
          actions: SENDER_ACTIONS,
          revision: integer(5),
          message: null,
          signing_link_valid_days: 7,
          envelope_expires_at: null,
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${ETAG_ENVELOPE_ID}`, { headers: AUTH_HEADERS });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { revision: number };
        expect(res.headers.get('etag')).toBe(`"${ETAG_ENVELOPE_ID}.${body.revision}"`);
      });
  });
});

describe('Sign Mobile → PATCH /v1/sign/sender/envelopes/{id} (If-Match)', () => {
  it('sets the sender message on a draft when If-Match is current', async () => {
    const etag = `"${MESSAGE_ENVELOPE_ID}.2"`;
    await provider
      .addInteraction()
      .given('a sender draft envelope exists', { envelope_id: MESSAGE_ENVELOPE_ID })
      .uponReceiving('a sender message change with a current If-Match')
      .withRequest('PATCH', `${BASE}/envelopes/${MESSAGE_ENVELOPE_ID}`, (b) => {
        b.headers({ ...JSON_HEADERS, 'If-Match': etag }).jsonBody({ message: 'Please sign by Friday.' });
      })
      .willRespondWith(200, (b) => {
        b.headers({ ETag: regex(`^"${MESSAGE_ENVELOPE_ID}\\.\\d+"$`, `"${MESSAGE_ENVELOPE_ID}.3"`) });
        b.jsonBody({ id: MESSAGE_ENVELOPE_ID, status: 'DRAFT', message: 'Please sign by Friday.', revision: integer(3) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${MESSAGE_ENVELOPE_ID}`, {
          method: 'PATCH',
          headers: { ...JSON_HEADERS, 'If-Match': etag },
          body: JSON.stringify({ message: 'Please sign by Friday.' }),
        });
        expect(res.status).toBe(200);
        expect(((await res.json()) as { message: string }).message).toBe('Please sign by Friday.');
      });
  });

  it('refuses a stale If-Match with 412 revision_mismatch and the current revision', async () => {
    const stale = `"${STALE_ENVELOPE_ID}.1"`;
    await provider
      .addInteraction()
      .given('a sender draft envelope exists', { envelope_id: STALE_ENVELOPE_ID })
      .uponReceiving('a draft change with a stale If-Match')
      .withRequest('PATCH', `${BASE}/envelopes/${STALE_ENVELOPE_ID}`, (b) => {
        b.headers({ ...JSON_HEADERS, 'If-Match': stale }).jsonBody({ subject: 'Renamed' });
      })
      .willRespondWith(412, (b) => {
        b.jsonBody({
          error: {
            code: 'INVALID_REQUEST',
            message: like('This envelope changed since you last read it. Reload and try again.'),
            request_id: like('req-1'),
            details: { reason: 'revision_mismatch', current_revision: integer(2) },
          },
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes/${STALE_ENVELOPE_ID}`, {
          method: 'PATCH',
          headers: { ...JSON_HEADERS, 'If-Match': stale },
          body: JSON.stringify({ subject: 'Renamed' }),
        });
        expect(res.status).toBe(412);
        expect(((await res.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe('revision_mismatch');
      });
  });
});

describe('Sign Mobile → /v1/sign/sender/contacts (saved contacts)', () => {
  it('saves a private contact', async () => {
    const body = { name: 'Priya Nair', email: 'priya.contact@example.com', organization: 'Northwind' };
    await provider
      .addInteraction()
      .given('an esign sender session exists')
      .uponReceiving('a saved contact create from the Aramo Sign console')
      .withRequest('POST', `${BASE}/contacts`, (b) => {
        b.headers(JSON_HEADERS).jsonBody(body);
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({
          id: uuid('e5000000-0000-7000-8000-000000000201'),
          name: 'Priya Nair',
          email: 'priya.contact@example.com',
          organization: 'Northwind',
          source: 'saved',
          created_at: iso('2026-10-25T10:00:00.000Z'),
          updated_at: iso('2026-10-25T10:00:00.000Z'),
          last_used_at: null,
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/contacts`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });
        expect(res.status).toBe(201);
        expect(((await res.json()) as { source: string }).source).toBe('saved');
      });
  });

});

describe('esign-web → GET /v1/sign/sender/envelopes (no session)', () => {
  it('is refused with AUTH_REQUIRED when no esign session cookie is present', async () => {
    await provider
      .addInteraction()
      .uponReceiving('an envelope list read without an esign session')
      .withRequest('GET', `${BASE}/envelopes`, (b) => {
        b.headers({ 'X-Aramo-Consumer': 'sign' });
      })
      .willRespondWith(401, (b) => {
        b.jsonBody({
          error: {
            code: 'AUTH_REQUIRED',
            message: like('Authorization required'),
            request_id: like('req-1'),
            details: like({}),
          },
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes`, { headers: { 'X-Aramo-Consumer': 'sign' } });
        expect(res.status).toBe(401);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe('AUTH_REQUIRED');
      });
  });
});

// CCP-A6 (Conversion Rule C-1, C-4) — a tenant holding an open governed (MANUAL, Aramo-managed)
// Sign subscription: the billing owner's self-service checkout is refused with the NEW typed
// refusal (never ALREADY_SUBSCRIBED, whose meaning stays "an open self-service row"). The
// billing owner is a DISTINCT seeded principal (placeholder cookie value below; the verifier
// swaps in its real token). No provider call is made: the refusal precedes every side effect.
const BILLING_OWNER_COOKIE = 'aramo_access_token_sign=sign-workspace-pact-billing-owner';
describe('sign-workspace → POST /v1/sign/billing/checkout (governed subscription open)', () => {
  it('is refused 409 ESIGN_BILLING_CONFLICT reason governed_subscription_open', async () => {
    const headers = { 'X-Aramo-Consumer': 'sign', Cookie: BILLING_OWNER_COOKIE, 'Content-Type': 'application/json' };
    const body = { plan_key: 'aramo-sign-standard-business-v1', accept_terms: true };
    await provider
      .addInteraction()
      .given('a business tenant holds a governed Aramo-managed Sign subscription')
      .uponReceiving('a self-service checkout by the billing owner of a tenant with a governed subscription')
      .withRequest('POST', '/v1/sign/billing/checkout', (b) => {
        b.headers(headers).jsonBody(body);
      })
      .willRespondWith(409, (b) => {
        b.jsonBody({
          error: {
            code: 'ESIGN_BILLING_CONFLICT',
            message: like('Your organization’s subscription is managed by Aramo. Contact Aramo to change it.'),
            request_id: like('req-1'),
            details: { reason: 'governed_subscription_open' },
          },
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/billing/checkout`, { method: 'POST', headers, body: JSON.stringify(body) });
        expect(res.status).toBe(409);
        const out = (await res.json()) as { error: { code: string; details: { reason: string } } };
        expect(out.error.details.reason).toBe('governed_subscription_open');
      });
  });
});

// Sign Monthly and Annual-Commitment Pricing Directive v1.0 (LOCKED 2026-11-15) §3.3 / §3.6 — the checkout
// request carries the billing term (MONTHLY | ANNUAL_COMMIT; omitted = the plan's default term). Anything else
// is refused 400 term_invalid before the lifecycle (no intent, no provider call). Same billing owner as above.
describe('sign-workspace → POST /v1/sign/billing/checkout (billing term not a term)', () => {
  it('is refused 400 VALIDATION_ERROR reason term_invalid', async () => {
    const headers = { 'X-Aramo-Consumer': 'sign', Cookie: BILLING_OWNER_COOKIE, 'Content-Type': 'application/json' };
    const body = { plan_key: 'aramo-sign-standard-business-v1', accept_terms: true, term: 'YEARLY' };
    await provider
      .addInteraction()
      .given('a business tenant holds a governed Aramo-managed Sign subscription')
      .uponReceiving('a self-service checkout naming a billing term that is not MONTHLY or ANNUAL_COMMIT')
      .withRequest('POST', '/v1/sign/billing/checkout', (b) => {
        b.headers(headers).jsonBody(body);
      })
      .willRespondWith(400, (b) => {
        b.jsonBody({
          error: {
            code: 'VALIDATION_ERROR',
            message: like('term must be MONTHLY or ANNUAL_COMMIT'),
            request_id: like('req-1'),
            details: { reason: 'term_invalid' },
          },
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/billing/checkout`, { method: 'POST', headers, body: JSON.stringify(body) });
        expect(res.status).toBe(400);
        const out = (await res.json()) as { error: { code: string; details: { reason: string } } };
        expect(out.error.details.reason).toBe('term_invalid');
      });
  });
});

// CCP-A6-R (Conversion Rule C-8; Architect disposition TD-A6-12) — a held self-service activation
// reaches the tenant's billing owner as a SAFE pending state only: the account read keeps the
// governed subscription as it is and adds `pending_activation` with the fixed support copy; no
// flag, reason or contract detail is exposed, and nothing reports an activation.
describe('sign-workspace → GET /v1/sign/billing/account (held activation)', () => {
  it('returns the governed subscription and the safe pending_activation state', async () => {
    const headers = { 'X-Aramo-Consumer': 'sign', Cookie: BILLING_OWNER_COOKIE };
    await provider
      .addInteraction()
      .given('a business tenant with a governed subscription has a held self-service activation')
      .uponReceiving('a billing account read by the billing owner of a tenant with a held activation')
      .withRequest('GET', '/v1/sign/billing/account', (b) => {
        b.headers(headers);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          // CCP-PERSONAL-ARRANGED-1 P-7 — a governed row with no arrangement: arranged false.
          subscription: { plan_key: 'aramo-sign-included-v1', source: 'MANUAL', status: 'ACTIVE', arranged: false },
          pending_activation: { state: 'PENDING', message: 'Subscription activation pending — contact support' },
          // CCP-C5 — the designed disabled tax state.
          tax: { enabled: false, reason: 'STRIPE_TAX_NOT_REGISTERED' },
          tenant_kind: 'BUSINESS',
          can_manage_billing: true,
          // Sign Business per-seat pricing — a governed per-organization subscription: no seats to manage.
          price_unit: 'ACCOUNT',
          seats: null,
          can_manage_seats: false,
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/billing/account`, { headers });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { pending_activation: { state: string } };
        expect(body.pending_activation.state).toBe('PENDING');
      });
  });
});

// CCP-PERSONAL-ARRANGED-1 P-7 — a plan arranged with Aramo: the account read says `arranged: true` and derives
// no price, commitment or term from the plan version (the client shows "arranged with Aramo").
describe('sign-workspace → GET /v1/sign/billing/account (plan arranged with Aramo)', () => {
  it('returns arranged true with no list price, commitment or term', async () => {
    const headers = { 'X-Aramo-Consumer': 'sign', Cookie: BILLING_OWNER_COOKIE };
    await provider
      .addInteraction()
      .given('a business tenant holds an Aramo-arranged Sign subscription')
      .uponReceiving('a billing account read by the billing owner of a tenant whose plan is arranged with Aramo')
      .withRequest('GET', '/v1/sign/billing/account', (b) => {
        b.headers(headers);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          subscription: { source: 'MANUAL', status: 'ACTIVE', arranged: true, list_price: null, commitment_months: null, term: null },
          tenant_kind: 'BUSINESS',
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/billing/account`, { headers });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { subscription: { arranged: boolean } };
        expect(body.subscription.arranged).toBe(true);
      });
  });
});

// Sign Business per-seat pricing (directive v1.0 §3.3.3, O-3) — only the organization owner or an
// admin (tenant_owner / tenant_admin) changes the seats: a billing principal without an organization
// role is refused 403 seat_manage_role_required before any seat or provider read.
describe('sign-workspace → POST /v1/sign/billing/seats (not the owner or an admin)', () => {
  it('is refused 403 INSUFFICIENT_PERMISSIONS reason seat_manage_role_required', async () => {
    const headers = { 'X-Aramo-Consumer': 'sign', Cookie: BILLING_OWNER_COOKIE, 'Content-Type': 'application/json' };
    const body = { seats: 3 };
    await provider
      .addInteraction()
      .given('a business tenant holds a governed Aramo-managed Sign subscription')
      .uponReceiving('a seat change by a billing principal who is not the organization owner or an admin')
      .withRequest('POST', '/v1/sign/billing/seats', (b) => {
        b.headers(headers).jsonBody(body);
      })
      .willRespondWith(403, (b) => {
        b.jsonBody({
          error: {
            code: 'INSUFFICIENT_PERMISSIONS',
            message: like('Only the organization owner or an admin can change seats'),
            request_id: like('req-1'),
            details: { reason: 'seat_manage_role_required' },
          },
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/billing/seats`, { method: 'POST', headers, body: JSON.stringify(body) });
        expect(res.status).toBe(403);
        const out = (await res.json()) as { error: { details: { reason: string } } };
        expect(out.error.details.reason).toBe('seat_manage_role_required');
      });
  });
});

// CCP-C7 (PBD §5.2 row C7, §10) — tenant self-service for a governed tenant. Since ToS v2.0 took
// effect (2026-11-02 12:00 EST) the shipped legal registry has APPROVED Sign terms in force, so the
// terms gate passes and the governed-subscription gate answers: the view offers no action and names
// the stable reason; the owner's cancel is refused before any write or provider call. The terms
// version and URL are matched by type so a later ToS version does not break the contract.
describe('sign-workspace → GET /v1/sign/billing/self-service (governed subscription open)', () => {
  it('returns every self-service action unavailable with reason GOVERNED_SUBSCRIPTION_OPEN', async () => {
    const headers = { 'X-Aramo-Consumer': 'sign', Cookie: BILLING_OWNER_COOKIE };
    const off = { available: false, reason: 'GOVERNED_SUBSCRIPTION_OPEN' };
    await provider
      .addInteraction()
      .given('a business tenant holds a governed Aramo-managed Sign subscription')
      .uponReceiving('a self-service billing read by the billing owner of a tenant with a governed subscription')
      .withRequest('GET', '/v1/sign/billing/self-service', (b) => {
        b.headers(headers);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          product_key: 'sign',
          terms: {
            state: 'APPROVED',
            document_key: 'sign.terms_of_service',
            version: like('2.0'),
            url: like('https://sign.aramo.ai/legal/terms-of-service/2.0'),
          },
          pending_provider: false,
          actions: { cancel: off, upgrade: off },
          can_manage_billing: true,
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/billing/self-service`, { headers });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { actions: { cancel: { available: boolean } } };
        expect(body.actions.cancel.available).toBe(false);
      });
  });
});

describe('sign-workspace → POST /v1/sign/billing/self-service/cancel (governed subscription open)', () => {
  it('is refused 409 ESIGN_BILLING_CONFLICT reason governed_subscription_open', async () => {
    const headers = { 'X-Aramo-Consumer': 'sign', Cookie: BILLING_OWNER_COOKIE, 'Content-Type': 'application/json' };
    await provider
      .addInteraction()
      .given('a business tenant holds a governed Aramo-managed Sign subscription')
      .uponReceiving('a self-service cancel by the billing owner of a tenant with a governed subscription')
      .withRequest('POST', '/v1/sign/billing/self-service/cancel', (b) => {
        b.headers(headers).jsonBody({});
      })
      .willRespondWith(409, (b) => {
        b.jsonBody({
          error: {
            code: 'ESIGN_BILLING_CONFLICT',
            message: like('Your organization’s subscription is managed by Aramo. Contact Aramo to change it.'),
            request_id: like('req-1'),
            details: { reason: 'governed_subscription_open' },
          },
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/billing/self-service/cancel`, { method: 'POST', headers, body: '{}' });
        expect(res.status).toBe(409);
        const out = (await res.json()) as { error: { details: { reason: string } } };
        expect(out.error.details.reason).toBe('governed_subscription_open');
      });
  });
});

// Sign Feature Parity D-2 (A1) — the metered-usage read while metered billing is off (the shipped
// default, SIGN_USAGE_BILLING_ENABLED unset): no period, nothing for the console to show
// (billingApi.usage of apps/sign-web/src/workspace/api.ts).
describe('sign-workspace → GET /v1/sign/billing/usage (metered billing off)', () => {
  it('answers enabled false with no period', async () => {
    const headers = { 'X-Aramo-Consumer': 'sign', Cookie: BILLING_OWNER_COOKIE };
    await provider
      .addInteraction()
      .given('a business tenant holds a governed Aramo-managed Sign subscription')
      .uponReceiving('a metered-usage read by the billing owner while metered billing is off')
      .withRequest('GET', '/v1/sign/billing/usage', (b) => {
        b.headers(headers);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ enabled: false, period: null });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/billing/usage`, { headers });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ enabled: false, period: null });
      });
  });
});

describe('sign-workspace → GET /v1/sign/legal/notices (nothing announced)', () => {
  it('answers an empty notice list while no upcoming legal version is announced', async () => {
    await provider
      .addInteraction()
      .given('an esign sender session exists')
      .uponReceiving('an upcoming legal-version notice read from the Aramo Sign workspace')
      .withRequest('GET', '/v1/sign/legal/notices', (b) => {
        b.headers(AUTH_HEADERS);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ notices: [] });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/legal/notices`, { headers: AUTH_HEADERS });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ notices: [] });
      });
  });
});

// W2 — each recipient-side state signs in its OWN user (pact/provider/src/verify-sign.ts).
const DISCOVERED_HEADERS = { 'X-Aramo-Consumer': 'sign', Cookie: 'aramo_access_token_sign=sign-workspace-pact-discovered' };
const UPCOMING_HEADERS = { 'X-Aramo-Consumer': 'sign', Cookie: 'aramo_access_token_sign=sign-workspace-pact-upcoming' };
// A discovered item's id is an opaque base64url handle (never a uuid); the example is shape only.
const HANDLE = '^[A-Za-z0-9_-]{40,}$';
const EXAMPLE_HANDLE = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8w';
const AWAITING_ENVELOPE_ID = 'e6b20000-0000-7000-8000-0000000000a1';
// State 5 — Ava's only envelope waits for her own discovered step; her own placeholder.
const AWAITING_ITEM_ENVELOPE_ID = 'e6b20000-0000-7000-8000-0000000000d1';
const AWAITING_HEADERS = { 'X-Aramo-Consumer': 'sign', Cookie: 'aramo_access_token_sign=sign-workspace-pact-awaiting' };

describe('sign-web → GET /v1/sign/inbox (W2 discovery)', () => {
  it('lists a document sent to the verified account email as a discovered item', async () => {
    await provider
      .addInteraction()
      .given('a sign user has a discovered document waiting in the inbox')
      .uponReceiving('a Waiting for me read with a discovered item')
      .withRequest('GET', '/v1/sign/inbox', (b) => {
        b.headers(DISCOVERED_HEADERS);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          waiting: eachLike({
            id: regex(HANDLE, EXAMPLE_HANDLE),
            source: 'discovered',
            i_am_sender: boolean(false),
            subject: like('Discovered agreement'),
            envelope_status: 'SENT',
            my_status: 'PENDING',
            sent_at: iso('2026-11-03T10:00:00.000Z'),
            can_sign: true,
            can_download: false,
          }),
          completed: [],
          other: [],
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/inbox`, { headers: DISCOVERED_HEADERS });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { waiting: { source: string }[] };
        expect(body.waiting[0]?.source).toBe('discovered');
      });
  });

  it('lists a later-turn document as upcoming (can_sign false)', async () => {
    await provider
      .addInteraction()
      .given('a sign user has an upcoming document in the inbox')
      .uponReceiving('a Waiting for me read with an upcoming item')
      .withRequest('GET', '/v1/sign/inbox', (b) => {
        b.headers(UPCOMING_HEADERS);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          waiting: eachLike({
            id: like(EXAMPLE_HANDLE),
            source: 'discovered',
            i_am_sender: boolean(false),
            subject: like('Sequential agreement'),
            envelope_status: 'SENT',
            my_status: 'upcoming',
            can_sign: false,
            can_download: false,
          }),
          completed: [],
          other: [],
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/inbox`, { headers: UPCOMING_HEADERS });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { waiting: { my_status: string; can_sign: boolean }[] };
        expect(body.waiting[0]).toMatchObject({ my_status: 'upcoming', can_sign: false });
      });
  });
});

describe('sign-web → POST /v1/sign/inbox/{handle}/sign (W2 discovery)', () => {
  it('mints an inbox signing session from a discovered item handle', async () => {
    await provider
      .addInteraction()
      .given('a sign user has a discovered document to sign')
      .uponReceiving('a Waiting for me sign from a discovered item handle')
      .withRequest('POST', fromProviderState('/v1/sign/inbox/${inbox_handle}/sign', `/v1/sign/inbox/${EXAMPLE_HANDLE}/sign`), (b) => {
        b.headers(DISCOVERED_HEADERS);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          signing_url: regex('^https://[^/]+/s/[A-Za-z0-9_-]{32,256}$', 'https://sign.aramo.ai/s/abcdefghijklmnopqrstuvwxyz0123456789'),
          expires_at: iso('2026-11-03T10:30:00.000Z'),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/inbox/${EXAMPLE_HANDLE}/sign`, { method: 'POST', headers: DISCOVERED_HEADERS });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { signing_url: string };
        expect(body.signing_url).toMatch(/\/s\//);
      });
  });

  it('refuses a stale or foreign handle with 404 inbox_item_not_found', async () => {
    await provider
      .addInteraction()
      .given('a sign user has a discovered document waiting in the inbox')
      .uponReceiving('a Waiting for me sign from a stale item handle')
      .withRequest('POST', '/v1/sign/inbox/not-a-real-handle/sign', (b) => {
        b.headers(DISCOVERED_HEADERS);
      })
      .willRespondWith(404, (b) => {
        b.jsonBody({ error: { code: like('NOT_FOUND'), message: like('message'), request_id: like('req-1'), details: { reason: 'inbox_item_not_found' } } });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}/v1/sign/inbox/not-a-real-handle/sign`, { method: 'POST', headers: DISCOVERED_HEADERS });
        expect(res.status).toBe(404);
        const body = (await res.json()) as { error: { details: { reason: string } } };
        expect(body.error.details.reason).toBe('inbox_item_not_found');
      });
  });
});

describe('sign-web → GET /v1/sign/sender/envelopes (W2 awaiting_you)', () => {
  it('marks an envelope waiting only for the signed-in sender', async () => {
    await provider
      .addInteraction()
      .given('a sender envelope is awaiting the signed-in sender')
      .uponReceiving('an envelope list read with awaiting_you from the Aramo Sign console')
      .withRequest('GET', `${BASE}/envelopes`, (b) => {
        b.headers(AUTH_HEADERS);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          items: eachLike({
            id: uuid(AWAITING_ENVELOPE_ID),
            subject: like('Self-sent agreement'),
            status: regex(STATUS, 'SENT'),
            created_at: iso('2026-11-03T10:00:00.000Z'),
            document_count: integer(1),
            awaiting_you: boolean(true),
          }),
          counts: like({ SENT: 1 }),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes`, { headers: AUTH_HEADERS });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: { awaiting_you: boolean }[] };
        expect(typeof body.items[0]?.awaiting_you).toBe('boolean');
      });
  });
});

describe('sign-web → GET /v1/sign/sender/envelopes (W2 my_inbox_item_id)', () => {
  it('names the signed-in sender’s own inbox item for an envelope waiting for them', async () => {
    await provider
      .addInteraction()
      .given('a sender envelope is awaiting the signed-in sender with an inbox item')
      .uponReceiving('an envelope list read with my_inbox_item_id from the Aramo Sign console')
      .withRequest('GET', `${BASE}/envelopes`, (b) => {
        b.headers(AWAITING_HEADERS);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          items: eachLike({
            id: uuid(AWAITING_ITEM_ENVELOPE_ID),
            subject: like('Self-sent agreement'),
            status: 'SENT',
            created_at: iso('2026-11-03T10:00:00.000Z'),
            document_count: integer(1),
            awaiting_you: true,
            my_inbox_item_id: regex(HANDLE, EXAMPLE_HANDLE),
          }),
          counts: like({ SENT: 1 }),
        });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/envelopes`, { headers: AWAITING_HEADERS });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: { awaiting_you: boolean; my_inbox_item_id: string | null }[] };
        expect(body.items[0]?.awaiting_you).toBe(true);
        expect(typeof body.items[0]?.my_inbox_item_id).toBe('string');
      });
  });
});

afterAll(() => undefined);

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-10 — the sender's forms. MUST match the form and the form
// template seeded by pact/provider/src/verify-sign.ts.
const FORM_ID = 'e5f00000-0000-7000-8000-000000000001';
const FORM_TEMPLATE_ID = 'e5f00000-0000-7000-8000-000000000011';
const FORM_TEMPLATE_VERSION_ID = 'e5f00000-0000-7000-8000-000000000012';
const FORM_VIEW = {
  id: uuid(FORM_ID),
  name: like('Volunteer waiver'),
  template_id: uuid(FORM_TEMPLATE_ID),
  template_name: like('Volunteer waiver'),
  template_version_id: uuid(FORM_TEMPLATE_VERSION_ID),
  newer_template_version: boolean(false),
  respondent_role_key: like('participant'),
  recipients: [],
  cc: [],
  values: {},
  routing_mode: regex('^(PARALLEL|SEQUENTIAL)$', 'SEQUENTIAL'),
  max_responses: integer(100),
  responses_used: integer(0),
  valid_until: null,
  duplicate_window_days: integer(7),
  status: regex('^(ACTIVE|PAUSED|EXPIRED|LIMIT_REACHED|CLOSED)$', 'ACTIVE'),
  pause_reason: null,
  link_url: regex('^https://\\S+/f/[A-Za-z0-9_-]{43}$', `https://sign.aramo.ai/f/${'pactSignForms1LinkToken'.padEnd(43, '0')}`),
  owner_user_id: uuid(USER_ID),
  mine: boolean(true),
  created_at: iso('2026-12-16T10:00:00.000Z'),
  updated_at: iso('2026-12-16T10:00:00.000Z'),
};

describe('sign-workspace → GET /v1/sign/sender/forms (FORMS-1)', () => {
  it("lists the sender's published forms", async () => {
    await provider
      .addInteraction()
      .given('a published form is accepting responses')
      .uponReceiving('a form list read from the Aramo Sign console')
      .withRequest('GET', `${BASE}/forms`, (b) => {
        b.headers(AUTH_HEADERS);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ items: eachLike(FORM_VIEW) });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/forms`, { headers: AUTH_HEADERS });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: { id: string }[] };
        expect(body.items.length).toBeGreaterThan(0);
      });
  });
});

describe('sign-workspace → POST /v1/sign/sender/forms (FORMS-1)', () => {
  it('publishes a template as a form', async () => {
    const input = {
      name: 'Volunteer waiver',
      template_id: FORM_TEMPLATE_ID,
      recipients: [],
      cc: [],
      values: {},
      routing_mode: 'SEQUENTIAL',
      max_responses: 100,
      valid_until: null,
      duplicate_window_days: 7,
    };
    await provider
      .addInteraction()
      .given('a form template is available to the sender')
      .uponReceiving('a form create from the Aramo Sign console')
      .withRequest('POST', `${BASE}/forms`, (b) => {
        b.headers(JSON_HEADERS).jsonBody(input);
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({ ...FORM_VIEW, id: uuid('e5f00000-0000-7000-8000-0000000000aa') });
      })
      .executeTest(async (mock) => {
        const res = await fetch(`${mock.url}${BASE}/forms`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(input) });
        expect(res.status).toBe(201);
        const body = (await res.json()) as { template_id: string; status: string };
        expect(body.template_id).toBe(FORM_TEMPLATE_ID);
        expect(body.status).toBe('ACTIVE');
      });
  });
});
