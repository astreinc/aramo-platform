import type { ExecutionContext } from '@nestjs/common';
import {
  ORG_AUDIT_EVENTS_PATH,
  ORG_TENANT_STATUS_PATH,
  ORG_USER_DISPLAY_NAME_PATH,
  buildOrgAuditEventRequest,
  buildOrgTenantStatusRequest,
  buildOrgUserDisplayNameRequest,
  isOrgTenantStatusV1,
  isOrgUserDisplayNameV1,
  orgS2sBodyDigest,
  type OrgAuditEventRequestV1,
} from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgAuditEventsController, OrgTenantStatusController, OrgUserDisplayNameController } from '../app/branding/org-directory.controller.js';
import { OrgDirectoryService } from '../app/branding/org-directory.service.js';
import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';

// Documents Amendment A3 (LOCKED) A3-9 / D-8 — org-service's user display name, tenant status and
// organization audit-event operations: answered from the stores org-service owns (as stored), 404 when
// nothing is on record, non-uuid input refused 400, the audit write's body bound by the signed
// body_sha256 and limited to organization-visible template events, every route signed aramo-org-s2s-v2 (Phase 3 Amendment A2-1: per-caller keys, per-route callers).

const SAVED = { ...process.env };
const SECRET = 'org-s2s-directory-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000c1';
const OTHER = '01900000-0000-7000-8000-0000000000c2';
const USER = '01900000-0000-7000-8000-0000000000c3';
const SUBJECT = '01900000-0000-7000-8000-0000000000c4';

beforeEach(() => {
  process.env['ORG_S2S_KEY_ATS'] = SECRET;
  process.env['ORG_S2S_KEY_SIGN'] = SECRET;
  process.env['ORG_S2S_KEY_DOCUMENTS'] = SECRET;
  process.env['ORG_S2S_KEY_AUTH'] = SECRET;
});
afterEach(() => {
  process.env = { ...SAVED };
});

const EVENT: OrgAuditEventRequestV1 = {
  tenant_id: TENANT,
  actor_type: 'user',
  actor_id: USER,
  event_type: 'identity.document_template.adopted',
  subject_id: SUBJECT,
  event_payload: { template_id: SUBJECT },
};

function service(opts: { displayName?: string | null; auditFails?: boolean } = {}) {
  const identity = {
    findUserById: vi.fn(async (id: string) =>
      id === USER ? { id, email: 'pat@example.com', display_name: opts.displayName === undefined ? ' Pat Lee ' : opts.displayName } : null,
    ),
  };
  const tenants = {
    findById: vi.fn(async (id: string) => (id === TENANT ? { id, name: 'h', kind: 'PERSONAL', status: 'SUSPENDED', is_active: true } : null)),
  };
  const audit = {
    writeEvent: vi.fn(async () => {
      if (opts.auditFails === true) throw new Error('ledger down');
      return { id: 'audit-1' };
    }),
  };
  return { svc: new OrgDirectoryService(identity as never, tenants as never, audit as never), identity, tenants, audit };
}

describe('OrgDirectoryService — as stored', () => {
  it('display name: the user\'s display name unchanged (untrimmed); null name ⇒ null; unknown user ⇒ null', async () => {
    const r = await service().svc.displayName(USER);
    expect(r).toEqual({ user_id: USER, display_name: ' Pat Lee ' });
    expect(isOrgUserDisplayNameV1(r)).toBe(true);
    expect(await service({ displayName: null }).svc.displayName(USER)).toEqual({ user_id: USER, display_name: null });
    expect(await service().svc.displayName(OTHER)).toBeNull();
  });

  it('tenant status: kind, lifecycle status and is_active as stored; unknown tenant ⇒ null', async () => {
    const r = await service().svc.tenantStatus(TENANT);
    expect(r).toEqual({ tenant_id: TENANT, kind: 'PERSONAL', status: 'SUSPENDED', is_active: true });
    expect(isOrgTenantStatusV1(r)).toBe(true);
    expect(await service().svc.tenantStatus(OTHER)).toBeNull();
  });

  it('audit: written to the organization audit ledger unchanged, with the request id; non-swallowing', async () => {
    const s = service();
    expect(await s.svc.recordAudit(EVENT, 'req-1')).toEqual({ id: 'audit-1' });
    expect(s.audit.writeEvent).toHaveBeenCalledWith({ ...EVENT, requestId: 'req-1' });
    await expect(service({ auditFails: true }).svc.recordAudit(EVENT, 'r')).rejects.toThrow('ledger down');
  });
});

describe('the directory controllers', () => {
  it('display name: 200; 404 NOT_FOUND user_not_found; 400 for a non-uuid user_id', async () => {
    const ctl = new OrgUserDisplayNameController(service().svc);
    await expect(ctl.read(USER, 'r')).resolves.toEqual({ user_id: USER, display_name: ' Pat Lee ' });
    await expect(ctl.read(OTHER, 'r')).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404, context: { details: { reason: 'user_not_found' } } });
    await expect(ctl.read('nope', 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    await expect(ctl.read(undefined, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
  });

  it('tenant status: 200; 404 NOT_FOUND tenant_not_found; 400 for a non-uuid tenant_id', async () => {
    const ctl = new OrgTenantStatusController(service().svc);
    await expect(ctl.read(TENANT, 'r')).resolves.toMatchObject({ tenant_id: TENANT, status: 'SUSPENDED' });
    await expect(ctl.read(OTHER, 'r')).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404, context: { details: { reason: 'tenant_not_found' } } });
    await expect(ctl.read('nope', 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
  });

  it('audit event: recorded when the body matches its signed digest and is an organization-visible template event', async () => {
    const s = service();
    const ctl = new OrgAuditEventsController(s.svc);
    await expect(ctl.record(EVENT, orgS2sBodyDigest(EVENT), DOCS, 'r')).resolves.toEqual({ id: 'audit-1' });
    expect(s.audit.writeEvent).toHaveBeenCalledTimes(1);
  });

  it('audit event: a missing digest ⇒ 400; a body that does not match the digest ⇒ 401 (nothing written)', async () => {
    const s = service();
    const ctl = new OrgAuditEventsController(s.svc);
    await expect(ctl.record(EVENT, undefined, DOCS, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    const tampered = { ...EVENT, tenant_id: OTHER };
    await expect(ctl.record(tampered, orgS2sBodyDigest(EVENT), DOCS, 'r')).rejects.toMatchObject({ code: 'AUTH_REQUIRED', statusCode: 401 });
    expect(s.audit.writeEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['event_type', { event_type: 'identity.tenant.suspended' }],
    ['tenant_id', { tenant_id: 'not-a-uuid' }],
    ['actor_type', { actor_type: 'platform' }],
    ['actor_id', { actor_id: 'x' }],
    ['subject_id', { subject_id: 42 }],
    ['event_payload', { event_payload: [] }],
  ])('audit event: refuses an invalid %s with 400 (nothing written)', async (field, patch) => {
    const s = service();
    const ctl = new OrgAuditEventsController(s.svc);
    const body = { ...EVENT, ...patch };
    await expect(ctl.record(body, orgS2sBodyDigest(body), DOCS, 'r')).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      context: { details: { reason: 'invalid_audit_event', field } },
    });
    expect(s.audit.writeEvent).not.toHaveBeenCalled();
  });
});

// D-7(b) R-4 — the controller reads the caller the guard verified (the request property it sets).
const DOCS = { orgS2sVerifiedCaller: 'documents' } as never;
const ATS = { orgS2sVerifiedCaller: 'ats' } as never;

describe('D-7(b) S3a / S4 — the audit route\'s per-caller allowlist (version 2)', () => {
  it('ats records its own event types; a documents event type from ats (or the reverse) is refused 400', async () => {
    const s = service();
    const ctl = new OrgAuditEventsController(s.svc);
    const contact = { ...EVENT, event_type: 'identity.contact.deleted' };
    await expect(ctl.record(contact, orgS2sBodyDigest(contact), ATS, 'r')).resolves.toEqual({ id: 'audit-1' });
    await expect(ctl.record(EVENT, orgS2sBodyDigest(EVENT), ATS, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'event_type' } } });
    await expect(ctl.record(contact, orgS2sBodyDigest(contact), DOCS, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'event_type' } } });
    expect(s.audit.writeEvent).toHaveBeenCalledTimes(1);
  });

  it('S4 — auth records its global link event (tenant_id null); a global session event, or any other caller\'s global event, is refused 400 tenant_id', async () => {
    const s = service();
    const ctl = new OrgAuditEventsController(s.svc);
    const AUTH = { orgS2sVerifiedCaller: 'auth' } as never;
    const global = { ...EVENT, tenant_id: null, event_type: 'identity.external_identity.linked' };
    await expect(ctl.record(global, orgS2sBodyDigest(global), AUTH, 'r')).resolves.toEqual({ id: 'audit-1' });
    expect(s.audit.writeEvent).toHaveBeenCalledWith(expect.objectContaining({ tenant_id: null, event_type: 'identity.external_identity.linked' }));
    const session = { ...EVENT, tenant_id: null, event_type: 'identity.session.issued' };
    await expect(ctl.record(session, orgS2sBodyDigest(session), AUTH, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'tenant_id' } } });
    const atsGlobal = { ...EVENT, tenant_id: null, event_type: 'identity.contact.deleted' };
    await expect(ctl.record(atsGlobal, orgS2sBodyDigest(atsGlobal), ATS, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field: 'tenant_id' } } });
    expect(s.audit.writeEvent).toHaveBeenCalledTimes(1);
  });
});

function ctx(req: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

function asRequest(r: { url: string; method: string; headers: Record<string, string> }): Record<string, unknown> {
  const u = new URL(r.url);
  return { method: r.method, originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers: r.headers, requestId: 'r' };
}

describe('the directory routes are signed with aramo-org-s2s-v2', () => {
  const guard = new OrgS2sRequestGuard();
  const now = (): number => Math.floor(Date.now() / 1000);
  const base = 'http://org-service:3005';

  it('each builder targets its contract path and the guard accepts it', () => {
    const name = asRequest(buildOrgUserDisplayNameRequest({ baseUrl: base, user_id: USER, caller: 'ats', secret: SECRET, nowSec: now() }));
    expect(name['originalUrl']).toBe(`${ORG_USER_DISPLAY_NAME_PATH}?user_id=${USER}`);
    expect(guard.canActivate(ctx(name))).toBe(true);
    const status = asRequest(buildOrgTenantStatusRequest({ baseUrl: base, tenant_id: TENANT, caller: 'documents', secret: SECRET, nowSec: now() }));
    expect(status['originalUrl']).toBe(`${ORG_TENANT_STATUS_PATH}?tenant_id=${TENANT}`);
    expect(guard.canActivate(ctx(status))).toBe(true);
    const audit = buildOrgAuditEventRequest({ baseUrl: base, event: EVENT, caller: 'documents', secret: SECRET, nowSec: now() });
    expect(String(asRequest(audit)['originalUrl'])).toBe(`${ORG_AUDIT_EVENTS_PATH}?body_sha256=${orgS2sBodyDigest(EVENT)}`);
    expect(JSON.parse(audit.body)).toEqual(EVENT);
    expect(guard.canActivate(ctx(asRequest(audit)))).toBe(true);
  });

  it('a request re-targeted to another user / tenant / body digest is refused 401', () => {
    const name = asRequest(buildOrgUserDisplayNameRequest({ baseUrl: base, user_id: USER, caller: 'ats', secret: SECRET, nowSec: now() }));
    const swappedName = { ...name, originalUrl: `${ORG_USER_DISPLAY_NAME_PATH}?user_id=${OTHER}`, url: `${ORG_USER_DISPLAY_NAME_PATH}?user_id=${OTHER}` };
    expect(() => guard.canActivate(ctx(swappedName))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
    const audit = asRequest(buildOrgAuditEventRequest({ baseUrl: base, event: EVENT, caller: 'documents', secret: SECRET, nowSec: now() }));
    const otherDigest = orgS2sBodyDigest({ ...EVENT, tenant_id: OTHER });
    const swappedAudit = { ...audit, originalUrl: `${ORG_AUDIT_EVENTS_PATH}?body_sha256=${otherDigest}`, url: `${ORG_AUDIT_EVENTS_PATH}?body_sha256=${otherDigest}` };
    expect(() => guard.canActivate(ctx(swappedAudit))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
  });

  it('Amendment A2-1 — each route takes only its listed callers (403 before the signature)', () => {
    // display-name: ats + sign; status: documents + ats; audit-events: documents + ats (D-7(b) R-4) + auth (S4).
    expect(guard.canActivate(ctx(asRequest(buildOrgUserDisplayNameRequest({ baseUrl: base, user_id: USER, caller: 'sign', secret: SECRET, nowSec: now() }))))).toBe(true);
    expect(() => guard.canActivate(ctx(asRequest(buildOrgUserDisplayNameRequest({ baseUrl: base, user_id: USER, caller: 'documents', secret: SECRET, nowSec: now() }))))).toThrow(
      expect.objectContaining({ code: 'INSUFFICIENT_PERMISSIONS', statusCode: 403 }),
    );
    // D-7(b) S2 (R-3) — ats-service's write freeze reads tenants/status too: documents + ats.
    expect(guard.canActivate(ctx(asRequest(buildOrgTenantStatusRequest({ baseUrl: base, tenant_id: TENANT, caller: 'ats', secret: SECRET, nowSec: now() }))))).toBe(true);
    expect(() => guard.canActivate(ctx(asRequest(buildOrgTenantStatusRequest({ baseUrl: base, tenant_id: TENANT, caller: 'sign', secret: SECRET, nowSec: now() }))))).toThrow(
      expect.objectContaining({ statusCode: 403 }),
    );
    expect(guard.canActivate(ctx(asRequest(buildOrgAuditEventRequest({ baseUrl: base, event: EVENT, caller: 'ats', secret: SECRET, nowSec: now() }))))).toBe(true);
    expect(guard.canActivate(ctx(asRequest(buildOrgAuditEventRequest({ baseUrl: base, event: EVENT, caller: 'auth', secret: SECRET, nowSec: now() }))))).toBe(true);
    // D-7(b) R-5 (S4b) — sign-service records the Personal risk events (its own allowlist).
    expect(guard.canActivate(ctx(asRequest(buildOrgAuditEventRequest({ baseUrl: base, event: EVENT, caller: 'sign', secret: SECRET, nowSec: now() }))))).toBe(true);
    for (const caller of ['platform'] as const) {
      expect(() => guard.canActivate(ctx(asRequest(buildOrgAuditEventRequest({ baseUrl: base, event: EVENT, caller, secret: SECRET, nowSec: now() }))))).toThrow(
        expect.objectContaining({ statusCode: 403 }),
      );
    }
  });

  it('a request signed with another secret is refused 401; no secret configured ⇒ 503 (fail closed)', () => {
    const wrong = asRequest(buildOrgTenantStatusRequest({ baseUrl: base, tenant_id: TENANT, caller: 'documents', secret: 'other-secret', nowSec: now() }));
    expect(() => guard.canActivate(ctx(wrong))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
    delete process.env['ORG_S2S_KEY_DOCUMENTS'];
    const ok = asRequest(buildOrgTenantStatusRequest({ baseUrl: base, tenant_id: TENANT, caller: 'documents', secret: SECRET, nowSec: now() }));
    expect(() => guard.canActivate(ctx(ok))).toThrow(expect.objectContaining({ code: 'ORG_SERVICE_UNAVAILABLE', statusCode: 503 }));
  });
});
