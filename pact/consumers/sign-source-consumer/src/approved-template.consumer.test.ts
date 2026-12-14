import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  DOCUMENTS_APPROVED_TEMPLATE_PATH,
  DOCUMENTS_S2S_BODY_DIGEST_PARAM,
  ESIGN_S2S_SIGNATURE_HEADER,
  ESIGN_S2S_TIMESTAMP_HEADER,
  buildApprovedTemplateRequest,
  documentsS2sBodyDigest,
  isApprovedTemplateResponseV1,
  type ApprovedTemplateRequestV1,
} from '@aramo/documents-contracts';

const { like, eachLike, regex } = MatchersV3;

// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-1 — Aramo Sign on
// the ONE approved-template contract (no Sign-only copy): POST /internal/documents/templates/approved,
// product `sign`, the user's chosen `template_id`, signed with Sign's existing aramo-sign-s2s-v1 and
// the body bound by the signed body_sha256 (the same builder DocumentTemplatesHttpAdapter uses). The
// answer carries the version, its content and the A2-1 `details` (kind, type, field definitions,
// variable catalog; for a fixed form the official PDF). Sign fills, renders and stores the document
// itself (A2-3 / A2-4); these interactions replace the removed preview / render ones (A2-6).
//
// Consumer:  sign-service            (apps/sign-service DocumentTemplatesHttpAdapter.approved)
// Provider:  aramo-documents-service (apps/documents-service ApprovedTemplateController behind the
//            STRICT TemplateContractGuard; verified by pact/provider/src/verify-documents.ts, which
//            re-signs the replayed aramo-sign-s2s-v1 signature with its test secret).
// The provider states are the template-library ones (pact/provider/src/support/sign-template-states.ts).
// Imports only the pure @aramo/documents-contracts (the pact:consumer job runs no prisma generate).

const SECRET = 'pact-test-esign-webhook-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';
const SHA_FORMAT = '^[0-9a-f]{64}$';
const ACTOR = 'd0c4c000-0000-7000-8000-0000000000ac';
const RTR_TYPE = 'd0c50005-0000-7000-8000-000000000001';

const TENANT_ID = '11111111-1111-7111-8111-111111111111';
const TEMPLATE_ID = 'd0c4c000-0000-7000-8000-0000000000d1';
const VERSION_ID = 'd0c4c000-0000-7000-8000-0000000000d2';
const UNKNOWN_TEMPLATE_ID = 'd0c4c000-0000-7000-8000-0000000000df';
const ROLES_TENANT_ID = '11111111-1111-7111-8111-1111111111a6';
const ROLES_TEMPLATE_ID = 'd0c4c000-0000-7000-8000-0000000000a1';
const ROLES_VERSION_ID = 'd0c4c000-0000-7000-8000-0000000000a2';
const FIELDS_TENANT_ID = '11111111-1111-7111-8111-1111111111c3';
const FIELDS_TEMPLATE_ID = 'd0c4c000-0000-7000-8000-0000000000c1';
const FIELDS_VERSION_ID = 'd0c4c000-0000-7000-8000-0000000000c2';
const FORM_TENANT_ID = '11111111-1111-7111-8111-1111111111f6';
const FORM_TEMPLATE_ID = 'd0c4c000-0000-7000-8000-0000000000f1';
const FORM_VERSION_ID = 'd0c4c000-0000-7000-8000-0000000000f2';
const FORM_TYPE = 'd0c4c000-0000-7000-8000-0000000000f0';
// The provider's object-storage fake answers these bytes for the stored official PDF.
const FORM_PDF = Buffer.from('%PDF-1.4 pact source bytes', 'utf8');

const provider = new PactV4({
  consumer: 'sign-service',
  provider: 'aramo-documents-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

function body(tenant_id: string, template_id: string): ApprovedTemplateRequestV1 {
  return { tenant_id, document_type_id: null, product: 'sign', client_id: null, letterhead: false, actor_id: ACTOR, template_id };
}

function request(baseUrl: string, b: ApprovedTemplateRequestV1) {
  return buildApprovedTemplateRequest({ baseUrl, scheme: 'sign', body: b, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
}

function withRequest(b: ApprovedTemplateRequestV1) {
  const signed = request('http://documents-service:3006', b);
  return (r: { query(q: Record<string, string>): typeof r; headers(h: Record<string, unknown>): typeof r; jsonBody(j: unknown): typeof r }) => {
    r.query({ [DOCUMENTS_S2S_BODY_DIGEST_PARAM]: documentsS2sBodyDigest(b) })
      .headers({
        [ESIGN_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, signed.headers[ESIGN_S2S_TIMESTAMP_HEADER] ?? ''),
        [ESIGN_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, signed.headers[ESIGN_S2S_SIGNATURE_HEADER] ?? ''),
        'content-type': 'application/json',
        accept: 'application/json',
      })
      .jsonBody(b);
  };
}

async function send(mockUrl: string, b: ApprovedTemplateRequestV1): Promise<{ status: number; body: unknown }> {
  const req = request(mockUrl, b);
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
  return { status: res.status, body: await res.json() };
}

const catalogEntry = { key: like('talent.full_name'), label: like('Talent full name'), group: like('Talent'), sample: like('Jordan Sample'), classification: regex('^(SENDER|ORGANIZATION)$', 'SENDER') };
const settingsNull = {
  label: null,
  group_key: null,
  group_rule: null,
  min_selected: null,
  name_mode: null,
  tooltip: null,
  placeholder: null,
  read_only: false,
  sender_filled: false,
  validation: null,
  font_size: null,
  data_name: null,
  options: null,
  condition: null,
};

describe('sign-service → POST /internal/documents/templates/approved (A2-1)', () => {
  it('an editable Aramo default the user chose: its version, content and details (no fields)', async () => {
    const b = body(TENANT_ID, TEMPLATE_ID);
    await provider
      .addInteraction()
      .given('an Aramo default template is resolvable for the tenant')
      .uponReceiving('an approved-template read for a chosen template from Aramo Sign')
      .withRequest('POST', DOCUMENTS_APPROVED_TEMPLATE_PATH, withRequest(b))
      .willRespondWith(200, (r) => {
        r.jsonBody({
          template_id: TEMPLATE_ID,
          template_version_id: VERSION_ID,
          template_name: like('Standard Right to Represent'),
          version_number: like(1),
          render_schema_version: 'rtr-generated-v1',
          content: { render_schema_version: 'rtr-generated-v1', title: like('Right to Represent'), blocks: eachLike({ type: like('TEXT'), text: like('text') }) },
          owner_scope: 'PLATFORM',
          source: like('PLATFORM_DEFAULT'),
          letterhead: null,
          details: {
            template_kind: 'EDITABLE',
            document_type: { id: RTR_TYPE, key: like('RIGHT_TO_REPRESENT'), name: like('Right to Represent') },
            variable_catalog: eachLike(catalogEntry),
            unresolvable_keys: eachLike(like('requisition.unused'), 0),
            field_definitions: [],
            fixed_form: null,
          },
        });
      })
      .executeTest(async (mock) => {
        const { status, body: out } = await send(mock.url, b);
        expect(status).toBe(200);
        expect(isApprovedTemplateResponseV1(out)).toBe(true);
      });
  });

  it('a tenant template with signing roles: the roles travel in its content', async () => {
    const b = body(ROLES_TENANT_ID, ROLES_TEMPLATE_ID);
    await provider
      .addInteraction()
      .given('a tenant template with signing roles is usable for the tenant')
      .uponReceiving('an approved-template read for a chosen multi-role template from Aramo Sign')
      .withRequest('POST', DOCUMENTS_APPROVED_TEMPLATE_PATH, withRequest(b))
      .willRespondWith(200, (r) => {
        r.jsonBody({
          template_id: ROLES_TEMPLATE_ID,
          template_version_id: ROLES_VERSION_ID,
          template_name: like('Mutual Agreement'),
          version_number: like(1),
          render_schema_version: 'rtr-html-v1',
          content: {
            render_schema_version: 'rtr-html-v1',
            title: like('Mutual Agreement'),
            html: like('<p>Agreement for <span data-field="requisition.title"></span>.</p>'),
            logo: null,
            signing: {
              roles: [
                { role_key: 'client', label: 'Client', kind: 'SIGNER', order: 1 },
                { role_key: 'agency', label: 'Agency', kind: 'SIGNER', order: 2 },
                { role_key: 'hr_copy', label: 'HR copy', kind: 'CC', order: 3 },
              ],
              routing_mode: 'SEQUENTIAL',
            },
          },
          owner_scope: 'TENANT',
          source: 'TENANT_SELECTION',
          letterhead: null,
          details: {
            template_kind: 'EDITABLE',
            document_type: { id: RTR_TYPE, key: like('RIGHT_TO_REPRESENT'), name: like('Right to Represent') },
            variable_catalog: eachLike(catalogEntry),
            unresolvable_keys: eachLike(like('requisition.unused'), 0),
            field_definitions: [],
            fixed_form: null,
          },
        });
      })
      .executeTest(async (mock) => {
        const { status, body: out } = await send(mock.url, b);
        expect(status).toBe(200);
        expect(isApprovedTemplateResponseV1(out)).toBe(true);
      });
  });

  it('a template with fields in its text: the field rows travel without geometry (Sign places them)', async () => {
    const b = body(FIELDS_TENANT_ID, FIELDS_TEMPLATE_ID);
    const row = (field_key: string, field_type: string, ordinal: number) => ({
      field_key,
      field_type,
      binding_key: null,
      signer_role: 'employee',
      required: true,
      ordinal,
      page_number: null,
      x: null,
      y: null,
      width: null,
      height: null,
      ...settingsNull,
    });
    await provider
      .addInteraction()
      .given('a tenant template with fields in its text is usable for the tenant')
      .uponReceiving('an approved-template read for a chosen template with fields in its text from Aramo Sign')
      .withRequest('POST', DOCUMENTS_APPROVED_TEMPLATE_PATH, withRequest(b))
      .willRespondWith(200, (r) => {
        r.jsonBody({
          template_id: FIELDS_TEMPLATE_ID,
          template_version_id: FIELDS_VERSION_ID,
          template_name: like('Employee Handbook'),
          version_number: like(1),
          render_schema_version: 'rtr-html-v3',
          content: {
            render_schema_version: 'rtr-html-v3',
            title: like('Employee Handbook'),
            html: like('<p>Signed: <span data-sign-field="employee_signature"></span></p>'),
            logo: null,
            signing: { roles: [{ role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 }], routing_mode: 'PARALLEL' },
          },
          owner_scope: 'TENANT',
          source: 'TENANT_SELECTION',
          letterhead: null,
          details: {
            template_kind: 'EDITABLE',
            document_type: { id: RTR_TYPE, key: like('RIGHT_TO_REPRESENT'), name: like('Right to Represent') },
            variable_catalog: eachLike(catalogEntry),
            unresolvable_keys: eachLike(like('requisition.unused'), 0),
            field_definitions: [row('employee_initials', 'INITIALS', 0), row('employee_signature', 'SIGNATURE', 1)],
            fixed_form: null,
          },
        });
      })
      .executeTest(async (mock) => {
        const { status, body: out } = await send(mock.url, b);
        expect(status).toBe(200);
        expect((out as { details: { field_definitions: Array<{ field_key: string }> } }).details.field_definitions.map((f) => f.field_key)).toEqual(['employee_initials', 'employee_signature']);
      });
  });

  it('an Aramo fixed form: the official PDF (sha-verified), its roles and its field map', async () => {
    const b = body(FORM_TENANT_ID, FORM_TEMPLATE_ID);
    await provider
      .addInteraction()
      .given('an Aramo fixed form tagged sign is visible to the tenant')
      .uponReceiving('an approved-template read for a chosen Aramo fixed form from Aramo Sign')
      .withRequest('POST', DOCUMENTS_APPROVED_TEMPLATE_PATH, withRequest(b))
      .willRespondWith(200, (r) => {
        r.jsonBody({
          template_id: FORM_TEMPLATE_ID,
          template_version_id: FORM_VERSION_ID,
          template_name: like('Employment eligibility form'),
          version_number: like(1),
          render_schema_version: 'fixed-form-pdf-v1',
          content: like({ render_schema_version: 'fixed-form-pdf-v1', title: 'Employment eligibility form' }),
          owner_scope: 'PLATFORM',
          source: 'PLATFORM_DEFAULT',
          letterhead: null,
          details: {
            template_kind: 'FIXED_FORM',
            document_type: { id: FORM_TYPE, key: like('PACT_FIXED_FORM'), name: like('Pact fixed form') },
            variable_catalog: eachLike(catalogEntry, 0),
            unresolvable_keys: [],
            field_definitions: [
              {
                field_key: 'employee_signature',
                field_type: 'SIGNATURE',
                binding_key: null,
                signer_role: 'employee',
                required: true,
                ordinal: 0,
                page_number: like(0),
                x: like(72),
                y: like(72),
                width: like(160),
                height: like(32),
                ...settingsNull,
              },
            ],
            fixed_form: {
              title: like('Employment eligibility form'),
              pdf_base64: like(FORM_PDF.toString('base64')),
              pdf_sha256: regex(SHA_FORMAT, createHash('sha256').update(FORM_PDF).digest('hex')),
              signing: { roles: [{ role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 }], routing_mode: 'PARALLEL' },
            },
          },
        });
      })
      .executeTest(async (mock) => {
        const { status, body: out } = await send(mock.url, b);
        expect(status).toBe(200);
        expect(isApprovedTemplateResponseV1(out)).toBe(true);
      });
  });

  it('a template the tenant cannot use → 404 TEMPLATE_NOT_FOUND (passed through to the sender)', async () => {
    const b = body(TENANT_ID, UNKNOWN_TEMPLATE_ID);
    await provider
      .addInteraction()
      .given('an Aramo default template is resolvable for the tenant')
      .uponReceiving('an approved-template read for a template the tenant cannot use from Aramo Sign')
      .withRequest('POST', DOCUMENTS_APPROVED_TEMPLATE_PATH, withRequest(b))
      .willRespondWith(404, (r) => {
        r.jsonBody({ error: { code: 'TEMPLATE_NOT_FOUND' } });
      })
      .executeTest(async (mock) => {
        const { status } = await send(mock.url, b);
        expect(status).toBe(404);
      });
  });
});
