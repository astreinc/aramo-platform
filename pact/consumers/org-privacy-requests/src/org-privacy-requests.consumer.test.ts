import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  ORG_PRIVACY_ASSIGN_PATH,
  ORG_PRIVACY_ATTEMPTS_PATH,
  ORG_PRIVACY_AVAILABILITY_PATH,
  ORG_PRIVACY_CLOSE_TENANT_PATH,
  ORG_PRIVACY_CONTACT_PATH,
  ORG_PRIVACY_CREATE_PATH,
  ORG_PRIVACY_DEPENDENCIES_PATH,
  ORG_PRIVACY_EVENT_PATH,
  ORG_PRIVACY_EVENTS_PATH,
  ORG_PRIVACY_FIND_PATH,
  ORG_PRIVACY_LIST_PATH,
  ORG_PRIVACY_PROOF_CONSUME_PATH,
  ORG_PRIVACY_PROOF_COUNT_PATH,
  ORG_PRIVACY_PROOF_ISSUE_PATH,
  ORG_PRIVACY_RETIRE_ACCOUNT_PATH,
  ORG_PRIVACY_SUBJECT_PATH,
  ORG_PRIVACY_TRANSITION_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  OrgPrivacyRequestsHttpClient,
  buildOrgPrivacyAvailabilityGet,
  buildOrgPrivacyPost,
  orgS2sBodyDigest,
  type OrgPrivacyRequests,
  type OrgS2sProductCaller,
} from '@aramo/org-connections';

const { regex, like, integer, eachLike } = MatchersV3;

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-8 + PO ruling H1 (S3b) — Pact
// `org-privacy-requests`. The privacy request records stay in the organization: Sign (the self-service
// and web flows, the execution worker, the account retirement) and platform-admin (the operator console)
// read and change them only through org-service's signed privacy contracts.
//
// Consumers (each joins the caller's existing aramo-org-service pact file):
//   sign-service   availability, create (IN_APP), transition, event, find, list (executing),
//                  execution-attempts, email-proofs/count|issue|consume, subject, dependencies,
//                  close-tenant, retire-account (deactivate, complete)
//   platform-admin create (OPERATOR), assign, list (queue), events, contact, subject (by email)
// Provider: aramo-org-service (OrgPrivacyRequestsController behind OrgS2sRequestGuard; verified by
// pact/provider/src/verify-org.ts, which seeds the states and registers the returned shapes).
//
// The signature is dynamic, so the contract pins the header FORMAT and the provider re-signs the replayed
// request with its test key; the body is exact (it is bound by the signed body_sha256). Imports only the
// pure @aramo/org-connections contract.

const SECRET = 'pact-test-org-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';
const UUID_FORMAT = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const ISO_FORMAT = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{3})?Z$';
const REF_FORMAT = '^PR-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$';
const ISO_EXAMPLE = '2026-12-15T10:00:00.000Z';

// The Personal organization, its account holder and the two privacy requests the provider states seed
// (pact/provider/src/verify-org.ts).
export const ORG_PRIVACY_PACT_IDS = {
  tenant: '00000000-0000-7000-8000-0e1500000000',
  holder: '00000000-0000-7000-8000-0e1500000001',
  membership: '00000000-0000-7000-8000-0e1500000011',
  received: '00000000-0000-7000-8000-0e1500000101',
  receivedRef: 'PR-0000-0000-0001',
  executing: '00000000-0000-7000-8000-0e1500000102',
  executingRef: 'PR-0000-0000-0002',
  history: '00000000-0000-7000-8000-0e1500000103',
  historyEvent: '00000000-0000-7000-8000-0e1500000301',
  operator: '00000000-0000-7000-8000-0e1500000201',
  holderEmail: 'ada.privacy@personal.example',
} as const;
const IDS = ORG_PRIVACY_PACT_IDS;

const PACT_DIR = resolve(__dirname, '../../../pacts');
const pacts: Record<'sign' | 'platform', PactV4> = {
  sign: new PactV4({ consumer: 'sign-service', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' }),
  platform: new PactV4({ consumer: 'platform-admin', provider: 'aramo-org-service', dir: PACT_DIR, logLevel: 'warn' }),
};

function signedHeaders(headers: Record<string, string>, caller: OrgS2sProductCaller, json: boolean) {
  return {
    [ORG_S2S_CALLER_HEADER]: caller,
    [ORG_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, headers[ORG_S2S_TIMESTAMP_HEADER] ?? ''),
    [ORG_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, headers[ORG_S2S_SIGNATURE_HEADER] ?? ''),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

function client(caller: 'sign' | 'platform', mockUrl: string): OrgPrivacyRequests {
  const key = caller === 'sign' ? 'ORG_S2S_KEY_SIGN' : 'ORG_S2S_KEY_PLATFORM';
  return new OrgPrivacyRequestsHttpClient({ caller, env: { ORG_SERVICE_URL: mockUrl, [key]: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
}

const nowSec = (): number => Math.floor(Date.now() / 1000);

/** A privacy request on the wire (OrgPrivacyRequestV1): fixed where the state pins it, typed elsewhere. */
function requestBody(fixed: Record<string, unknown>): Record<string, unknown> {
  return {
    id: regex(UUID_FORMAT, IDS.received),
    reference: regex(REF_FORMAT, IDS.receivedRef),
    product: 'SIGN',
    request_type: 'DELETION',
    subject_kind: 'ACCOUNT_HOLDER',
    channel: 'IN_APP',
    status: 'RECEIVED',
    status_label: like('Received'),
    subject_user_id: IDS.holder,
    subject_tenant_id: IDS.tenant,
    referred_tenant_id: null,
    contact_present: false,
    due_at: regex(ISO_FORMAT, ISO_EXAMPLE),
    assigned_operator_id: null,
    inventory: null,
    completion_evidence: null,
    outcome_code: null,
    outcome_text: null,
    identity_validated_at: null,
    completed_at: null,
    created_at: regex(ISO_FORMAT, ISO_EXAMPLE),
    updated_at: regex(ISO_FORMAT, ISO_EXAMPLE),
    ...fixed,
  };
}

/** One signed POST interaction, replayed through the real client call. */
async function post<T>(
  caller: 'sign' | 'platform',
  state: string | null,
  description: string,
  path: string,
  body: object,
  response: unknown,
  run: (c: OrgPrivacyRequests) => Promise<T>,
  check: (r: T) => void,
): Promise<void> {
  const signed = buildOrgPrivacyPost({ baseUrl: 'http://org-service:3005', path, body, caller, secret: SECRET, nowSec: nowSec() });
  const i = pacts[caller].addInteraction();
  const withState = state === null ? i : i.given(state);
  await withState
    .uponReceiving(description)
    .withRequest('POST', path, (b) => {
      b.query({ [ORG_S2S_BODY_DIGEST_PARAM]: orgS2sBodyDigest(body) }).headers(signedHeaders(signed.headers, caller, true)).jsonBody(body);
    })
    .willRespondWith(200, (b) => {
      b.jsonBody(response as never);
    })
    .executeTest(async (mock) => {
      check(await run(client(caller, mock.url)));
    });
}

const SYSTEM = { actor_type: 'SYSTEM' as const, actor_id: null };
const OPERATOR = { actor_type: 'OPERATOR' as const, actor_id: IDS.operator };

describe('sign-service → org privacy contracts (D-8, H1)', () => {
  it('availability: whether org-service holds the privacy email key', async () => {
    const signed = buildOrgPrivacyAvailabilityGet({ baseUrl: 'http://org-service:3005', caller: 'sign', secret: SECRET, nowSec: nowSec() });
    await pacts.sign
      .addInteraction()
      .uponReceiving('a privacy availability read from sign-service')
      .withRequest('GET', ORG_PRIVACY_AVAILABILITY_PATH, (b) => {
        b.headers(signedHeaders(signed.headers, 'sign', false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ email_key: true });
      })
      .executeTest(async (mock) => {
        expect(await client('sign', mock.url).availability('pact-availability')).toEqual({ email_key: true });
      });
  });

  it('create: an in-app deletion request of the account holder', async () => {
    const body = {
      request_id: 'pact-privacy-create',
      product: 'SIGN' as const,
      request_type: 'DELETION' as const,
      subject_kind: 'ACCOUNT_HOLDER' as const,
      channel: 'IN_APP' as const,
      subject_user_id: IDS.holder,
      subject_tenant_id: IDS.tenant,
      actor: { actor_type: 'SUBJECT' as const, actor_id: IDS.holder },
    };
    await post('sign', 'a Personal account holder exists for privacy requests', 'an in-app privacy request create from sign-service', ORG_PRIVACY_CREATE_PATH, body, requestBody({}), (c) => c.create(body), (r) => {
      expect(r.status).toBe('RECEIVED');
      expect(r.contact_present).toBe(false);
    });
  });

  it('transition: the request moves to IDENTITY_VALIDATED', async () => {
    const body = { request_id: 'pact-privacy-transition', id: IDS.received, to: 'IDENTITY_VALIDATED' as const, actor: SYSTEM };
    const response = requestBody({ id: IDS.received, reference: IDS.receivedRef, status: 'IDENTITY_VALIDATED', status_label: like('Identity validated'), identity_validated_at: regex(ISO_FORMAT, ISO_EXAMPLE) });
    await post('sign', 'a received privacy request of the account holder exists', 'a privacy request transition from sign-service', ORG_PRIVACY_TRANSITION_PATH, body, response, (c) => c.transition(body), (r) => {
      expect(r.status).toBe('IDENTITY_VALIDATED');
    });
  });

  it('event: a failed execution is recorded (and the request moves to the back of the queue)', async () => {
    const body = { request_id: 'pact-privacy-event', id: IDS.executing, event_type: 'EXECUTION_FAILED', actor: SYSTEM, payload: { error: 'pact' }, touch: true };
    await post('sign', 'an executing Sign deletion of the account holder exists', 'a privacy event from sign-service', ORG_PRIVACY_EVENT_PATH, body, { id: IDS.executing, recorded: true }, (c) => c.recordEvent(body), (r) => {
      expect(r.recorded).toBe(true);
    });
  });

  it('find: the request by id', async () => {
    const body = { request_id: 'pact-privacy-find', id: IDS.executing };
    const response = { request: requestBody({ id: IDS.executing, reference: IDS.executingRef, status: 'EXECUTING', status_label: like('Executing') }) };
    await post('sign', 'an executing Sign deletion of the account holder exists', 'a privacy request find from sign-service', ORG_PRIVACY_FIND_PATH, body, response, (c) => c.find(body), (r) => {
      expect(r.request?.id).toBe(IDS.executing);
    });
  });

  it('list: the executing Sign requests (the execution worker)', async () => {
    const body = { request_id: 'pact-privacy-list', by: 'executing' as const, product: 'SIGN' as const, limit: 20 };
    const response = { items: eachLike(requestBody({ id: regex(UUID_FORMAT, IDS.executing), reference: regex(REF_FORMAT, IDS.executingRef), status: 'EXECUTING', status_label: like('Executing') })) };
    await post('sign', 'an executing Sign deletion of the account holder exists', 'an executing privacy request list from sign-service', ORG_PRIVACY_LIST_PATH, body, response, (c) => c.list(body), (r) => {
      expect(r.items.length).toBeGreaterThan(0);
    });
  });

  it('execution-attempts: the failures since the request entered EXECUTING', async () => {
    const body = { request_id: 'pact-privacy-attempts', ids: [IDS.executing] };
    await post('sign', 'an executing Sign deletion of the account holder exists', 'a privacy execution-attempts read from sign-service', ORG_PRIVACY_ATTEMPTS_PATH, body, { items: [{ id: IDS.executing, attempts: 0, last_failure_at: null, last_error: null }] }, (c) => c.executionAttempts(body), (r) => {
      expect(r.items[0]?.attempts).toBe(0);
    });
  });

  it('email-proofs/count: proofs issued for an email since a time', async () => {
    const body = { request_id: 'pact-privacy-proof-count', email: 'guest@personal.example', since: ISO_EXAMPLE };
    await post('sign', null, 'a privacy email-proof count from sign-service', ORG_PRIVACY_PROOF_COUNT_PATH, body, { count: integer(0) }, (c) => c.proofCount(body), (r) => {
      expect(typeof r.count).toBe('number');
    });
  });

  it('email-proofs/issue: a one-time proof token for Sign to mail', async () => {
    const body = { request_id: 'pact-privacy-proof-issue', email: 'guest@personal.example', request_type: 'DELETION' as const, product: 'SIGN' as const };
    const response = { token: like('pact-proof-token'), proof_id: regex(UUID_FORMAT, IDS.received), expires_at: regex(ISO_FORMAT, ISO_EXAMPLE) };
    await post('sign', null, 'a privacy email-proof issue from sign-service', ORG_PRIVACY_PROOF_ISSUE_PATH, body, response, (c) => c.issueProof(body), (r) => {
      expect(r.token.length).toBeGreaterThan(0);
    });
  });

  it('email-proofs/consume: an unknown token proves nothing', async () => {
    const body = { request_id: 'pact-privacy-proof-consume', token: 'pact-unknown-proof-token' };
    await post('sign', null, 'a privacy email-proof consume of an unknown token from sign-service', ORG_PRIVACY_PROOF_CONSUME_PATH, body, { kind: 'none' }, (c) => c.consumeProof(body), (r) => {
      expect(r.kind).toBe('none');
    });
  });

  it('subject: the account holder in its organization', async () => {
    const body = { request_id: 'pact-privacy-subject', user_id: IDS.holder, tenant_id: IDS.tenant };
    const response = {
      subject: {
        user_id: IDS.holder,
        tenant_id: IDS.tenant,
        email: IDS.holderEmail,
        user_active: true,
        tenant_kind: 'PERSONAL',
        tenant_status: 'ACTIVE',
        legal_hold: false,
        membership_id: IDS.membership,
        membership_active: true,
        role_keys: ['tenant_owner'],
        is_owner: true,
      },
    };
    await post('sign', 'a Personal account holder exists for privacy requests', 'a privacy subject read from sign-service', ORG_PRIVACY_SUBJECT_PATH, body, response, (c) => c.subject(body), (r) => {
      expect(r.subject?.is_owner).toBe(true);
    });
  });

  it('dependencies: the organization part of the identity dependency inspection', async () => {
    const body = { request_id: 'pact-privacy-dependencies', user_id: IDS.holder, tenant_id: IDS.tenant };
    const response = {
      user_id: IDS.holder,
      tenant_id: IDS.tenant,
      a_other_products: [],
      b_other_memberships: 0,
      c_shared_identity_users: 0,
      d_platform_roles: [],
      tenant_legal_hold: false,
      cognito_sub: like('pact-cognito-sub'),
    };
    await post('sign', 'a Personal account holder exists for privacy requests', 'a privacy dependency inspection from sign-service', ORG_PRIVACY_DEPENDENCIES_PATH, body, response, (c) => c.dependencies(body), (r) => {
      expect(r.a_other_products).toEqual([]);
    });
  });

  it('close-tenant: the Personal organization of the account holder is closed', async () => {
    const body = { request_id: 'pact-privacy-close-tenant', id: IDS.executing };
    await post('sign', 'an executing Sign deletion whose Sign data is deleted exists', 'a privacy close-tenant from sign-service', ORG_PRIVACY_CLOSE_TENANT_PATH, body, { id: IDS.executing, tenant_closed: true }, (c) => c.closeTenant(body), (r) => {
      expect(r.tenant_closed).toBe(true);
    });
  });

  it('retire-account deactivate: membership and user are deactivated', async () => {
    const body = { request_id: 'pact-privacy-retire-deactivate', id: IDS.executing, step: 'deactivate' as const };
    await post('sign', 'an executing Sign deletion whose Sign data is deleted exists', 'a privacy retire-account deactivate from sign-service', ORG_PRIVACY_RETIRE_ACCOUNT_PATH, body, { id: IDS.executing, step: 'deactivate', memberships_deactivated: 1, users_deactivated: 1 }, (c) => c.retireAccount(body), (r) => {
      expect(r.step).toBe('deactivate');
    });
  });

  it('retire-account complete: the email is tombstoned and auth-service removes the sign-in links', async () => {
    const body = { request_id: 'pact-privacy-retire-complete', id: IDS.executing, step: 'complete' as const, idp_retirement: 'deleted' as const };
    const response = { id: IDS.executing, step: 'complete', email_tombstoned: 1, external_identities_removed: integer(1), external_identity_idps_removed: integer(1), pending_links_removed: integer(0) };
    await post('sign', 'a deactivated account holder whose Sign deletion is executing exists', 'a privacy retire-account complete from sign-service', ORG_PRIVACY_RETIRE_ACCOUNT_PATH, body, response, (c) => c.retireAccount(body), (r) => {
      expect(r.step).toBe('complete');
    });
  });
});

describe('platform-admin → org privacy contracts (D-8)', () => {
  it('create: an operator request with the contact email (stored only protected)', async () => {
    const body = {
      request_id: 'pact-privacy-operator-create',
      product: 'SIGN' as const,
      request_type: 'ACCESS' as const,
      subject_kind: 'GUEST_SIGNER' as const,
      channel: 'OPERATOR' as const,
      contact_email: 'guest@personal.example',
      actor: OPERATOR,
    };
    const response = requestBody({ request_type: 'ACCESS', subject_kind: 'GUEST_SIGNER', channel: 'OPERATOR', subject_user_id: null, subject_tenant_id: null, contact_present: true });
    await post('platform', null, 'an operator privacy request create from platform-admin', ORG_PRIVACY_CREATE_PATH, body, response, (c) => c.create(body), (r) => {
      expect(r.contact_present).toBe(true);
      expect(JSON.stringify(r)).not.toContain('guest@personal.example');
    });
  });

  it('assign: the request is assigned to an operator', async () => {
    const body = { request_id: 'pact-privacy-assign', id: IDS.received, operator_id: IDS.operator, actor: OPERATOR };
    const response = requestBody({ id: IDS.received, reference: IDS.receivedRef, status: like('RECEIVED'), assigned_operator_id: IDS.operator });
    await post('platform', 'a received privacy request of the account holder exists', 'a privacy request assign from platform-admin', ORG_PRIVACY_ASSIGN_PATH, body, response, (c) => c.assign(body), (r) => {
      expect(r.assigned_operator_id).toBe(IDS.operator);
    });
  });

  it('list: the operator queue', async () => {
    // Filtered to the seeded request's reference: one row whatever other requests earlier interactions created.
    const body = { request_id: 'pact-privacy-queue', by: 'queue' as const, status: 'RECEIVED' as const, reference: IDS.receivedRef, limit: 50 };
    const response = { items: [requestBody({ id: IDS.received, reference: IDS.receivedRef })] };
    await post('platform', 'a received privacy request of the account holder exists', 'a privacy queue list from platform-admin', ORG_PRIVACY_LIST_PATH, body, response, (c) => c.list(body), (r) => {
      expect(r.items.length).toBeGreaterThan(0);
    });
  });

  it('events: the history of a request', async () => {
    // A request no interaction changes, with exactly one (fixed) event: the history is append-only.
    const body = { request_id: 'pact-privacy-events', id: IDS.history };
    const response = {
      id: IDS.history,
      events: [
        {
          id: IDS.historyEvent,
          event_type: 'STATUS_CHANGED',
          from_status: null,
          to_status: 'RECEIVED',
          actor_type: 'SYSTEM',
          actor_id: null,
          payload: {},
          created_at: regex(ISO_FORMAT, ISO_EXAMPLE),
        },
      ],
    };
    await post('platform', 'a privacy request with a recorded history exists', 'a privacy events read from platform-admin', ORG_PRIVACY_EVENTS_PATH, body, response, (c) => c.events(body), (r) => {
      expect(r.events.length).toBeGreaterThan(0);
    });
  });

  it('contact: an in-app request carries no contact email', async () => {
    const body = { request_id: 'pact-privacy-contact', id: IDS.received };
    await post('platform', 'a received privacy request of the account holder exists', 'a privacy contact read from platform-admin', ORG_PRIVACY_CONTACT_PATH, body, { id: IDS.received, contact_email: null }, (c) => c.contact(body), (r) => {
      expect(r.contact_email).toBeNull();
    });
  });

  it('subject: the account whose sign-in email it is (the operator inventory)', async () => {
    const body = { request_id: 'pact-privacy-subject-by-email', email: IDS.holderEmail };
    const response = {
      subject: {
        user_id: IDS.holder,
        tenant_id: IDS.tenant,
        email: IDS.holderEmail,
        user_active: true,
        tenant_kind: 'PERSONAL',
        tenant_status: 'ACTIVE',
        legal_hold: false,
        membership_id: IDS.membership,
        membership_active: true,
        role_keys: ['tenant_owner'],
        is_owner: true,
      },
    };
    await post('platform', 'a Personal account holder exists for privacy requests', 'a privacy subject read by email from platform-admin', ORG_PRIVACY_SUBJECT_PATH, body, response, (c) => c.subject(body), (r) => {
      expect(r.subject?.user_id).toBe(IDS.holder);
    });
  });
});
