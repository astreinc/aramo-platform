import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_AUDIT_EVENTS_PATH,
  ORG_ROLES_REPLACE_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_SIGN_CUSTOM_ROLE_CREATE_PATH,
  ORG_SIGN_CUSTOM_ROLES_PATH,
  ORG_TENANT_BILLING_REGION_LOCK_PATH,
  OrgIdentityCommandsHttpClient,
  buildOrgAuditEventRequest,
  buildOrgCommandGet,
  buildOrgCommandRequest,
  isOrgAuditEventResponseV1,
  orgS2sBodyDigest,
  type OrgAuditEventRequestV1,
  type OrgBillingRegionLockRequestV1,
  type OrgRolesReplaceRequestV1,
  type OrgS2sProductCaller,
  type OrgSignCustomRoleCreateRequestV1,
} from '@aramo/org-connections';

const { regex, like, integer } = MatchersV3;

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 / S3a — Pact `org-identity-commands`.
// The services other than org-service change organization data through org-service's signed command
// contracts instead of writing the identity schema.
//
// Consumers (each joins the caller's existing aramo-org-service pact file):
//   sign-service  sign-custom-roles (read, create)
//   commerce-service  roles/replace (the subscribing-owner activation), tenants/billing-region/lock (the Sign
//                 checkout's organization billing profile) — COMMERCE-OWNER-1 S4a moved both to commerce
//   ats-service   audit-events (the widened per-caller allowlist: a contact soft delete)
// Provider: aramo-org-service (apps/org-service command controllers behind OrgS2sRequestGuard; verified by
// pact/provider/src/verify-org.ts, which registers the returned shapes).
//
// The signature is dynamic, so the contract pins the header FORMAT and the provider re-signs the replayed
// request with its test key (sign-org-token precedent); the body is exact (it is bound by the signed
// body_sha256). Imports only the pure @aramo/org-connections contract.

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';
const UUID_FORMAT = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const ISO_FORMAT = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{3})?Z$';

// The tenant and people the provider states seed (pact/provider/src/verify-org.ts).
export const ORG_COMMANDS_PACT_IDS = {
  tenant: '11111111-1111-7111-8111-111111111111',
  admin: '00000000-0000-7000-8000-0c0d00000001',
  manager: '00000000-0000-7000-8000-0c0d00000002',
  brandingOwner: '00000000-0000-7000-8000-0b0a00000001',
} as const;
const IDS = ORG_COMMANDS_PACT_IDS;

const PACT_DIR = resolve(__dirname, '../../../pacts');
const pacts: Record<'ats' | 'sign' | 'commerce', PactV4> = {
  ats: new PactV4({ consumer: 'ats-service', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' }),
  sign: new PactV4({ consumer: 'sign-service', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' }),
  // COMMERCE-OWNER-1 S4a/S7 — the subscribing-owner activation and the checkout's billing-region lock are
  // commerce-service's (org's route table admits caller `commerce` only for these two commands).
  commerce: new PactV4({ consumer: 'commerce-service', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' }),
};

function signedHeaders(headers: Record<string, string>, caller: OrgS2sProductCaller, json: boolean) {
  return {
    [ORG_S2S_CALLER_HEADER]: caller,
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

function signClient(mockUrl: string): OrgIdentityCommandsHttpClient {
  return new OrgIdentityCommandsHttpClient({ caller: 'sign', env: { ORG_SERVICE_URL: mockUrl, ORG_S2S_KEY_SIGN: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
}

function commerceClient(mockUrl: string): OrgIdentityCommandsHttpClient {
  return new OrgIdentityCommandsHttpClient({ caller: 'commerce', env: { ORG_SERVICE_URL: mockUrl, ORG_S2S_KEY_COMMERCE: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
}

const nowSec = (): number => Math.floor(Date.now() / 1000);

describe('sign-service → org command contracts (R-4)', () => {
  it('sign-custom-roles: the roles of the organization', async () => {
    const signed = buildOrgCommandGet({ baseUrl: 'http://org-service:3005', path: ORG_SIGN_CUSTOM_ROLES_PATH, tenant_id: IDS.tenant, caller: 'sign', secret: SECRET, nowSec: nowSec() });
    await pacts.sign
      .addInteraction()
      .given('a Sign custom-role manager exists')
      .uponReceiving('a custom-role read from sign-service')
      .withRequest('GET', ORG_SIGN_CUSTOM_ROLES_PATH, (b) => {
        b.query({ tenant_id: IDS.tenant }).headers(signedHeaders(signed.headers, 'sign', false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenant_id: IDS.tenant, roles: [] });
      })
      .executeTest(async (mock) => {
        expect(await signClient(mock.url).signCustomRoles({ tenant_id: IDS.tenant })).toEqual({ tenant_id: IDS.tenant, roles: [] });
      });
  });

  it('sign-custom-roles/create: a manager creates a role within the scopes org-service resolves for them', async () => {
    const request: OrgSignCustomRoleCreateRequestV1 = {
      tenant_id: IDS.tenant,
      actor_user_id: IDS.manager,
      request_id: 'pact-custom-role-create',
      name: 'Reviewers',
      description: 'Read every envelope',
      scope_keys: ['sign:envelope:read'],
    };
    const signed = buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path: ORG_SIGN_CUSTOM_ROLE_CREATE_PATH, body: request, caller: 'sign', secret: SECRET, nowSec: nowSec() });
    await pacts.sign
      .addInteraction()
      .given('a Sign custom-role manager exists')
      .uponReceiving('a custom-role create from sign-service')
      .withRequest('POST', ORG_SIGN_CUSTOM_ROLE_CREATE_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(request) }).headers(signedHeaders(signed.headers, 'sign', true)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          tenant_id: IDS.tenant,
          role: {
            id: regex(UUID_FORMAT, '00000000-0000-7000-8000-0c0d00000031'),
            name: 'Reviewers',
            description: 'Read every envelope',
            scope_keys: ['sign:envelope:read'],
            member_count: integer(0),
            created_at: regex(ISO_FORMAT, '2026-12-15T00:00:00.000Z'),
            updated_at: regex(ISO_FORMAT, '2026-12-15T00:00:00.000Z'),
          },
        });
      })
      .executeTest(async (mock) => {
        const r = await signClient(mock.url).createSignCustomRole(request);
        expect(r.role.name).toBe('Reviewers');
      });
  });
});

describe('commerce-service → org command contracts (COMMERCE-OWNER-1 S4a: the Sign billing flows)', () => {
  it('roles/replace: the subscribing owner (a tenant admin) receives tenant_owner', async () => {
    const request: OrgRolesReplaceRequestV1 = {
      tenant_id: IDS.tenant,
      user_id: IDS.admin,
      role_keys: ['tenant_admin', 'tenant_owner'],
      actor: { actor_type: 'system', actor_id: null },
      request_id: 'pact-owner-activation',
    };
    const signed = buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path: ORG_ROLES_REPLACE_PATH, body: request, caller: 'commerce', secret: SECRET, nowSec: nowSec() });
    await pacts.commerce
      .addInteraction()
      .given('a Sign organization admin who may become its owner exists')
      .uponReceiving('a role replace from commerce-service')
      .withRequest('POST', ORG_ROLES_REPLACE_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(request) }).headers(signedHeaders(signed.headers, 'commerce', true)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({
          tenant_id: IDS.tenant,
          user_id: IDS.admin,
          membership_id: regex(UUID_FORMAT, '00000000-0000-7000-8000-0c0d00000011'),
          before_role_keys: ['tenant_admin'],
          role_keys: ['tenant_admin', 'tenant_owner'],
          changed: true,
        });
      })
      .executeTest(async (mock) => {
        const r = await commerceClient(mock.url).replaceRoles(request);
        expect(r.changed).toBe(true);
        expect(r.role_keys).toEqual(['tenant_admin', 'tenant_owner']);
      });
  });


  it('the Sign checkout holds an organization with no hold on record to the US', async () => {
    const request: OrgBillingRegionLockRequestV1 = { tenant_id: IDS.tenant, region: 'US', request_id: 'pact-billing-region-lock' };
    const signed = buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path: ORG_TENANT_BILLING_REGION_LOCK_PATH, body: request, caller: 'commerce', secret: SECRET, nowSec: nowSec() });
    await pacts.commerce
      .addInteraction()
      .given('an organization with no billing-region hold exists')
      .uponReceiving('a billing-region lock from commerce-service')
      .withRequest('POST', ORG_TENANT_BILLING_REGION_LOCK_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(request) }).headers(signedHeaders(signed.headers, 'commerce', true)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenant_id: IDS.tenant, region: 'US', changed: true });
      })
      .executeTest(async (mock) => {
        expect(await commerceClient(mock.url).lockBillingRegion(request)).toEqual({ tenant_id: IDS.tenant, region: 'US', changed: true });
      });
  });
});

describe('ats-service → POST /internal/org/audit-events (R-4: the per-caller allowlist)', () => {
  // Exact values: the body is bound by the signed body_sha256 the provider checks against the replayed body.
  const EVENT: OrgAuditEventRequestV1 = {
    tenant_id: IDS.tenant,
    actor_type: 'user',
    actor_id: IDS.brandingOwner,
    event_type: 'identity.contact.deleted',
    subject_id: '44444444-4444-7444-8444-4444444444c1',
    event_payload: { company_id: '44444444-4444-7444-8444-4444444444c2' },
  };

  it('a contact soft delete is recorded in the organization audit ledger', async () => {
    const signed = buildOrgAuditEventRequest({ baseUrl: 'http://org-service:3005', event: EVENT, caller: 'ats', secret: SECRET, nowSec: nowSec() });
    await pacts.ats
      .addInteraction()
      .given('an organization with branding and an owner exists')
      .uponReceiving('an organization audit-event write from ats-service')
      .withRequest('POST', ORG_AUDIT_EVENTS_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(EVENT) }).headers(signedHeaders(signed.headers, 'ats', true)).jsonBody(EVENT);
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({ id: like('01900000-0000-7000-8000-000000000001') });
      })
      .executeTest(async (mock) => {
        const req = buildOrgAuditEventRequest({ baseUrl: mock.url, event: EVENT, caller: 'ats', secret: SECRET, nowSec: nowSec() });
        const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
        expect(res.status).toBe(201);
        expect(isOrgAuditEventResponseV1(await res.json())).toBe(true);
      });
  });
});
