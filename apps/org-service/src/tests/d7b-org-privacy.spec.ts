import type { ExecutionContext } from '@nestjs/common';
import { OrgPrivacyService } from '@aramo/identity';
import {
  ORG_PRIVACY_CONTACT_PATH,
  ORG_PRIVACY_CREATE_PATH,
  ORG_PRIVACY_RETIRE_ACCOUNT_PATH,
  buildOrgPrivacyPost,
} from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';
import { OrgPrivacyRequestsController } from '../app/privacy/org-privacy.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED D-8 + PO ruling H1 — org-service's
// privacy-request contracts: the route caller lists (sign / platform), the signed body, and the
// per-caller policy OrgPrivacyService enforces (actors, channels, the Sign flow's transitions, the event
// allowlists) plus the account-retirement orchestration (Sign data reported deleted first; deactivate
// re-checks (a)–(d); complete = email tombstone, then auth-service removes the sign-in links).

const SAVED = { ...process.env };
const SECRET = 'org-s2s-privacy-test-secret';
const R = '01900000-0000-7000-8000-0000000000d1';
const U = '01900000-0000-7000-8000-0000000000d2';
const T = '01900000-0000-7000-8000-0000000000d3';
const OP = '01900000-0000-7000-8000-0000000000d4';
const P = '01900000-0000-7000-8000-0000000000d5';
const SYS = { actor_type: 'SYSTEM' as const, actor_id: null };
const NOW = new Date('2026-12-15T10:00:00.000Z');

beforeEach(() => {
  for (const k of ['ORG_S2S_KEY_SIGN', 'ORG_S2S_KEY_PLATFORM', 'ORG_S2S_KEY_ATS']) process.env[k] = SECRET;
});
afterEach(() => {
  process.env = { ...SAVED };
});

function rec(over: Record<string, unknown> = {}) {
  return {
    id: R,
    reference: 'PR-0000-0000-0001',
    product: 'SIGN',
    request_type: 'DELETION',
    subject_kind: 'ACCOUNT_HOLDER',
    channel: 'IN_APP',
    status: 'EXECUTING',
    subject_user_id: U,
    subject_tenant_id: T,
    referred_tenant_id: null,
    contact_email_hash: null,
    contact_email_ciphertext: null,
    due_at: NOW,
    assigned_operator_id: null,
    inventory: null,
    completion_evidence: null,
    outcome_code: null,
    outcome_text: null,
    identity_validated_at: NOW,
    completed_at: null,
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}
const subject = (over: Record<string, unknown> = {}) => ({
  user_id: U,
  tenant_id: T,
  email: 'pat@example.test',
  user_active: true,
  tenant_kind: 'PERSONAL',
  tenant_status: 'ACTIVE',
  legal_hold: false,
  membership_id: 'm',
  membership_active: true,
  role_keys: ['tenant_owner'],
  is_owner: true,
  ...over,
});

function service(over: { rec?: Record<string, unknown>; subject?: Record<string, unknown> | null; caps?: string[]; signDataDeleted?: boolean; proof?: unknown; links?: false; shared?: number } = {}) {
  const order: string[] = [];
  const r = rec(over.rec);
  const requests = {
    findById: vi.fn(async () => r),
    findByReference: vi.fn(async () => r),
    create: vi.fn(async (i: Record<string, unknown>) => ({ ...r, status: 'RECEIVED', channel: i['channel'], contact_email_ciphertext: (i['contact_protected'] as { ciphertext?: string } | undefined)?.ciphertext ?? null })),
    linkProof: vi.fn(async () => undefined),
    transition: vi.fn(async (_id: string, to: string) => ({ ...r, status: to })),
    recordEvent: vi.fn(async () => undefined),
    contactMatches: vi.fn(() => false),
    findEmailProof: vi.fn(async () => over.proof ?? null),
    eventSinceExecuting: vi.fn(async () => over.signDataDeleted !== false),
  };
  const subjects = {
    context: vi.fn(async () => (over.subject === null ? null : subject(over.subject))),
    findAccountByEmail: vi.fn(async () => ({ user_id: U, tenant_id: T })),
    retireAccountHolder: vi.fn(async () => {
      order.push('deactivate');
      return { memberships_deactivated: 1, users_deactivated: 1 };
    }),
    dependencyFacts: vi.fn(async () => ({ email: 'Pat@Example.test', legal_hold: false, b_other_memberships: 0, d_platform_roles: [] })),
    tombstoneRetiredEmail: vi.fn(async () => {
      order.push('tombstone');
      return { email_tombstoned: 1 };
    }),
  };
  const tenants = {
    transitionTenantStatus: vi.fn(async (a: { to: string }) => {
      order.push(`tenant:${a.to}`);
      return { changed: true };
    }),
  };
  const entitlements = { getCapabilities: vi.fn(async () => new Set(over.caps ?? ['core', 'sign'])) };
  const links = {
    removeForUser: vi.fn(async () => {
      order.push('links');
      return { user_id: U, external_identities: 2, external_identity_idps: 1, pending_links: 1 };
    }),
    facts: vi.fn(async () => ({ user_id: U, cognito_sub: 'sub-1', links: 2, shared_identity_users: over.shared ?? 0 })),
  };
  const svc = new OrgPrivacyService(requests as never, subjects as never, tenants as never, entitlements as never, over.links === false ? undefined : (links as never));
  return { svc, requests, subjects, tenants, links, order };
}

describe('D-7(b) D-8 — org-service privacy-request contracts: the route caller lists', () => {
  function guard(path: string, caller: 'sign' | 'platform' | 'ats') {
    const signed = buildOrgPrivacyPost({ baseUrl: 'http://org-service:3005', path, body: { request_id: 'rq', id: R }, caller, secret: SECRET, nowSec: Math.floor(Date.now() / 1000) });
    const u = new URL(signed.url);
    const req = { method: 'POST', originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers: signed.headers, requestId: 'r' };
    return () => new OrgS2sRequestGuard().canActivate({ switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext);
  }

  it('platform-only routes refuse sign; sign-only routes refuse platform; no other caller', () => {
    expect(guard(ORG_PRIVACY_CONTACT_PATH, 'platform')()).toBe(true);
    expect(guard(ORG_PRIVACY_CONTACT_PATH, 'sign')).toThrow(expect.objectContaining({ statusCode: 403 }));
    expect(guard(ORG_PRIVACY_RETIRE_ACCOUNT_PATH, 'sign')()).toBe(true);
    expect(guard(ORG_PRIVACY_RETIRE_ACCOUNT_PATH, 'platform')).toThrow(expect.objectContaining({ statusCode: 403 }));
    expect(guard(ORG_PRIVACY_CREATE_PATH, 'ats')).toThrow(expect.objectContaining({ statusCode: 403 }));
  });

  it('the controller refuses a body that does not match its signed digest', async () => {
    const { svc } = service();
    const ctl = new OrgPrivacyRequestsController(svc);
    await expect(ctl.find({ request_id: 'rq', id: R }, 'f'.repeat(64), { orgS2sVerifiedCaller: 'sign' } as never, 'rq')).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe('D-7(b) D-8 — the per-caller policy', () => {
  it('actors: sign acts as SUBJECT / SYSTEM only; platform as a named OPERATOR only', async () => {
    const { svc } = service();
    await expect(svc.transition('sign', { request_id: 'rq', id: R, to: 'DATA_INVENTORY', actor: { actor_type: 'OPERATOR', actor_id: OP } })).rejects.toMatchObject({ statusCode: 403, context: { details: { reason: 'privacy_actor_not_allowed' } } });
    await expect(svc.transition('platform', { request_id: 'rq', id: R, to: 'DATA_INVENTORY', actor: SYS })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('sign: EXECUTING only for a self-service IN_APP account-holder deletion; COMPLETED only from EXECUTING', async () => {
    const web = service({ rec: { channel: 'WEB', status: 'DATA_INVENTORY' } });
    await expect(web.svc.transition('sign', { request_id: 'rq', id: R, to: 'EXECUTING', actor: SYS })).rejects.toMatchObject({ context: { details: { reason: 'privacy_self_service_execution_not_allowed' } } });
    const member = service({ rec: { subject_kind: 'BUSINESS_MEMBER', status: 'DATA_INVENTORY' } });
    await expect(member.svc.transition('sign', { request_id: 'rq', id: R, to: 'EXECUTING', actor: SYS })).rejects.toMatchObject({ statusCode: 403 });
    const ok = service({ rec: { status: 'DATA_INVENTORY' } });
    await ok.svc.transition('sign', { request_id: 'rq', id: R, to: 'EXECUTING', actor: SYS });
    expect(ok.requests.transition).toHaveBeenCalledWith(R, 'EXECUTING', SYS, { requestId: 'rq' });
    await ok.svc.transition('sign', { request_id: 'rq', id: R, to: 'COMPLETED', actor: SYS, from: ['DATA_INVENTORY'] });
    expect(ok.requests.transition).toHaveBeenLastCalledWith(R, 'COMPLETED', SYS, { requestId: 'rq', from: ['EXECUTING'] });
    await expect(ok.svc.transition('sign', { request_id: 'rq', id: R, to: 'DENIED_WITH_REASON', actor: SYS })).rejects.toMatchObject({ context: { details: { reason: 'privacy_transition_not_allowed' } } });
  });

  it('events: each caller appends only its own', async () => {
    const { svc, requests } = service();
    await svc.recordEvent('sign', { request_id: 'rq', id: R, event_type: 'EXECUTION_FAILED', actor: SYS, payload: { error: 'E' }, touch: true });
    expect(requests.recordEvent).toHaveBeenCalledWith(R, 'EXECUTION_FAILED', SYS, { error: 'E' }, expect.any(Date), { touch: true });
    await expect(svc.recordEvent('sign', { request_id: 'rq', id: R, event_type: 'CONTACT_REVEALED', actor: SYS })).rejects.toMatchObject({ statusCode: 403 });
    await expect(svc.recordEvent('platform', { request_id: 'rq', id: R, event_type: 'SIGN_DATA_DELETED', actor: { actor_type: 'OPERATOR', actor_id: OP } })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('create: sign IN_APP names the subject; sign WEB comes from a consumed, unlinked proof (contact copied, proof linked); platform OPERATOR only', async () => {
    const inApp = service();
    await inApp.svc.create('sign', { request_id: 'rq', product: 'SIGN', request_type: 'DELETION', subject_kind: 'ACCOUNT_HOLDER', channel: 'IN_APP', subject_user_id: U, subject_tenant_id: T, actor: { actor_type: 'SUBJECT', actor_id: U } });
    expect(inApp.requests.create).toHaveBeenCalledWith(expect.objectContaining({ channel: 'IN_APP', subject_user_id: U, subject_tenant_id: T }));
    await expect(inApp.svc.create('sign', { request_id: 'rq', product: 'SIGN', request_type: 'DELETION', subject_kind: 'ACCOUNT_HOLDER', channel: 'OPERATOR', contact_email: 'a@b.c', actor: SYS })).rejects.toMatchObject({ statusCode: 403 });

    const proof = { id: P, consumed_at: NOW, request_id: null, product: 'SIGN', request_type: 'DELETION', email_hash: 'h', email_ciphertext: 'c' };
    const web = service({ proof });
    const out = await web.svc.create('sign', { request_id: 'rq', product: 'SIGN', request_type: 'DELETION', subject_kind: 'GUEST_SIGNER', channel: 'WEB', email_proof_id: P, actor: SYS });
    expect(web.requests.create).toHaveBeenCalledWith(expect.objectContaining({ channel: 'WEB', contact_protected: { hash: 'h', ciphertext: 'c' } }));
    expect(web.requests.linkProof).toHaveBeenCalledWith(P, R);
    expect(out.contact_present).toBe(true);
    expect(out).not.toHaveProperty('contact_email_ciphertext');
    const used = service({ proof: { ...proof, request_id: R } });
    await expect(used.svc.create('sign', { request_id: 'rq', product: 'SIGN', request_type: 'DELETION', subject_kind: 'GUEST_SIGNER', channel: 'WEB', email_proof_id: P, actor: SYS })).rejects.toMatchObject({ statusCode: 409, context: { details: { reason: 'privacy_proof_unusable' } } });

    await expect(inApp.svc.create('platform', { request_id: 'rq', product: 'SIGN', request_type: 'DELETION', subject_kind: 'ACCOUNT_HOLDER', channel: 'WEB', email_proof_id: P, actor: { actor_type: 'OPERATOR', actor_id: OP } })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('list: sign reads its own flows only; platform reads the queue only', async () => {
    const { svc } = service();
    await expect(svc.list('sign', { request_id: 'rq', by: 'queue' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(svc.list('platform', { request_id: 'rq', by: 'executing', product: 'SIGN' })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('find by reference + contact: a mismatch answers nothing', async () => {
    const { svc } = service();
    expect(await svc.find('sign', { request_id: 'rq', reference: 'pr-0000-0000-0001', contact_email: 'x@y.z' })).toEqual({ request: null });
  });

  it('dependencies: (c) and the Cognito subject come from auth-service; unbound auth-service fails closed (503)', async () => {
    const { svc, links } = service({ shared: 1 });
    const d = await svc.dependencies({ request_id: 'rq', user_id: U, tenant_id: T });
    expect(d).toMatchObject({ a_other_products: [], b_other_memberships: 0, c_shared_identity_users: 1, d_platform_roles: [], tenant_legal_hold: false, cognito_sub: 'sub-1' });
    expect(links.facts).toHaveBeenCalledWith({ user_id: U, emails: ['pat@example.test'], request_id: 'rq' });
    await expect(service({ links: false }).svc.dependencies({ request_id: 'rq', user_id: U, tenant_id: T })).rejects.toMatchObject({ statusCode: 503, code: 'AUTH_SERVICE_UNAVAILABLE' });
  });
});

describe('D-7(b) H1 — account retirement orchestration', () => {
  it('refuses until Sign reported its data deleted; refuses a Business member; refuses under legal hold', async () => {
    await expect(service({ signDataDeleted: false }).svc.retireAccount({ request_id: 'rq', id: R, step: 'deactivate' })).rejects.toMatchObject({ statusCode: 409, context: { details: { reason: 'privacy_sign_data_not_deleted' } } });
    await expect(service({ subject: { tenant_kind: 'BUSINESS', role_keys: ['sign_sender'] } }).svc.retireAccount({ request_id: 'rq', id: R, step: 'deactivate' })).rejects.toMatchObject({ context: { details: { reason: 'privacy_not_account_holder' } } });
    await expect(service({ subject: { legal_hold: true } }).svc.closeTenant({ request_id: 'rq', id: R })).rejects.toMatchObject({ context: { details: { reason: 'privacy_legal_hold' } } });
    await expect(service({ rec: { status: 'DATA_INVENTORY' } }).svc.retireAccount({ request_id: 'rq', id: R, step: 'deactivate' })).rejects.toMatchObject({ context: { details: { reason: 'privacy_request_wrong_status' } } });
  });

  it('close-tenant: OFFBOARDING → CLOSED, only when no other product', async () => {
    const ok = service();
    expect(await ok.svc.closeTenant({ request_id: 'rq', id: R })).toEqual({ id: R, tenant_closed: true });
    expect(ok.order).toEqual(['tenant:OFFBOARDING', 'tenant:CLOSED']);
    await expect(service({ caps: ['core', 'sign', 'ats'] }).svc.closeTenant({ request_id: 'rq', id: R })).rejects.toMatchObject({ context: { details: { reason: 'privacy_tenant_has_other_product' } } });
  });

  it('deactivate re-checks (a)–(d): a shared sign-in identity refuses', async () => {
    const shared = service({ shared: 1 });
    await expect(shared.svc.retireAccount({ request_id: 'rq', id: R, step: 'deactivate' })).rejects.toMatchObject({ context: { details: { reason: 'privacy_identity_dependencies' } } });
    expect(shared.subjects.retireAccountHolder).not.toHaveBeenCalled();
    const ok = service();
    expect(await ok.svc.retireAccount({ request_id: 'rq', id: R, step: 'deactivate' })).toEqual({ id: R, step: 'deactivate', memberships_deactivated: 1, users_deactivated: 1 });
  });

  it('complete: deactivated first; the email tombstone, then auth-service removes the sign-in links (counts returned)', async () => {
    await expect(service().svc.retireAccount({ request_id: 'rq', id: R, step: 'complete', idp_retirement: 'deleted' })).rejects.toMatchObject({ context: { details: { reason: 'privacy_subject_still_active' } } });
    const done = service({ subject: { user_active: false } });
    expect(await done.svc.retireAccount({ request_id: 'rq', id: R, step: 'complete', idp_retirement: 'deleted' })).toEqual({
      id: R,
      step: 'complete',
      email_tombstoned: 1,
      external_identities_removed: 2,
      external_identity_idps_removed: 1,
      pending_links_removed: 1,
    });
    expect(done.order).toEqual(['tombstone', 'links']);
    expect(done.links.removeForUser).toHaveBeenCalledWith({ user_id: U, request_id: 'rq' });
    // `already_retired` is accepted only for an account already tombstoned (the resumed attempt).
    await expect(done.svc.retireAccount({ request_id: 'rq', id: R, step: 'complete', idp_retirement: 'already_retired' })).rejects.toMatchObject({ context: { details: { reason: 'privacy_not_already_retired' } } });
    const resumed = service({ subject: { user_active: false, email: `retired+${U}@invalid.aramo` } });
    await resumed.svc.retireAccount({ request_id: 'rq', id: R, step: 'complete', idp_retirement: 'already_retired' });
    expect(resumed.order).toEqual(['tombstone', 'links']);
  });

  it('auth-service unbound at complete: the tombstone stands, the step fails closed (503) for the retry', async () => {
    const s = service({ subject: { user_active: false }, links: false });
    await expect(s.svc.retireAccount({ request_id: 'rq', id: R, step: 'complete', idp_retirement: 'deleted' })).rejects.toMatchObject({ statusCode: 503, code: 'AUTH_SERVICE_UNAVAILABLE' });
    expect(s.order).toEqual(['tombstone']);
  });
});
