import { resolve } from 'node:path';

import { PactV4, MatchersV3 } from '@pact-foundation/pact';
import { describe, expect, it } from 'vitest';
import {
  AUTH_S2S_BODY_DIGEST_PARAM,
  AUTH_S2S_CALLER_HEADER,
  AUTH_S2S_SIGNATURE_HEADER,
  AUTH_S2S_TIMESTAMP_HEADER,
  AUTH_SIGN_IN_EMAIL_MATCHES_PATH,
  AUTH_SIGN_IN_EMAIL_PROOF_PATH,
  AUTH_SIGN_IN_IDPS_PATH,
  AUTH_SIGN_IN_LINK_CREATE_PATH,
  AUTH_SIGN_IN_LINK_FACTS_PATH,
  AUTH_SIGN_IN_LINKS_REMOVE_PATH,
  AuthSignInLinksHttpClient,
  authS2sBodyDigest,
  buildAuthS2sGet,
  buildAuthS2sPost,
  type AuthS2sCaller,
} from '@aramo/auth-connections';

const { regex, like, integer, eachLike } = MatchersV3;

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED S3b (PO ruling H1) — Pact
// `auth-sign-in-links`. The sign-in links (ExternalIdentity, ExternalIdentityIdp, PendingIdentityLink)
// are auth-service's; the other services reach them through its signed aramo-auth-s2s-v1 contracts.
//
// Consumers:
//   org-service   POST /internal/auth/sign-in-links/remove (account retirement removes the links)
//                 POST /internal/auth/sign-in-links/facts  (the retirement dependency facts)
//                 POST /internal/auth/sign-in-links/email-matches (S4b part 2: the verified-email lookup)
//                 POST /internal/auth/sign-in-links/link   (S4b part 2: operator-created accounts' Cognito link)
//   sign-service  GET  /internal/auth/sign-in-links/idps   (the sender's recorded sign-in providers)
//                 POST /internal/auth/sign-in-links/email-proof (S4b part 2: W2 rule 1 email proof)
// Provider: aramo-auth-service (apps/auth-service AuthSignInLinksController behind AuthS2sRequestGuard;
// verified by pact/provider/src/verify.ts, which re-signs each replayed request with its test key).

const SECRET = 'pact-test-auth-s2s-secret';
const TS_FORMAT = '^\\d{1,12}$';
const SIG_FORMAT = '^[A-Za-z0-9+/]{43}=$';
const SHA_FORMAT = '^[0-9a-f]{64}$';

// The user the provider state names (pact/provider/src/verify.ts).
export const AUTH_SIGN_IN_LINKS_PACT_IDS = {
  user: '00000000-0000-7000-8000-0a5100000001',
  email: 'ada.links@astre.example',
} as const;
const IDS = AUTH_SIGN_IN_LINKS_PACT_IDS;
const STATE = 'a user with sign-in links exists';
const REQUEST_ID = '00000000-0000-7000-8000-0a51000000ff';

const PACT_DIR = resolve(__dirname, '../../../pacts');
const pacts: Record<AuthS2sCaller, PactV4> = {
  org: new PactV4({ consumer: 'org-service', provider: 'aramo-auth-service', dir: PACT_DIR, logLevel: 'warn' }),
  sign: new PactV4({ consumer: 'sign-service', provider: 'aramo-auth-service', dir: PACT_DIR, logLevel: 'warn' }),
};
const KEY_ENV: Record<AuthS2sCaller, string> = { org: 'AUTH_S2S_KEY_ORG', sign: 'AUTH_S2S_KEY_SIGN' };

function signedHeaders(headers: Record<string, string>, caller: AuthS2sCaller, json: boolean) {
  return {
    [AUTH_S2S_CALLER_HEADER]: caller,
    [AUTH_S2S_TIMESTAMP_HEADER]: regex(TS_FORMAT, headers[AUTH_S2S_TIMESTAMP_HEADER] ?? ''),
    [AUTH_S2S_SIGNATURE_HEADER]: regex(SIG_FORMAT, headers[AUTH_S2S_SIGNATURE_HEADER] ?? ''),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

function client(caller: AuthS2sCaller, mockUrl: string): AuthSignInLinksHttpClient {
  return new AuthSignInLinksHttpClient({ caller, env: { AUTH_SERVICE_URL: mockUrl, [KEY_ENV[caller]]: SECRET } as NodeJS.ProcessEnv, timeoutMs: 10_000 });
}

function postHeaders(caller: AuthS2sCaller, path: string, body: object) {
  const signed = buildAuthS2sPost({ baseUrl: 'http://auth-service:3001', path, body, caller, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
  return signedHeaders(signed.headers, caller, true);
}

describe('org-service → auth sign-in links (H1)', () => {
  it('remove: retirement removes every sign-in link of the user and returns the counts', async () => {
    const request = { user_id: IDS.user, request_id: REQUEST_ID };
    await pacts.org
      .addInteraction()
      .given(STATE)
      .uponReceiving('a sign-in link removal from org-service')
      .withRequest('POST', AUTH_SIGN_IN_LINKS_REMOVE_PATH, (b) => {
        b.query({ [AUTH_S2S_BODY_DIGEST_PARAM]: regex(SHA_FORMAT, authS2sBodyDigest(request)) })
          .headers(postHeaders('org', AUTH_SIGN_IN_LINKS_REMOVE_PATH, request))
          .jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ user_id: IDS.user, external_identities: integer(1), external_identity_idps: integer(1), pending_links: integer(0) });
      })
      .executeTest(async (mock) => {
        const out = await client('org', mock.url).removeForUser(request);
        expect(out.user_id).toBe(IDS.user);
        expect(typeof out.external_identities).toBe('number');
      });
  });

  it('facts: the retirement dependency facts of the user', async () => {
    const request = { user_id: IDS.user, emails: [IDS.email], request_id: REQUEST_ID };
    await pacts.org
      .addInteraction()
      .given(STATE)
      .uponReceiving('a sign-in link facts read from org-service')
      .withRequest('POST', AUTH_SIGN_IN_LINK_FACTS_PATH, (b) => {
        b.query({ [AUTH_S2S_BODY_DIGEST_PARAM]: regex(SHA_FORMAT, authS2sBodyDigest(request)) })
          .headers(postHeaders('org', AUTH_SIGN_IN_LINK_FACTS_PATH, request))
          .jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ user_id: IDS.user, cognito_sub: like('pact-cognito-sub'), links: integer(1), shared_identity_users: integer(0) });
      })
      .executeTest(async (mock) => {
        const out = await client('org', mock.url).facts(request);
        expect(out.user_id).toBe(IDS.user);
      });
  });

  it('email-matches: which of the users hold a federated link proving the email', async () => {
    const request = { user_ids: [IDS.user], email: IDS.email, request_id: REQUEST_ID };
    await pacts.org
      .addInteraction()
      .given(STATE)
      .uponReceiving('a federated email-matches read from org-service')
      .withRequest('POST', AUTH_SIGN_IN_EMAIL_MATCHES_PATH, (b) => {
        b.query({ [AUTH_S2S_BODY_DIGEST_PARAM]: regex(SHA_FORMAT, authS2sBodyDigest(request)) })
          .headers(postHeaders('org', AUTH_SIGN_IN_EMAIL_MATCHES_PATH, request))
          .jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ user_ids: [IDS.user] });
      })
      .executeTest(async (mock) => {
        expect(await client('org', mock.url).emailMatches(request)).toEqual({ user_ids: [IDS.user] });
      });
  });

  it('link: an operator-created account is linked to its Cognito subject', async () => {
    const request = { user_id: IDS.user, provider: 'cognito', provider_subject: 'pact-new-cognito-sub', email_snapshot: IDS.email, request_id: REQUEST_ID };
    await pacts.org
      .addInteraction()
      .given(STATE)
      .uponReceiving('a sign-in link create from org-service')
      .withRequest('POST', AUTH_SIGN_IN_LINK_CREATE_PATH, (b) => {
        b.query({ [AUTH_S2S_BODY_DIGEST_PARAM]: regex(SHA_FORMAT, authS2sBodyDigest(request)) })
          .headers(postHeaders('org', AUTH_SIGN_IN_LINK_CREATE_PATH, request))
          .jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ user_id: IDS.user, outcome: 'linked' });
      })
      .executeTest(async (mock) => {
        expect(await client('org', mock.url).createLink(request)).toEqual({ user_id: IDS.user, outcome: 'linked' });
      });
  });
});

describe('sign-service → auth sign-in links', () => {
  it('email-proof: when a federated link proved the account email', async () => {
    const request = { user_id: IDS.user, email: IDS.email, request_id: REQUEST_ID };
    await pacts.sign
      .addInteraction()
      .given(STATE)
      .uponReceiving('an email-proof read from sign-service')
      .withRequest('POST', AUTH_SIGN_IN_EMAIL_PROOF_PATH, (b) => {
        b.query({ [AUTH_S2S_BODY_DIGEST_PARAM]: regex(SHA_FORMAT, authS2sBodyDigest(request)) })
          .headers(postHeaders('sign', AUTH_SIGN_IN_EMAIL_PROOF_PATH, request))
          .jsonBody(request);
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ user_id: IDS.user, proven_at: like('2026-01-02T03:04:05.000Z') });
      })
      .executeTest(async (mock) => {
        const out = await client('sign', mock.url).emailProof(request);
        expect(out.user_id).toBe(IDS.user);
        expect(typeof out.proven_at).toBe('string');
      });
  });

  it('idps: the sign-in providers recorded for the user', async () => {
    const query = { user_id: IDS.user };
    const signed = buildAuthS2sGet({ baseUrl: 'http://auth-service:3001', path: AUTH_SIGN_IN_IDPS_PATH, query, caller: 'sign', secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
    await pacts.sign
      .addInteraction()
      .given(STATE)
      .uponReceiving('a recorded sign-in providers read from sign-service')
      .withRequest('GET', AUTH_SIGN_IN_IDPS_PATH, (b) => {
        b.query(query).headers(signedHeaders(signed.headers, 'sign', false));
      })
      .willRespondWith(200, (b) => {
        b.jsonBody({ user_id: IDS.user, idps: eachLike('google') });
      })
      .executeTest(async (mock) => {
        const out = await client('sign', mock.url).recordedIdps({ user_id: IDS.user }, REQUEST_ID);
        expect(out.idps.length).toBeGreaterThan(0);
      });
  });
});
