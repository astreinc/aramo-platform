import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_ORG_SERVICE_URL,
  ORG_EFFECTIVE_AUTHORIZATION_PATH,
  ORG_EFFECTIVE_AUTHORIZATION_TIMEOUT_MS,
  OrgEffectiveAuthorizationHttpClient,
  isOrgEffectiveAuthorizationResponseV1,
  orgEffectiveAuthorizationRequestProblem,
  type OrgEffectiveAuthorizationFetch,
} from '../lib/effective-authorization-contract.js';
import { ORG_S2S_BODY_DIGEST_PARAM, orgS2sBodyDigest } from '../lib/microsoft-token-request.js';
import { ORG_S2S_CALLER_HEADER, ORG_S2S_SIGNATURE_HEADER, ORG_S2S_TIMESTAMP_HEADER, verifyOrgServiceRequest } from '../lib/org-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 (D-6) — the caller side of the
// authorization endpoint: portal resolved locally, every other consumer one signed call, no caching,
// a 1 s timeout, and `unresolvable` on every failure (the JWT guard then fails closed).

const TENANT = '01900000-0000-7000-8000-0000000000e1';
const PRINCIPAL = '01900000-0000-7000-8000-0000000000e2';
const SITE = '01900000-0000-7000-8000-0000000000e3';
const KEY = 'org-s2s-effective-authorization-test-key';
const ENV = { ORG_S2S_KEY_AUTH: KEY, ORG_SERVICE_URL: 'http://org.test:3005/' } as NodeJS.ProcessEnv;
const INPUT = { tenant_id: TENANT, principal_id: PRINCIPAL, consumer_type: 'recruiter', actor_kind: 'user', token_authz_version: 4 };

function answering(body: unknown, status = 200) {
  return vi.fn<OrgEffectiveAuthorizationFetch>(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }));
}

function client(fetchFn: OrgEffectiveAuthorizationFetch, over: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
  const failures: string[] = [];
  const c = new OrgEffectiveAuthorizationHttpClient({
    caller: 'auth',
    portalScopes: ['portal:session:read'],
    fetchFn,
    env: over.env ?? ENV,
    ...(over.timeoutMs !== undefined ? { timeoutMs: over.timeoutMs } : {}),
    onFailure: (r) => failures.push(r),
  });
  return { c, failures };
}

describe('the portal consumer never leaves the service', () => {
  it('version 1 ⇒ the configured portal scopes; any other version ⇒ stale; no call either way', async () => {
    const f = answering({ status: 'ok', scopes: [] });
    const { c } = client(f);
    await expect(c.resolve({ ...INPUT, consumer_type: 'portal', token_authz_version: 1 })).resolves.toEqual({ status: 'ok', scopes: ['portal:session:read'] });
    await expect(c.resolve({ ...INPUT, consumer_type: 'portal', token_authz_version: 2 })).resolves.toEqual({ status: 'stale' });
    await expect(c.resolveCurrent({ tenant_id: TENANT, principal_id: PRINCIPAL, consumer_type: 'portal', actor_kind: 'user' })).resolves.toEqual({ status: 'unresolvable' });
    expect(f).not.toHaveBeenCalled();
  });
});

describe('every other consumer asks org-service, signed, every time', () => {
  it('posts the V1 body to the endpoint, bound by body_sha256 and signed by the caller key', async () => {
    const f = answering({ status: 'ok', scopes: ['requisition:read'] });
    const { c } = client(f);
    await expect(c.resolve({ ...INPUT, site_id: SITE })).resolves.toEqual({ status: 'ok', scopes: ['requisition:read'] });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] ?? [];
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({ ...INPUT, site_id: SITE });
    expect(url).toBe(`http://org.test:3005${ORG_EFFECTIVE_AUTHORIZATION_PATH}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(body)}`);
    expect(init?.method).toBe('POST');
    expect(init?.headers[ORG_S2S_CALLER_HEADER]).toBe('auth');
    const u = new URL(String(url));
    const verified = verifyOrgServiceRequest({
      method: 'POST',
      path: u.pathname,
      rawQuery: u.search.slice(1),
      callerHeader: init?.headers[ORG_S2S_CALLER_HEADER],
      timestampHeader: init?.headers[ORG_S2S_TIMESTAMP_HEADER],
      signatureHeader: init?.headers[ORG_S2S_SIGNATURE_HEADER],
      keyFor: (caller) => (caller === 'auth' ? KEY : undefined),
      allowedCallers: ['auth'],
      nowSec: Math.floor(Date.now() / 1000),
    });
    expect(verified).toEqual({ ok: true, caller: 'auth' });
  });

  it('never caches: the same request asks again', async () => {
    const f = answering({ status: 'ok', scopes: ['a'] });
    const { c } = client(f);
    await c.resolve(INPUT);
    await c.resolve(INPUT);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('stale and unresolvable from org-service come back unchanged', async () => {
    await expect(client(answering({ status: 'stale' })).c.resolve(INPUT)).resolves.toEqual({ status: 'stale' });
    await expect(client(answering({ status: 'unresolvable' })).c.resolve(INPUT)).resolves.toEqual({ status: 'unresolvable' });
  });

  it('COMMERCE-OWNER-1 R-4: plan capabilities pass through for consumer sign only', async () => {
    const answer = { status: 'ok', scopes: ['a'], capabilities: ['core', 'sign'] };
    await expect(client(answering(answer)).c.resolve({ ...INPUT, consumer_type: 'sign' })).resolves.toEqual(answer);
    await expect(client(answering(answer)).c.resolve({ ...INPUT, consumer_type: 'recruiter' })).resolves.toEqual({ status: 'ok', scopes: ['a'] });
  });

  it('resolveCurrent sends token_authz_version null', async () => {
    const f = answering({ status: 'ok', scopes: [] });
    const { c } = client(f);
    await c.resolveCurrent({ tenant_id: TENANT, principal_id: PRINCIPAL, consumer_type: 'sign', actor_kind: 'user' });
    expect(JSON.parse(String(f.mock.calls[0]?.[1].body))).toEqual({ tenant_id: TENANT, principal_id: PRINCIPAL, consumer_type: 'sign', actor_kind: 'user', token_authz_version: null });
  });

  it('the default base URL and the 1 s default timeout', async () => {
    expect(ORG_EFFECTIVE_AUTHORIZATION_TIMEOUT_MS).toBe(1000);
    const f = answering({ status: 'stale' });
    await client(f, { env: { ORG_S2S_KEY_AUTH: KEY } as NodeJS.ProcessEnv }).c.resolve(INPUT);
    expect(String(f.mock.calls[0]?.[0])).toMatch(new RegExp(`^${DEFAULT_ORG_SERVICE_URL}${ORG_EFFECTIVE_AUTHORIZATION_PATH}\\?`));
    expect(f.mock.calls[0]?.[1].signal).toBeInstanceOf(AbortSignal);
  });
});

describe('fail closed — every failure is unresolvable', () => {
  it('no key configured ⇒ not_configured, no call', async () => {
    const f = answering({ status: 'ok', scopes: ['a'] });
    const { c, failures } = client(f, { env: {} as NodeJS.ProcessEnv });
    await expect(c.resolve(INPUT)).resolves.toEqual({ status: 'unresolvable' });
    expect(failures).toEqual(['not_configured']);
    expect(f).not.toHaveBeenCalled();
  });

  it('a request org-service would refuse is not sent', async () => {
    const f = answering({ status: 'ok', scopes: ['a'] });
    const { c, failures } = client(f);
    await expect(c.resolve({ ...INPUT, tenant_id: 'not-a-uuid' })).resolves.toEqual({ status: 'unresolvable' });
    expect(failures).toEqual(['invalid_request']);
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'status_401'],
    [403, 'status_403'],
    [400, 'status_400'],
    [503, 'status_503'],
  ])('a %s answer ⇒ %s', async (status, reason) => {
    const { c, failures } = client(answering({ status: 'ok', scopes: ['a'] }, status));
    await expect(c.resolve(INPUT)).resolves.toEqual({ status: 'unresolvable' });
    expect(failures).toEqual([reason]);
  });

  it('a malformed answer ⇒ org_malformed', async () => {
    for (const body of [{ status: 'ok' }, { status: 'ok', scopes: [1] }, { status: 'stale', scopes: [] }, { status: 'maybe' }, null, []]) {
      const { c, failures } = client(answering(body));
      await expect(c.resolve(INPUT)).resolves.toEqual({ status: 'unresolvable' });
      expect(failures).toEqual(['org_malformed']);
    }
  });

  it('a transport error ⇒ org_unreachable; a timeout ⇒ timeout', async () => {
    const down = client(vi.fn<OrgEffectiveAuthorizationFetch>(async () => {
      throw new TypeError('fetch failed');
    }));
    await expect(down.c.resolve(INPUT)).resolves.toEqual({ status: 'unresolvable' });
    expect(down.failures).toEqual(['org_unreachable']);

    const slow = client(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason));
        }),
      { timeoutMs: 20 },
    );
    await expect(slow.c.resolve(INPUT)).resolves.toEqual({ status: 'unresolvable' });
    expect(slow.failures).toEqual(['timeout']);
  });
});

describe('the shapes', () => {
  it('request: unknown keys, non-uuids, unknown enums and bad revisions are named', () => {
    expect(orgEffectiveAuthorizationRequestProblem(INPUT)).toBeNull();
    expect(orgEffectiveAuthorizationRequestProblem({ ...INPUT, token_authz_version: null })).toBeNull();
    expect(orgEffectiveAuthorizationRequestProblem({ ...INPUT, token_authz_version: 0 })).toBeNull();
    expect(orgEffectiveAuthorizationRequestProblem([])).toBe('body');
    expect(orgEffectiveAuthorizationRequestProblem({ ...INPUT, extra: 1 })).toBe('extra');
    expect(orgEffectiveAuthorizationRequestProblem({ ...INPUT, principal_id: 'x' })).toBe('principal_id');
    expect(orgEffectiveAuthorizationRequestProblem({ ...INPUT, consumer_type: 'portal' })).toBe('consumer_type');
    expect(orgEffectiveAuthorizationRequestProblem({ ...INPUT, actor_kind: 'x' })).toBe('actor_kind');
    expect(orgEffectiveAuthorizationRequestProblem({ ...INPUT, site_id: 3 })).toBe('site_id');
    expect(orgEffectiveAuthorizationRequestProblem({ ...INPUT, token_authz_version: '1' })).toBe('token_authz_version');
    const { token_authz_version: _omit, ...missing } = INPUT;
    expect(orgEffectiveAuthorizationRequestProblem(missing)).toBe('token_authz_version');
  });

  it('response: exactly its keys', () => {
    expect(isOrgEffectiveAuthorizationResponseV1({ status: 'ok', scopes: ['a'] })).toBe(true);
    expect(isOrgEffectiveAuthorizationResponseV1({ status: 'ok', scopes: [] })).toBe(true);
    expect(isOrgEffectiveAuthorizationResponseV1({ status: 'stale' })).toBe(true);
    expect(isOrgEffectiveAuthorizationResponseV1({ status: 'unresolvable' })).toBe(true);
    expect(isOrgEffectiveAuthorizationResponseV1({ status: 'ok', scopes: ['a'], extra: 1 })).toBe(false);
    // COMMERCE-OWNER-1 R-4 — the optional plan capabilities (consumer sign).
    expect(isOrgEffectiveAuthorizationResponseV1({ status: 'ok', scopes: ['a'], capabilities: ['core', 'sign'] })).toBe(true);
    expect(isOrgEffectiveAuthorizationResponseV1({ status: 'ok', scopes: ['a'], capabilities: [1] })).toBe(false);
    expect(isOrgEffectiveAuthorizationResponseV1({ status: 'ok', scopes: ['a'], capabilities: 'sign' })).toBe(false);
    expect(isOrgEffectiveAuthorizationResponseV1({ status: 'stale', capabilities: [] })).toBe(false);
    expect(isOrgEffectiveAuthorizationResponseV1({ status: 'unresolvable', scopes: [] })).toBe(false);
  });
});
