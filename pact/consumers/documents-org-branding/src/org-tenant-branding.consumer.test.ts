import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_AUDIT_EVENTS_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_TENANT_BRANDING_PATH,
  ORG_TENANT_STATUS_PATH,
  buildOrgAuditEventRequest,
  buildOrgTenantBrandingRequest,
  buildOrgTenantStatusRequest,
  isOrgAuditEventResponseV1,
  isOrgTenantBrandingV1,
  isOrgTenantStatusV1,
  orgS2sBodyDigest,
  type OrgAuditEventRequestV1,
} from '@aramo/org-connections';

const { regex, like } = MatchersV3;

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 — Pact `documents-org-branding`.
//
// Consumer:  documents-service  (apps/documents-service logo capture / previews through OrgBrandingHttpClient →
//                                GET /internal/org/tenants/branding?tenant_id=…; it reads the branding
//                                fields as stored, a 404 as "no organization on record", and FAILS
//                                CLOSED on anything else).
// Provider:  aramo-org-service  (apps/org-service OrgTenantBrandingController behind
//                                OrgS2sRequestGuard; verified by pact/provider/src/verify-org.ts).
//
// The request is the exact one the client issues (buildOrgTenantBrandingRequest — the same builder
// OrgBrandingHttpClient uses): GET with the tenant_id query, aramo-org-s2s-v2 caller (pinned: documents) + timestamp + signature
// headers and an accept header. The signature is dynamic, so the contract pins the header FORMAT;
// the provider re-signs the replayed request with its test secret against the STRICT production
// guard (sign-org-token / org-ats-settings precedent). This consumer imports only the pure
// @aramo/org-connections contract (the pact:consumer job runs no prisma generate).

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';

// The tenants the provider states seed (pact/provider/src/verify-org.ts).
const TENANT_WITH_BRANDING = '11111111-1111-7111-8111-111111111111';
const TENANT_UNKNOWN = '33333333-3333-7333-8333-333333333303';

const provider = new PactV4({
  consumer: 'documents-service',
  provider: 'aramo-org-service',
  dir: resolve(__dirname, '../../../pacts'),
  logLevel: 'warn',
});

function headers(tenantId: string) {
  const signed = buildOrgTenantBrandingRequest({ baseUrl: 'http://org-service:3005', tenant_id: tenantId, caller: 'documents', secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  return {
    [ORG_S2S_CALLER_HEADER]: 'documents',
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, signed.headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, signed.headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    accept: 'application/json',
  };
}

async function read(mockUrl: string, tenantId: string): Promise<{ status: number; body: unknown }> {
  const req = buildOrgTenantBrandingRequest({ baseUrl: mockUrl, tenant_id: tenantId, caller: 'documents', secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  const res = await fetch(req.url, { method: req.method, headers: req.headers });
  return { status: res.status, body: await res.json() };
}

describe('documents-service → GET /internal/org/tenants/branding', () => {
  it('an organization on record: its branding fields as stored and the owner display name', async () => {
    await provider
      .addInteraction()
      .given('an organization with branding and an owner exists')
      .uponReceiving('an organization-branding read from documents-service')
      .withRequest('GET', ORG_TENANT_BRANDING_PATH, (b) => {
        b.query({ tenant_id: TENANT_WITH_BRANDING }).headers(headers(TENANT_WITH_BRANDING));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          tenant_id: TENANT_WITH_BRANDING,
          name: like('Astre Consulting'),
          kind: regex('^(BUSINESS|PERSONAL)$', 'BUSINESS'),
          display_name: like('Astre'),
          legal_name: like('Astre Consulting Services Inc.'),
          logo_url: like('https://cdn.astre.example/logo.png'),
          address_line1: like('1 Main St'),
          address_line2: null,
          city: like('Iselin'),
          state_province: like('NJ'),
          postal_code: like('08830'),
          country_code: like('US'),
          owner_display_name: like('Ada Lovelace'),
        });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url, TENANT_WITH_BRANDING);
        expect(status).toBe(200);
        expect(isOrgTenantBrandingV1(body)).toBe(true);
      });
  });

  it('no organization on record for the tenant → 404 NOT_FOUND tenant_not_found', async () => {
    await provider
      .addInteraction()
      .given('no organization exists for the tenant')
      .uponReceiving('an organization-branding read from documents-service for an unknown tenant')
      .withRequest('GET', ORG_TENANT_BRANDING_PATH, (b) => {
        b.query({ tenant_id: TENANT_UNKNOWN }).headers(headers(TENANT_UNKNOWN));
      })
      .willRespondWith(404, (b) => {
        b.jsonBody({ error: { code: 'NOT_FOUND', message: like('No organization is on record for this tenant'), request_id: like('req-1'), details: { reason: 'tenant_not_found' } } });
      })
      .executeTest(async (mock) => {
        const { status, body } = await read(mock.url, TENANT_UNKNOWN);
        expect(status).toBe(404);
        expect((body as { error: { details: { reason: string } } }).error.details.reason).toBe('tenant_not_found');
      });
  });
});

// Documents Amendment A3 (LOCKED) A3-9 / D-8 — documents-service reads tenant existence, kind and the
// write-freeze lifecycle through org-service's tenant-status operation (OrgTenantStatusHttpClient) and
// records its organization-visible template audit events through org-service's audit-event operation
// (OrgAuditEventHttpClient, the body bound by body_sha256), never from / into identity tables.

function statusHeaders(tenantId: string) {
  const signed = buildOrgTenantStatusRequest({ baseUrl: 'http://org-service:3005', tenant_id: tenantId, caller: 'documents', secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  return {
    [ORG_S2S_CALLER_HEADER]: 'documents',
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, signed.headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, signed.headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    accept: 'application/json',
  };
}

async function readStatus(mockUrl: string, tenantId: string): Promise<{ status: number; body: unknown }> {
  const req = buildOrgTenantStatusRequest({ baseUrl: mockUrl, tenant_id: tenantId, caller: 'documents', secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  const res = await fetch(req.url, { method: req.method, headers: req.headers });
  return { status: res.status, body: await res.json() };
}

describe('documents-service → GET /internal/org/tenants/status (A3-9)', () => {
  it('an organization on record: its kind and lifecycle status as stored', async () => {
    await provider
      .addInteraction()
      .given('an organization with branding and an owner exists')
      .uponReceiving('a tenant-status read from documents-service')
      .withRequest('GET', ORG_TENANT_STATUS_PATH, (b) => {
        b.query({ tenant_id: TENANT_WITH_BRANDING }).headers(statusHeaders(TENANT_WITH_BRANDING));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          tenant_id: TENANT_WITH_BRANDING,
          kind: regex('^(BUSINESS|PERSONAL)$', 'BUSINESS'),
          status: regex('^(PROVISIONED|ACTIVE|SUSPENDED|OFFBOARDING|CLOSED)$', 'PROVISIONED'),
          is_active: like(true),
        });
      })
      .executeTest(async (mock) => {
        const { status, body } = await readStatus(mock.url, TENANT_WITH_BRANDING);
        expect(status).toBe(200);
        expect(isOrgTenantStatusV1(body)).toBe(true);
      });
  });

  it('no organization on record for the tenant → 404 NOT_FOUND tenant_not_found', async () => {
    await provider
      .addInteraction()
      .given('no organization exists for the tenant')
      .uponReceiving('a tenant-status read from documents-service for an unknown tenant')
      .withRequest('GET', ORG_TENANT_STATUS_PATH, (b) => {
        b.query({ tenant_id: TENANT_UNKNOWN }).headers(statusHeaders(TENANT_UNKNOWN));
      })
      .willRespondWith(404, (b) => {
        b.jsonBody({ error: { code: 'NOT_FOUND', message: like('No organization is on record for this tenant'), request_id: like('req-1'), details: { reason: 'tenant_not_found' } } });
      })
      .executeTest(async (mock) => {
        const { status, body } = await readStatus(mock.url, TENANT_UNKNOWN);
        expect(status).toBe(404);
        expect((body as { error: { details: { reason: string } } }).error.details.reason).toBe('tenant_not_found');
      });
  });
});

// The organization-visible event (exact values: the body is bound by the signed body_sha256 the
// provider checks against the replayed body). Actor = the branding state's tenant owner.
const AUDIT_EVENT: OrgAuditEventRequestV1 = {
  tenant_id: TENANT_WITH_BRANDING,
  actor_type: 'user',
  actor_id: '00000000-0000-7000-8000-0b0a00000001',
  event_type: 'identity.document_template.draft_discarded',
  subject_id: '44444444-4444-7444-8444-444444444401',
  event_payload: { template_id: '44444444-4444-7444-8444-444444444402', version_id: '44444444-4444-7444-8444-444444444401', version_number: 2 },
};

describe('documents-service → POST /internal/org/audit-events (A3-9)', () => {
  it('an organization-visible template event is recorded in the organization audit ledger', async () => {
    const signed = buildOrgAuditEventRequest({ baseUrl: 'http://org-service:3005', event: AUDIT_EVENT, caller: 'documents', secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
    await provider
      .addInteraction()
      .given('an organization with branding and an owner exists')
      .uponReceiving('an organization audit-event write from documents-service')
      .withRequest('POST', ORG_AUDIT_EVENTS_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(AUDIT_EVENT) })
          .headers({
            [ORG_S2S_CALLER_HEADER]: 'documents',
            [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, signed.headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
            [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, signed.headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
            'content-type': 'application/json',
            accept: 'application/json',
          })
          .jsonBody(AUDIT_EVENT);
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({ id: like('00000000-0000-7000-8000-00000000a001') });
      })
      .executeTest(async (mock) => {
        const req = buildOrgAuditEventRequest({ baseUrl: mock.url, event: AUDIT_EVENT, caller: 'documents', secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
        const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
        expect(res.status).toBe(201);
        expect(isOrgAuditEventResponseV1(await res.json())).toBe(true);
      });
  });
});
