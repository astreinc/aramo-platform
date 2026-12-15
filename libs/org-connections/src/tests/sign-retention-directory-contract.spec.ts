import { describe, expect, it } from 'vitest';

import {
  ORG_S2S_CALLER_HEADER,
  ORG_TENANT_LEGAL_HOLDS_PATH,
  ORG_USERS_LIFECYCLE_MAX,
  ORG_USERS_LIFECYCLE_PATH,
  OrgDirectoryUnavailableError,
  OrgSignRetentionDirectoryHttpClient,
  orgS2sBodyDigest,
  orgUsersLifecycleRequestProblem,
  type OrgDirectoryFetch,
} from '../index.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — Sign's batch-job read client: signed
// as `sign`, every answer shape-checked (the lifecycle answer must cover exactly the pairs asked), anything
// else fails closed.

const T1 = '01900000-0000-7000-8000-0000000000a1';
const T2 = '01900000-0000-7000-8000-0000000000a2';
const U1 = '01900000-0000-7000-8000-0000000000b1';
const U2 = '01900000-0000-7000-8000-0000000000b2';
const ENV = { ORG_S2S_KEY_SIGN: 'k', ORG_SERVICE_URL: 'http://org:3005' } as NodeJS.ProcessEnv;
const AS_OF = new Date('2026-12-14T10:00:00.000Z');

type Answer = { status: number; body?: unknown } | 'throws' | 'timeout' | ((body: unknown) => { status: number; body?: unknown });

function client(answer: Answer, env: NodeJS.ProcessEnv = ENV) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const fetchFn: OrgDirectoryFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) });
    if (answer === 'throws') throw new Error('ECONNREFUSED');
    if (answer === 'timeout') throw Object.assign(new Error('t'), { name: 'TimeoutError' });
    const a = typeof answer === 'function' ? answer(init.body === undefined ? undefined : JSON.parse(init.body)) : answer;
    return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.body };
  };
  const failures: string[] = [];
  return { c: new OrgSignRetentionDirectoryHttpClient({ fetchFn, env, onFailure: (w, r) => failures.push(`${w}:${r}`) }), calls, failures };
}

const echo = (body: unknown) => {
  const req = body as { as_of: string; pairs: Array<{ tenant_id: string; user_id: string }> };
  return { status: 200, body: { as_of: req.as_of, items: req.pairs.map((p) => ({ ...p, tenant_closed: p.tenant_id === T2, membership_inactive: false, user_inactive: p.user_id === U2 })) } };
};

describe('OrgSignRetentionDirectoryHttpClient', () => {
  it('legal holds: a signed GET as sign, the validated ids', async () => {
    const { c, calls } = client({ status: 200, body: { tenant_ids: [T1] } });
    expect(await c.tenantsUnderLegalHold('r1')).toEqual([T1]);
    expect(calls[0]?.url).toBe(`http://org:3005${ORG_TENANT_LEGAL_HOLDS_PATH}`);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.headers[ORG_S2S_CALLER_HEADER]).toBe('sign');
  });

  it('lifecycle: a signed POST with body_sha256, distinct pairs, request order kept', async () => {
    const { c, calls } = client(echo);
    const out = await c.usersLifecycle({ as_of: AS_OF, pairs: [{ tenant_id: T1, user_id: U1 }, { tenant_id: T2, user_id: U2 }, { tenant_id: T1, user_id: U1 }] });
    expect(out.map((i) => [i.tenant_id, i.user_id, i.tenant_closed, i.user_inactive])).toEqual([
      [T1, U1, false, false],
      [T2, U2, true, true],
    ]);
    const body = JSON.parse(calls[0]?.body ?? '{}');
    expect(body).toEqual({ as_of: AS_OF.toISOString(), pairs: [{ tenant_id: T1, user_id: U1 }, { tenant_id: T2, user_id: U2 }] });
    expect(calls[0]?.url).toBe(`http://org:3005${ORG_USERS_LIFECYCLE_PATH}?body_sha256=${orgS2sBodyDigest(body)}`);
    expect(calls[0]?.headers[ORG_S2S_CALLER_HEADER]).toBe('sign');
  });

  it('lifecycle: more than the batch limit is split into batches', async () => {
    const { c, calls } = client(echo);
    const pairs = Array.from({ length: ORG_USERS_LIFECYCLE_MAX + 1 }, (_, i) => ({ tenant_id: T1, user_id: `01900000-0000-7000-8000-${String(i).padStart(12, '0')}` }));
    expect(await c.usersLifecycle({ as_of: AS_OF, pairs })).toHaveLength(ORG_USERS_LIFECYCLE_MAX + 1);
    expect(calls).toHaveLength(2);
  });

  it('fails closed: a short, foreign or re-dated answer, a non-2xx, a transport error, a timeout, no key', async () => {
    const pairs = [{ tenant_id: T1, user_id: U1 }];
    const bad: Answer[] = [
      { status: 200, body: { as_of: AS_OF.toISOString(), items: [] } },
      { status: 200, body: { as_of: AS_OF.toISOString(), items: [{ tenant_id: T2, user_id: U1, tenant_closed: false, membership_inactive: false, user_inactive: false }] } },
      { status: 200, body: { as_of: '2026-12-15T10:00:00.000Z', items: [{ tenant_id: T1, user_id: U1, tenant_closed: false, membership_inactive: false, user_inactive: false }] } },
      { status: 200, body: { as_of: AS_OF.toISOString(), items: [{ tenant_id: T1, user_id: U1, tenant_closed: 'no', membership_inactive: false, user_inactive: false }] } },
      { status: 404 },
      { status: 503 },
      'throws',
      'timeout',
    ];
    for (const a of bad) await expect(client(a).c.usersLifecycle({ as_of: AS_OF, pairs })).rejects.toBeInstanceOf(OrgDirectoryUnavailableError);
    await expect(client({ status: 200, body: { tenant_ids: ['not-a-uuid'] } }).c.tenantsUnderLegalHold()).rejects.toBeInstanceOf(OrgDirectoryUnavailableError);
    await expect(client({ status: 404 }).c.tenantsUnderLegalHold()).rejects.toBeInstanceOf(OrgDirectoryUnavailableError);
    const none = client({ status: 200, body: { tenant_ids: [] } }, { ORG_SERVICE_URL: 'http://org:3005' } as NodeJS.ProcessEnv);
    await expect(none.c.tenantsUnderLegalHold()).rejects.toMatchObject({ reason: 'not_configured' });
    expect(none.calls).toHaveLength(0);
  });

  it('server-side body check: the first bad field', () => {
    expect(orgUsersLifecycleRequestProblem({ as_of: AS_OF.toISOString(), pairs: [{ tenant_id: T1, user_id: U1 }] })).toBeNull();
    expect(orgUsersLifecycleRequestProblem(null)).toBe('body');
    expect(orgUsersLifecycleRequestProblem({ as_of: 'x', pairs: [] })).toBe('as_of');
    expect(orgUsersLifecycleRequestProblem({ as_of: AS_OF.toISOString(), pairs: [] })).toBe('pairs');
    expect(orgUsersLifecycleRequestProblem({ as_of: AS_OF.toISOString(), pairs: [{ tenant_id: T1 }] })).toBe('pairs');
    expect(orgUsersLifecycleRequestProblem({ as_of: AS_OF.toISOString(), pairs: [{ tenant_id: T1, user_id: U1 }], cutoff: 1 })).toBe('cutoff');
  });
});
