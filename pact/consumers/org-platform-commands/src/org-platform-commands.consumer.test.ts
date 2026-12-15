import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_TENANT_LIFECYCLE_PATH,
  ORG_TENANT_OWNER_INVITE_RECORDED_PATH,
  OrgPlatformCommandsHttpClient,
  buildOrgCommandRequest,
  orgS2sBodyDigest,
  type OrgOwnerInviteRecordedRequestV1,
  type OrgTenantLifecycleRequestV1,
} from '@aramo/org-connections';

const { regex } = MatchersV3;

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-4 + D-7 (a) / S3b — Pact `org-platform-commands`.
// The operator console (platform-admin) changes organization data through org-service's signed commands
// (caller `platform`) instead of writing the identity schema.
//
// Consumer: platform-admin (joins its existing aramo-org-service pact file, with org-identity-reads).
// Provider: aramo-org-service (apps/org-service OrgPlatformCommandsController behind OrgS2sRequestGuard;
// verified by pact/provider/src/verify-org.ts, which registers the returned shapes).
//
// The signature is dynamic, so the contract pins the header FORMAT and the provider re-signs the replayed
// request with its test key (sign-org-token precedent); the body is exact (bound by the signed body_sha256).
// Imports only the pure @aramo/org-connections contract.

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';

// The tenant and owner the provider state seeds ('an organization with branding and an owner exists').
export const ORG_PLATFORM_COMMANDS_PACT_IDS = {
  tenant: '11111111-1111-7111-8111-111111111111',
  owner: '00000000-0000-7000-8000-0b0a00000001',
  operator: '00000000-0000-7000-8000-0c0e00000001',
} as const;
const IDS = ORG_PLATFORM_COMMANDS_PACT_IDS;

const PACT_DIR = resolve(__dirname, '../../../pacts');
const pact = new PactV4({ consumer: 'platform-admin', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' });

function signedHeaders(headers: Record<string, string>) {
  return {
    [ORG_S2S_CALLER_HEADER]: 'platform',
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    'content-type': 'application/json',
  };
}

function client(mockUrl: string): OrgPlatformCommandsHttpClient {
  return new OrgPlatformCommandsHttpClient({ env: { ORG_SERVICE_URL: mockUrl, ORG_S2S_KEY_PLATFORM: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
}

const nowSec = (): number => Math.floor(Date.now() / 1000);

describe('platform-admin → org platform command contracts (R-4)', () => {
  it('tenants/owner-invite-recorded: the operator resent the owner invitation', async () => {
    const request: OrgOwnerInviteRecordedRequestV1 = { tenant_id: IDS.tenant, owner_user_id: IDS.owner, reason: 'resend', actor_user_id: IDS.operator, request_id: 'pact-owner-invite' };
    const signed = buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path: ORG_TENANT_OWNER_INVITE_RECORDED_PATH, body: request, caller: 'platform', secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given('an organization with branding and an owner exists')
      .uponReceiving('an owner-invite record from platform-admin')
      .withRequest('POST', ORG_TENANT_OWNER_INVITE_RECORDED_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(request) }).headers(signedHeaders(signed.headers)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenant_id: IDS.tenant, recorded: true });
      })
      .executeTest(async (mock) => {
        expect(await client(mock.url).recordOwnerInviteSent(request)).toEqual({ tenant_id: IDS.tenant, recorded: true });
      });
  });

  it('tenants/lifecycle: the operator suspends an active organization', async () => {
    const request: OrgTenantLifecycleRequestV1 = {
      tenant_id: IDS.tenant,
      to: 'SUSPENDED',
      actor_user_id: IDS.operator,
      // The console's suspend action always carries a reason (SuspendTenantDto: reasonCode + reasonText);
      // org-service refuses a suspension without both (tenant.service.ts requireReason, 422).
      reason_code: 'policy_violation',
      reason_text: 'Repeated abuse reports',
      retention_policy_code: null,
      close_at: null,
      request_id: 'pact-tenant-suspend',
    };
    const signed = buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path: ORG_TENANT_LIFECYCLE_PATH, body: request, caller: 'platform', secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given('an organization with branding and an owner exists')
      .uponReceiving('a tenant suspension from platform-admin')
      .withRequest('POST', ORG_TENANT_LIFECYCLE_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(request) }).headers(signedHeaders(signed.headers)).jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenant_id: IDS.tenant, from: 'ACTIVE', to: 'SUSPENDED', changed: true });
      })
      .executeTest(async (mock) => {
        expect(await client(mock.url).transitionTenantLifecycle(request)).toEqual({ tenant_id: IDS.tenant, from: 'ACTIVE', to: 'SUSPENDED', changed: true });
      });
  });
});
