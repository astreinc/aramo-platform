import { describe, expect, it, vi } from 'vitest';

import {
  ORG_PRIVACY_FIND_PATH,
  ORG_PRIVACY_RETIRE_ACCOUNT_PATH,
  OrgPrivacyRequestsHttpClient,
  orgPrivacyCreateRequestProblem,
  orgPrivacyFindRequestProblem,
  orgPrivacyListRequestProblem,
  orgPrivacyRetireAccountRequestProblem,
  orgPrivacySubjectRequestProblem,
  orgPrivacyTransitionRequestProblem,
  orgS2sBodyDigest,
} from '../index.js';

// D-7(b) D-8 + PO ruling H1 — the privacy-request contract: body validation, the signed POST
// (body_sha256 bound), the answer checks and the fail-closed / refusal behaviour of the client.

const U = '00000000-0000-7000-8000-000000000001';
const T = '00000000-0000-7000-8000-000000000002';
const SYS = { actor_type: 'SYSTEM', actor_id: null };
const wire = {
  id: U,
  reference: 'PR-0000-0000-0001',
  product: 'SIGN',
  request_type: 'DELETION',
  subject_kind: 'ACCOUNT_HOLDER',
  channel: 'IN_APP',
  status: 'RECEIVED',
  status_label: 'Received',
  subject_user_id: U,
  subject_tenant_id: T,
  referred_tenant_id: null,
  contact_present: false,
  due_at: '2026-12-15T00:00:00.000Z',
  assigned_operator_id: null,
  inventory: null,
  completion_evidence: null,
  outcome_code: null,
  outcome_text: null,
  identity_validated_at: null,
  completed_at: null,
  created_at: '2026-12-15T00:00:00.000Z',
  updated_at: '2026-12-15T00:00:00.000Z',
};

function client(answer: { ok: boolean; status: number; body: unknown }) {
  const fetchFn = vi.fn(async (_url: string, _init: { method: string; headers: Record<string, string>; body?: string }) => ({ ok: answer.ok, status: answer.status, json: async () => answer.body }));
  const c = new OrgPrivacyRequestsHttpClient({ caller: 'sign', fetchFn, env: { ORG_SERVICE_URL: 'http://org:3005', ORG_S2S_KEY_SIGN: 'k' } as NodeJS.ProcessEnv });
  return { c, fetchFn };
}

describe('privacy-requests contract — validation', () => {
  it('create: the channel inputs are typed; an unknown field value is named', () => {
    const base = { request_id: 'rq', product: 'SIGN', request_type: 'DELETION', subject_kind: 'ACCOUNT_HOLDER', channel: 'IN_APP', subject_user_id: U, subject_tenant_id: T, actor: SYS };
    expect(orgPrivacyCreateRequestProblem(base)).toBeNull();
    expect(orgPrivacyCreateRequestProblem({ ...base, product: 'ATS' })).toBe('product');
    expect(orgPrivacyCreateRequestProblem({ ...base, contact_email: 'no-at-sign' })).toBe('contact_email');
    expect(orgPrivacyCreateRequestProblem({ ...base, actor: { actor_type: 'ROOT', actor_id: null } })).toBe('actor');
  });

  it('transition: the patch takes the record fields only', () => {
    const base = { request_id: 'rq', id: U, to: 'DATA_INVENTORY', actor: SYS };
    expect(orgPrivacyTransitionRequestProblem({ ...base, patch: { inventory: { a: 1 } } })).toBeNull();
    expect(orgPrivacyTransitionRequestProblem({ ...base, patch: { contact_email_hash: 'x' } })).toBe('patch');
    expect(orgPrivacyTransitionRequestProblem({ ...base, to: 'DONE' })).toBe('to');
    expect(orgPrivacyTransitionRequestProblem({ ...base, from: [] })).toBe('from');
  });

  it('find: exactly one of id / reference; the contact email only with a reference', () => {
    expect(orgPrivacyFindRequestProblem({ request_id: 'rq', id: U })).toBeNull();
    expect(orgPrivacyFindRequestProblem({ request_id: 'rq', reference: 'PR-1', contact_email: 'a@b.c' })).toBeNull();
    expect(orgPrivacyFindRequestProblem({ request_id: 'rq', id: U, reference: 'PR-1' })).toBe('id');
    expect(orgPrivacyFindRequestProblem({ request_id: 'rq', id: U, contact_email: 'a@b.c' })).toBe('contact_email');
  });

  it('list, subject, retire-account', () => {
    expect(orgPrivacyListRequestProblem({ request_id: 'rq', by: 'executing', product: 'SIGN', limit: 100 })).toBeNull();
    expect(orgPrivacyListRequestProblem({ request_id: 'rq', by: 'everything' })).toBe('by');
    expect(orgPrivacySubjectRequestProblem({ request_id: 'rq', email: 'a@b.c' })).toBeNull();
    expect(orgPrivacySubjectRequestProblem({ request_id: 'rq', email: 'a@b.c', user_id: U })).toBe('email');
    expect(orgPrivacyRetireAccountRequestProblem({ request_id: 'rq', id: U, step: 'deactivate' })).toBeNull();
    expect(orgPrivacyRetireAccountRequestProblem({ request_id: 'rq', id: U, step: 'complete', idp_retirement: 'deleted' })).toBeNull();
    expect(orgPrivacyRetireAccountRequestProblem({ request_id: 'rq', id: U, step: 'complete', idp_retirement: 'failed' })).toBe('idp_retirement');
  });
});

describe('privacy-requests contract — the client', () => {
  it('signs the POST with the body digest and checks the answer', async () => {
    const { c, fetchFn } = client({ ok: true, status: 200, body: { request: wire } });
    const out = await c.find({ request_id: 'rq', id: U });
    expect(out.request?.id).toBe(U);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`http://org:3005${ORG_PRIVACY_FIND_PATH}?body_sha256=${orgS2sBodyDigest({ request_id: 'rq', id: U })}`);
    expect(init.headers['x-aramo-org-s2s-caller']).toBe('sign');
  });

  it('fails closed on a malformed answer, an unreachable org-service and a missing key', async () => {
    await expect(client({ ok: true, status: 200, body: { request: { id: U } } }).c.find({ request_id: 'rq', id: U })).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE', reason: 'org_malformed' });
    const down = new OrgPrivacyRequestsHttpClient({ caller: 'sign', fetchFn: async () => Promise.reject(new Error('x')), env: { ORG_S2S_KEY_SIGN: 'k' } as NodeJS.ProcessEnv });
    await expect(down.find({ request_id: 'rq', id: U })).rejects.toMatchObject({ reason: 'org_unreachable' });
    const nokey = new OrgPrivacyRequestsHttpClient({ caller: 'sign', env: {} as NodeJS.ProcessEnv });
    await expect(nokey.find({ request_id: 'rq', id: U })).rejects.toMatchObject({ reason: 'not_configured' });
  });

  it('re-raises a refusal the person must see (409); a caller refusal fails closed', async () => {
    const refusal = { error: { code: 'IDEMPOTENCY_KEY_CONFLICT', message: 'changed', details: { reason: 'privacy_sign_data_not_deleted' } } };
    await expect(client({ ok: false, status: 409, body: refusal }).c.retireAccount({ request_id: 'rq', id: U, step: 'deactivate' })).rejects.toMatchObject({
      name: 'OrgCommandRefusedError',
      refusal: { status: 409, details: { reason: 'privacy_sign_data_not_deleted' } },
    });
    const callerRefused = { error: { code: 'INSUFFICIENT_PERMISSIONS', message: 'no', details: { reason: 'caller_not_allowed' } } };
    await expect(client({ ok: false, status: 403, body: callerRefused }).c.retireAccount({ request_id: 'rq', id: U, step: 'deactivate' })).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE' });
    expect(ORG_PRIVACY_RETIRE_ACCOUNT_PATH).toBe('/internal/org/privacy-requests/retire-account');
  });

  it('retire-account: an answer for the other step is malformed', async () => {
    const { c } = client({ ok: true, status: 200, body: { id: U, step: 'deactivate', memberships_deactivated: 1, users_deactivated: 1 } });
    await expect(c.retireAccount({ request_id: 'rq', id: U, step: 'complete', idp_retirement: 'deleted' })).rejects.toMatchObject({ reason: 'org_malformed' });
  });
});
