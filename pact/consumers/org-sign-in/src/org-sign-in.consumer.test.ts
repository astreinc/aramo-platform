import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_AUDIT_EVENTS_PATH,
  ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_SIGN_IN_HOST_PATH,
  ORG_SIGN_IN_IDP_POLICY_PATH,
  ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH,
  ORG_SIGN_IN_MINT_PATH,
  ORG_SIGN_IN_TENANTS_PATH,
  ORG_SIGN_IN_USER_BY_EMAIL_PATH,
  ORG_TENANT_STATUS_TRANSITION_PATH,
  OrgSignInDirectoryHttpClient,
  buildOrgAuditEventRequest,
  buildOrgSignInGet,
  buildOrgSignInPost,
  orgS2sBodyDigest,
  type OrgAuditEventRequestV1,
  type OrgSignInIdpPolicyRequestV1,
  type OrgSignInLinkAttachPolicyRequestV1,
  type OrgTenantStatusTransitionRequestV1,
} from '@aramo/org-connections';

const { regex, like, integer } = MatchersV3;

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / S4 — Pact `org-sign-in`. auth-service (the
// compact-token minter) resolves a sign-in through org-service's signed sign-in contracts instead of reading
// and writing the identity schema. Consumer auth-service (joins its existing aramo-org-service pact file with
// the R-1 authorization interactions). Provider: aramo-org-service (apps/org-service sign-in controllers
// behind OrgS2sRequestGuard; verified by pact/provider/src/verify-org.ts, which registers the returned shapes).
//
// The signature is dynamic, so the contract pins the header FORMAT and the provider re-signs the replayed
// request with its test key (sign-org-token precedent); a command body is exact (bound by the signed
// body_sha256). Imports only the pure @aramo/org-connections contract.

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';
const BASE = 'http://org-service:3005';

// The tenant and people the provider state seeds (pact/provider/src/verify-org.ts).
export const ORG_SIGN_IN_PACT_IDS = {
  tenant: '11111111-1111-7111-8111-111111111111',
  owner: '00000000-0000-7000-8000-05190000e001',
  member: '00000000-0000-7000-8000-05190000e002',
  ownerEmail: 'owner.sign-in@astre.example',
  slug: 'pact-sign-in',
} as const;
const IDS = ORG_SIGN_IN_PACT_IDS;
const STATE = 'an organization with a PROVISIONED tenant, its owner and a member exists for sign-in';

const PACT_DIR = resolve(__dirname, '../../../pacts');
const pact = new PactV4({ consumer: 'auth-service', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' });

function signedHeaders(headers: Record<string, string>, json: boolean) {
  return {
    [ORG_S2S_CALLER_HEADER]: 'auth',
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

const client = (mockUrl: string): OrgSignInDirectoryHttpClient =>
  new OrgSignInDirectoryHttpClient({ env: { ORG_SERVICE_URL: mockUrl, ORG_S2S_KEY_AUTH: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
const nowSec = (): number => Math.floor(Date.now() / 1000);

describe('auth-service → org sign-in reads (R-2)', () => {
  it('users/by-email: the account holding a verified email', async () => {
    const q = { email: IDS.ownerEmail };
    const signed = buildOrgSignInGet({ baseUrl: BASE, path: ORG_SIGN_IN_USER_BY_EMAIL_PATH, query: q, secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given(STATE)
      .uponReceiving('a sign-in user read by email from auth-service')
      .withRequest('GET', ORG_SIGN_IN_USER_BY_EMAIL_PATH, (b) => {
        b.query(q).headers(signedHeaders(signed.headers, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ user_id: IDS.owner, email: IDS.ownerEmail, is_active: true });
      })
      .executeTest(async (mock) => {
        expect(await client(mock.url).userByEmail(IDS.ownerEmail)).toEqual({ user_id: IDS.owner, email: IDS.ownerEmail, is_active: true });
      });
  });

  it('tenants: the user\'s active tenants', async () => {
    const q = { user_id: IDS.owner };
    const signed = buildOrgSignInGet({ baseUrl: BASE, path: ORG_SIGN_IN_TENANTS_PATH, query: q, secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given(STATE)
      .uponReceiving('a sign-in tenants read from auth-service')
      .withRequest('GET', ORG_SIGN_IN_TENANTS_PATH, (b) => {
        b.query(q).headers(signedHeaders(signed.headers, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ user_id: IDS.owner, tenants: [{ tenant_id: IDS.tenant, kind: 'BUSINESS', status: 'PROVISIONED' }] });
      })
      .executeTest(async (mock) => {
        const r = await client(mock.url).tenantsOfUser(IDS.owner);
        expect(r.tenants[0]?.tenant_id).toBe(IDS.tenant);
      });
  });

  it('mint: the platform consumer (entitlement-exempt) — scopes and the current authorization version', async () => {
    const q = { tenant_id: IDS.tenant, user_id: IDS.member, consumer: 'platform' };
    const signed = buildOrgSignInGet({ baseUrl: BASE, path: ORG_SIGN_IN_MINT_PATH, query: q, secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given(STATE)
      .uponReceiving('a sign-in mint read from auth-service')
      .withRequest('GET', ORG_SIGN_IN_MINT_PATH, (b) => {
        b.query(q).headers(signedHeaders(signed.headers, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ status: 'ok', tenant_id: IDS.tenant, user_id: IDS.member, site_id: null, scopes: [], authz_version: integer(3) });
      })
      .executeTest(async (mock) => {
        const r = await client(mock.url).mint({ tenant_id: IDS.tenant, user_id: IDS.member, consumer: 'platform' });
        expect(r).toMatchObject({ status: 'ok', authz_version: 3 });
      });
  });

  it('host: the active tenant at a slug and its pinned provider', async () => {
    const q = { slug: IDS.slug };
    const signed = buildOrgSignInGet({ baseUrl: BASE, path: ORG_SIGN_IN_HOST_PATH, query: q, secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given(STATE)
      .uponReceiving('a sign-in host read from auth-service')
      .withRequest('GET', ORG_SIGN_IN_HOST_PATH, (b) => {
        b.query(q).headers(signedHeaders(signed.headers, false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenant_id: IDS.tenant, identity_provider: 'google' });
      })
      .executeTest(async (mock) => {
        expect(await client(mock.url).hostBySlug(IDS.slug)).toEqual({ tenant_id: IDS.tenant, identity_provider: 'google' });
      });
  });
});

describe('auth-service → org sign-in commands (R-2 / R-4)', () => {
  it('idp-policy: a returning sign-in from the recorded provider is allowed', async () => {
    const body: OrgSignInIdpPolicyRequestV1 = { user_id: IDS.owner, tenant_id: IDS.tenant, idp: 'google', linking: false, recorded_idps: ['google'], has_unrecorded_link: false, request_id: 'pact-idp' };
    const signed = buildOrgSignInPost({ baseUrl: BASE, path: ORG_SIGN_IN_IDP_POLICY_PATH, body, secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given(STATE)
      .uponReceiving('a sign-in provider decision from auth-service')
      .withRequest('POST', ORG_SIGN_IN_IDP_POLICY_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(body) }).headers(signedHeaders(signed.headers, true)).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ ok: true, pinned_now: false });
      })
      .executeTest(async (mock) => {
        expect(await client(mock.url).idpPolicy(body)).toEqual({ ok: true, pinned_now: false });
      });
  });

  // D-7(b) S4b part 2 — proven account linking (Apple Go-Live A1 L-5) writes auth-service's link tables; the
  // organization facts it is decided on come from org-service (read-only).
  it('link-attach-policy: the organization facts a proven account link is decided on', async () => {
    const body: OrgSignInLinkAttachPolicyRequestV1 = { user_id: IDS.owner, idp: 'google', request_id: 'pact-link-attach' };
    const signed = buildOrgSignInPost({ baseUrl: BASE, path: ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH, body, secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given(STATE)
      .uponReceiving('a link-attach policy read from auth-service')
      .withRequest('POST', ORG_SIGN_IN_LINK_ATTACH_POLICY_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(body) }).headers(signedHeaders(signed.headers, true)).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ user_id: IDS.owner, active: true, account_email: IDS.ownerEmail, idp_permitted: like(true) });
      })
      .executeTest(async (mock) => {
        const out = await client(mock.url).linkAttachPolicy(body);
        expect(out).toMatchObject({ user_id: IDS.owner, active: true, account_email: IDS.ownerEmail });
      });
  });

  it('invitations/activate-accepted: the user\'s accepted memberships flip active', async () => {
    const body = { user_id: IDS.owner, request_id: 'pact-activate' };
    const signed = buildOrgSignInPost({ baseUrl: BASE, path: ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH, body, secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given(STATE)
      .uponReceiving('an accepted-membership activation from auth-service')
      .withRequest('POST', ORG_INVITATIONS_ACTIVATE_ACCEPTED_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(body) }).headers(signedHeaders(signed.headers, true)).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ user_id: IDS.owner, activated: integer(0) });
      })
      .executeTest(async (mock) => {
        expect((await client(mock.url).activateAccepted(body)).user_id).toBe(IDS.owner);
      });
  });

  it('tenants/status/transition: the owner\'s first session takes the tenant ACTIVE', async () => {
    const body: OrgTenantStatusTransitionRequestV1 = { tenant_id: IDS.tenant, user_id: IDS.owner, to: 'ACTIVE', source: 'owner_first_session', request_id: 'pact-transition' };
    const signed = buildOrgSignInPost({ baseUrl: BASE, path: ORG_TENANT_STATUS_TRANSITION_PATH, body, secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given(STATE)
      .uponReceiving('an owner first-session tenant activation from auth-service')
      .withRequest('POST', ORG_TENANT_STATUS_TRANSITION_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(body) }).headers(signedHeaders(signed.headers, true)).jsonBody(body);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ tenant_id: IDS.tenant, status: 'ACTIVE', changed: true });
      })
      .executeTest(async (mock) => {
        expect(await client(mock.url).transitionTenantStatus(body)).toEqual({ tenant_id: IDS.tenant, status: 'ACTIVE', changed: true });
      });
  });

  it('audit-events: a session issued in the tenant (allowlist version 2)', async () => {
    const event: OrgAuditEventRequestV1 = {
      tenant_id: IDS.tenant,
      actor_type: 'user',
      actor_id: IDS.owner,
      event_type: 'identity.session.issued',
      subject_id: IDS.owner,
      event_payload: { consumer: 'sign' },
    };
    const signed = buildOrgAuditEventRequest({ baseUrl: BASE, event, caller: 'auth', secret: SECRET, nowSec: nowSec() });
    await pact
      .addInteraction()
      .given(STATE)
      .uponReceiving('a session audit event from auth-service')
      .withRequest('POST', ORG_AUDIT_EVENTS_PATH, (b) => {
        b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(event) }).headers(signedHeaders(signed.headers, true)).jsonBody(event);
      })
      .willRespondWith(201, (b) => {
        b.jsonBody({ id: like('01900000-0000-7000-8000-000000000001') });
      })
      .executeTest(async (mock) => {
        expect(typeof (await client(mock.url).recordAudit(event)).id).toBe('string');
      });
  });
});
