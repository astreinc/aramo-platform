import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ESIGN_S2S_SIGNATURE_HEADER,
  ESIGN_S2S_TIMESTAMP_HEADER,
  signEsignServiceRequest,
} from '@aramo/documents-contracts';

const { like, eachLike, regex } = MatchersV3;

// DOC-TEMPLATE-LIB-1 T-5 (Implementation Directive v1.0 LOCKED §7.5; ADR-0034 D12) — the
// template-library calls sign-service makes against apps/documents-service over the signed
// service-to-service channel.
//
// Consumer:  sign-service   (apps/sign-service DocumentTemplatesHttpAdapter →
//                             GET  /v1/documents/esign/templates
//                             POST /v1/documents/esign/templates/:id/preview
//                             POST /v1/documents/esign/templates/:id/render)
// Provider:  aramo-documents-service (apps/documents-service DocumentsEsignTemplatesController;
//            apps/ats-service before Phase 4a).
//
// Mirrors the EXACT request the adapter issues: tenant_id, signed with aramo-sign-s2s-v1
// (timestamp + signature headers). The signature is dynamic, so the contract pins the
// header FORMAT; the provider re-signs the replayed request (verify-documents.ts requestFilter)
// against the STRICT production guard.
//
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-6 — the 6 fill
// interactions (1 preview, 5 render) are removed with their routes: Sign gets its chosen template
// through the ONE approved-template contract (approved-template.consumer.test.ts) and fills, renders
// and stores the document itself. A2-5 — the list's variables carry the keys and their
// classification only (`value` null): Sign fills the organization values from org-service.

const SECRET = 'pact-test-esign-webhook-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';

const TENANT_ID = '11111111-1111-7111-8111-111111111111';
// Seeded by the provider state (support/sign-template-states.ts, verify-documents.ts): an Aramo (PLATFORM) Right to Represent default.
const TEMPLATE_ID = 'd0c4c000-0000-7000-8000-0000000000d1';
const VERSION_ID = 'd0c4c000-0000-7000-8000-0000000000d2';
// Amendment M-A6 §3 — seeded by 'a tenant template with signing roles is usable for the
// tenant' (support/sign-template-states.ts, verify-documents.ts) under its own tenant, so it never shows in the lists above.
const ROLES_TENANT_ID = '11111111-1111-7111-8111-1111111111a6';
const ROLES_TEMPLATE_ID = 'd0c4c000-0000-7000-8000-0000000000a1';
const ROLES_VERSION_ID = 'd0c4c000-0000-7000-8000-0000000000a2';
const ROLES_SIGNING = {
  roles: [
    { role_key: 'client', label: 'Client', kind: 'SIGNER', order: 1 },
    { role_key: 'agency', label: 'Agency', kind: 'SIGNER', order: 2 },
    { role_key: 'hr_copy', label: 'HR copy', kind: 'CC', order: 3 },
  ],
  routing_mode: 'SEQUENTIAL',
};

function signed(method: 'GET' | 'POST', url: string): Record<string, string> {
  return signEsignServiceRequest({ method, url, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
}

function headerMatchers(method: 'GET' | 'POST', url: string, json: boolean) {
  const h = signed(method, url);
  return {
    [ESIGN_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, h[ESIGN_S2S_TIMESTAMP_HEADER]!),
    [ESIGN_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, h[ESIGN_S2S_SIGNATURE_HEADER]!),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

const provider = new PactV4({
  consumer: 'sign-service',
  // Aramo-Documents-Service-Directive-v1_0-LOCKED R-8 (Phase 4a) — the template routes moved to
  // apps/documents-service: this consumer's template interactions verify against it.
  provider: 'aramo-documents-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

const variable = { key: 'talent.full_name', label: like('Talent full name'), group: like('Talent'), source: 'SENDER', value: null };

describe('sign-service → GET /v1/documents/esign/templates', () => {
  it('returns the template the tenant resolves to, with its variables', async () => {
    const path = '/v1/documents/esign/templates';
    await provider
      .addInteraction()
      .given('an Aramo default template is resolvable for the tenant')
      .uponReceiving('a template-library list from the Sign console')
      .withRequest('GET', path, (b) => {
        b.query({ tenant_id: TENANT_ID }).headers(headerMatchers('GET', `http://core${path}?tenant_id=${TENANT_ID}`, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          items: eachLike({
            template_id: TEMPLATE_ID,
            name: like('Standard Right to Represent'),
            document_type: { id: like('d0c50005-0000-7000-8000-000000000001'), key: like('RIGHT_TO_REPRESENT'), name: like('Right to Represent') },
            owner_scope: 'PLATFORM',
            resolution: 'PLATFORM_DEFAULT',
            version_id: VERSION_ID,
            version_number: like(1),
            updated_at: like('2026-10-21T00:00:00.000Z'),
            variables: eachLike(variable),
            // Amendment M-A6 §3.1 / §3.7 — list metadata; a template without roles.
            is_default: like(true),
            category: like('Right to Represent'),
            signer_role_count: 1,
            cc_role_count: 0,
            document_count: 1,
            routing_mode: 'PARALLEL',
            signing: null,
          }),
          unavailable: [],
        });
      })
      .executeTest(async (mock) => {
        const url = `${mock.url}${path}?tenant_id=${TENANT_ID}`;
        const res = await fetch(url, { headers: signed('GET', url) });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: Array<{ template_id: string }> };
        expect(body.items[0]?.template_id).toBe(TEMPLATE_ID);
      });
  });
});

// Amendment M-A6 §3.1–§3.3 — a template with signing roles: listed with its roles and
// metadata (the user chooses it; it is not the automatic choice), rendered with one block per
// SIGNER role whose placements carry the role_key.
describe('sign-service → template library (M-A6 multi-role template)', () => {
  it('lists the template with its roles and list metadata', async () => {
    const path = '/v1/documents/esign/templates';
    await provider
      .addInteraction()
      .given('a tenant template with signing roles is usable for the tenant')
      .uponReceiving('a template-library list including a multi-role template')
      .withRequest('GET', path, (b) => {
        b.query({ tenant_id: ROLES_TENANT_ID }).headers(headerMatchers('GET', `http://core${path}?tenant_id=${ROLES_TENANT_ID}`, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          items: [
            {
              template_id: ROLES_TEMPLATE_ID,
              name: like('Mutual Agreement'),
              description: like('Two-party agreement (pact seed).'),
              document_type: { id: like('d0c50005-0000-7000-8000-000000000001'), key: like('RIGHT_TO_REPRESENT'), name: like('Right to Represent') },
              owner_scope: 'TENANT',
              resolution: 'AVAILABLE',
              is_default: false,
              version_id: ROLES_VERSION_ID,
              version_number: like(1),
              updated_at: like('2026-10-28T00:00:00.000Z'),
              variables: eachLike({ key: like('requisition.title'), label: like('Requisition title'), group: like('Requisition'), source: like('SENDER'), value: null }),
              category: like('Right to Represent'),
              signer_role_count: 2,
              cc_role_count: 1,
              document_count: 1,
              routing_mode: 'SEQUENTIAL',
              signing: ROLES_SIGNING,
            },
          ],
          unavailable: [],
        });
      })
      .executeTest(async (mock) => {
        const url = `${mock.url}${path}?tenant_id=${ROLES_TENANT_ID}`;
        const res = await fetch(url, { headers: signed('GET', url) });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: Array<{ signing: { roles: unknown[] } }> };
        expect(body.items[0]?.signing.roles).toHaveLength(3);
      });
  });

});

// TEMPLATE-PRODUCT-1 (Implementation Directive v1.0 LOCKED) §7.4 — an Aramo fixed legal form in
// the Sign template list and "Use" (render): template_kind FIXED_FORM (ADD, optional — absent for
// an editable template), no drawn block (signature_fields empty), the placed signer fields as
// field_definitions by role. Seeded by 'an Aramo fixed form tagged sign is visible to the tenant'
// under its own tenant (the state hides the form from the tenants of the states above).
const FORM_TENANT_ID = '11111111-1111-7111-8111-1111111111f6';
const FORM_TEMPLATE_ID = 'd0c4c000-0000-7000-8000-0000000000f1';
const FORM_VERSION_ID = 'd0c4c000-0000-7000-8000-0000000000f2';
const FORM_SIGNING = { roles: [{ role_key: 'employee', label: 'Employee', kind: 'SIGNER', order: 1 }], routing_mode: 'PARALLEL' };

describe('sign-service → template library (TEMPLATE-PRODUCT-1 §7.4 fixed form)', () => {
  it('lists the fixed form with its kind and roles', async () => {
    const path = '/v1/documents/esign/templates';
    await provider
      .addInteraction()
      .given('an Aramo fixed form tagged sign is visible to the tenant')
      .uponReceiving('a template-library list including an Aramo fixed form')
      .withRequest('GET', path, (b) => {
        b.query({ tenant_id: FORM_TENANT_ID }).headers(headerMatchers('GET', `http://core${path}?tenant_id=${FORM_TENANT_ID}`, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          items: [
            {
              template_id: FORM_TEMPLATE_ID,
              name: like('Employment eligibility form'),
              description: null,
              document_type: { id: like('d0c4c000-0000-7000-8000-0000000000f0'), key: like('PACT_FIXED_FORM'), name: like('Pact fixed form') },
              owner_scope: 'PLATFORM',
              resolution: 'AVAILABLE',
              is_default: false,
              version_id: FORM_VERSION_ID,
              version_number: like(1),
              updated_at: like('2026-11-02T00:00:00.000Z'),
              variables: [],
              category: like('Pact fixed form'),
              signer_role_count: 1,
              cc_role_count: 0,
              document_count: 1,
              routing_mode: 'PARALLEL',
              signing: FORM_SIGNING,
              template_kind: 'FIXED_FORM',
            },
          ],
          // The tenant has no approved template of the editable types: depending on whether an
          // Aramo default of such a type is live in the provider DB, the type is reported here
          // (TEMPLATE_SELECTION_REQUIRED) or not at all — so zero or more entries.
          unavailable: eachLike({ document_type_id: like('d0c50005-0000-7000-8000-000000000001'), reason: like('TEMPLATE_SELECTION_REQUIRED') }, 0),
        });
      })
      .executeTest(async (mock) => {
        const url = `${mock.url}${path}?tenant_id=${FORM_TENANT_ID}`;
        const res = await fetch(url, { headers: signed('GET', url) });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { items: Array<{ template_kind?: string }> };
        expect(body.items[0]?.template_kind).toBe('FIXED_FORM');
      });
  });
});
