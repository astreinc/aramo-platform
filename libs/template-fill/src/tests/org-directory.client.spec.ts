import {
  ORG_AUDIT_EVENTS_PATH,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_TENANT_STATUS_PATH,
  ORG_USER_DISPLAY_NAME_PATH,
  orgS2sBodyDigest,
  orgS2sRouteCallers,
  verifyOrgServiceRequest,
  type OrgAuditEventRequestV1,
} from '@aramo/org-connections';
import { describe, expect, it, vi } from 'vitest';

import { OrgAuditEventHttpClient, OrgTenantStatusHttpClient, OrgUserDisplayNameHttpClient, type OrgPostFetch } from '../lib/org-directory.client';

// Documents Amendment A3 (LOCKED) A3-9 / D-8 — the clients of org-service's user display name, tenant
// status and organization audit-event operations: signed aramo-org-s2s-v2 (Phase 3 Amendment A2-1: the
// constructing service's caller id and own key) for exactly the user /
// tenant / body asked, a read's 404 ⇒ null (nothing on record, as the in-process read answered), and
// FAIL CLOSED (503 ORG_SERVICE_UNAVAILABLE) when unconfigured, unreachable, refused or malformed.

const SECRET = 'org-directory-client-secret';
const T = '01900000-0000-7000-8000-0000000000d1';
const U = '01900000-0000-7000-8000-0000000000d2';
const OTHER = '01900000-0000-7000-8000-0000000000d3';
const ENV = { ORG_S2S_KEY_ATS: SECRET, ORG_S2S_KEY_SIGN: SECRET, ORG_S2S_KEY_DOCUMENTS: SECRET } as NodeJS.ProcessEnv;
const EVENT: OrgAuditEventRequestV1 = {
  tenant_id: T,
  actor_type: 'user',
  actor_id: U,
  event_type: 'identity.document_template.draft_discarded',
  subject_id: OTHER,
  event_payload: { version_number: 2 },
};

type Answer = () => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
const ok = (body: unknown, status = 200): Answer => async () => ({ ok: true, status, json: async () => body });
const status = (code: number): Answer => async () => ({ ok: false, status: code, json: async () => ({}) });

function fetcher(answer: Answer) {
  return vi.fn<OrgPostFetch>(async () => answer());
}

function verified(url: string, method: string, headers: Record<string, string> | undefined): boolean {
  const u = new URL(url);
  return (
    verifyOrgServiceRequest({
      method,
      path: u.pathname,
      rawQuery: u.search,
      callerHeader: headers?.[ORG_S2S_CALLER_HEADER],
      timestampHeader: headers?.[ORG_S2S_TIMESTAMP_HEADER],
      signatureHeader: headers?.[ORG_S2S_SIGNATURE_HEADER],
      allowedCallers: orgS2sRouteCallers(u.pathname),
      keyFor: () => SECRET,
      nowSec: Math.floor(Date.now() / 1000),
    }).ok === true
  );
}

describe('OrgUserDisplayNameHttpClient', () => {
  it('GETs the display-name path for the user, signed; returns the name as stored', async () => {
    const f = fetcher(ok({ user_id: U, display_name: 'Pat Lee' }));
    expect(await new OrgUserDisplayNameHttpClient('ats', f, ENV).displayName(U, 'r')).toBe('Pat Lee');
    const [url, init] = f.mock.calls[0] ?? [];
    expect(String(url)).toBe(`http://org-service:3005${ORG_USER_DISPLAY_NAME_PATH}?user_id=${U}`);
    expect(init?.method).toBe('GET');
    expect(verified(String(url), 'GET', init?.headers)).toBe(true);
  });

  it('a null name ⇒ null; 404 ⇒ null', async () => {
    expect(await new OrgUserDisplayNameHttpClient('ats', fetcher(ok({ user_id: U, display_name: null })), ENV).displayName(U)).toBeNull();
    expect(await new OrgUserDisplayNameHttpClient('ats', fetcher(status(404)), ENV).displayName(U)).toBeNull();
  });

  it('fails closed: unconfigured (no request), unreachable, non-2xx, malformed, another user', async () => {
    const f = fetcher(ok({ user_id: U, display_name: 'x' }));
    await expect(new OrgUserDisplayNameHttpClient('ats', f, {} as NodeJS.ProcessEnv).displayName(U, 'r')).rejects.toMatchObject({
      code: 'ORG_SERVICE_UNAVAILABLE',
      statusCode: 503,
      context: { details: { reason: 'not_configured' } },
    });
    expect(f).not.toHaveBeenCalled();
    await expect(new OrgUserDisplayNameHttpClient('ats', vi.fn<OrgPostFetch>(() => Promise.reject(new Error('ECONNREFUSED'))), ENV).displayName(U)).rejects.toMatchObject({
      context: { details: { reason: 'org_unreachable' } },
    });
    await expect(new OrgUserDisplayNameHttpClient('ats', fetcher(status(401)), ENV).displayName(U)).rejects.toMatchObject({ context: { details: { reason: 'org_unreachable' } } });
    await expect(new OrgUserDisplayNameHttpClient('ats', fetcher(ok({ user_id: U, display_name: 7 })), ENV).displayName(U)).rejects.toMatchObject({
      context: { details: { reason: 'org_malformed' } },
    });
    await expect(new OrgUserDisplayNameHttpClient('ats', fetcher(ok({ user_id: OTHER, display_name: 'x' })), ENV).displayName(U)).rejects.toMatchObject({
      context: { details: { reason: 'org_malformed' } },
    });
  });
});

describe('OrgTenantStatusHttpClient', () => {
  const BODY = { tenant_id: T, kind: 'PERSONAL', status: 'SUSPENDED', is_active: true };

  it('GETs the tenant-status path for the tenant, signed, at ORG_SERVICE_URL; read and the write-freeze lifecycle view', async () => {
    const f = fetcher(ok(BODY));
    const c = new OrgTenantStatusHttpClient('documents', f, { ...ENV, ORG_SERVICE_URL: 'http://org.internal:9/' });
    expect(await c.read(T, 'r')).toEqual(BODY);
    expect(await c.findLifecycleById(T, 'r')).toEqual({ id: T, status: 'SUSPENDED', is_active: true });
    const [url, init] = f.mock.calls[0] ?? [];
    expect(String(url)).toBe(`http://org.internal:9${ORG_TENANT_STATUS_PATH}?tenant_id=${T}`);
    expect(verified(String(url), 'GET', init?.headers)).toBe(true);
  });

  it('404 ⇒ null for both views (the write freeze then denies as tenant_row_absent)', async () => {
    const c = new OrgTenantStatusHttpClient('documents', fetcher(status(404)), ENV);
    expect(await c.read(T)).toBeNull();
    expect(await c.findLifecycleById(T)).toBeNull();
  });

  it('fails closed: unreachable, non-2xx, malformed, another tenant', async () => {
    await expect(new OrgTenantStatusHttpClient('documents', fetcher(status(503)), ENV).findLifecycleById(T)).rejects.toMatchObject({
      code: 'ORG_SERVICE_UNAVAILABLE',
      context: { details: { reason: 'org_unreachable' } },
    });
    await expect(new OrgTenantStatusHttpClient('documents', fetcher(ok({ ...BODY, is_active: 'yes' })), ENV).read(T)).rejects.toMatchObject({
      context: { details: { reason: 'org_malformed' } },
    });
    await expect(new OrgTenantStatusHttpClient('documents', fetcher(ok({ ...BODY, tenant_id: OTHER })), ENV).read(T)).rejects.toMatchObject({
      context: { details: { reason: 'org_malformed' } },
    });
  });
});

describe('OrgAuditEventHttpClient', () => {
  it('POSTs the event to the audit-events path, the body bound by the signed body_sha256', async () => {
    const f = fetcher(ok({ id: 'a1' }, 201));
    await new OrgAuditEventHttpClient('documents', f, ENV).write(EVENT, 'r');
    const [url, init] = f.mock.calls[0] ?? [];
    expect(String(url)).toBe(`http://org-service:3005${ORG_AUDIT_EVENTS_PATH}?body_sha256=${orgS2sBodyDigest(EVENT)}`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual(EVENT);
    expect(init?.headers['content-type']).toBe('application/json');
    expect(verified(String(url), 'POST', init?.headers)).toBe(true);
  });

  it('non-swallowing: unconfigured, unreachable, any non-2xx (a 404 too) or a malformed answer ⇒ 503', async () => {
    const f = fetcher(ok({ id: 'a1' }, 201));
    await expect(new OrgAuditEventHttpClient('documents', f, {} as NodeJS.ProcessEnv).write(EVENT)).rejects.toMatchObject({ context: { details: { reason: 'not_configured' } } });
    expect(f).not.toHaveBeenCalled();
    await expect(new OrgAuditEventHttpClient('documents', fetcher(status(400)), ENV).write(EVENT)).rejects.toMatchObject({ code: 'ORG_SERVICE_UNAVAILABLE', statusCode: 503 });
    await expect(new OrgAuditEventHttpClient('documents', fetcher(status(404)), ENV).write(EVENT)).rejects.toMatchObject({ context: { details: { reason: 'org_unreachable' } } });
    await expect(new OrgAuditEventHttpClient('documents', fetcher(ok({})), ENV).write(EVENT)).rejects.toMatchObject({ context: { details: { reason: 'org_malformed' } } });
  });
});

describe('Phase 3 Amendment A2-1 — the caller id and its own key', () => {
  it('names the constructing caller in x-aramo-org-s2s-caller and signs with that caller key only', async () => {
    const f = fetcher(ok({ user_id: U, display_name: 'Pat Lee' }));
    await new OrgUserDisplayNameHttpClient('sign', f, { ORG_S2S_KEY_SIGN: SECRET } as NodeJS.ProcessEnv).displayName(U, 'r');
    expect(f.mock.calls[0]?.[1].headers[ORG_S2S_CALLER_HEADER]).toBe('sign');
    // Another caller's key is never used: a sign client without ORG_S2S_KEY_SIGN is unconfigured.
    const g = fetcher(ok({ user_id: U, display_name: 'Pat Lee' }));
    await expect(new OrgUserDisplayNameHttpClient('sign', g, { ORG_S2S_KEY_ATS: SECRET, ORG_S2S_SIGNING_SECRET: SECRET } as NodeJS.ProcessEnv).displayName(U)).rejects.toMatchObject({
      context: { details: { reason: 'not_configured' } },
    });
    expect(g).not.toHaveBeenCalled();
  });
});
