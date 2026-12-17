import type { ExecutionContext } from '@nestjs/common';
import {
  ORG_PLATFORM_CONSOLE_PATHS,
  ORG_PLATFORM_OPERATORS_PATH,
  ORG_PLATFORM_USERS_BATCH_PATH,
  ORG_PLATFORM_DASHBOARD_PATH,
  ORG_PLATFORM_ME_PATH,
  ORG_PLATFORM_TENANTS_PATH,
  ORG_PLATFORM_TENANT_AUDIT_PATH,
  ORG_PLATFORM_TENANT_DETAIL_PATH,
  ORG_PLATFORM_TENANT_DOMAIN_PATH,
  ORG_PLATFORM_TENANT_OWNER_INVITE_PATH,
  buildOrgCommandRequest,
  buildOrgDirectoryGet,
  orgS2sBodyDigest,
  orgS2sRouteCallers,
} from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';
import { OrgPlatformConsoleController } from '../app/platform-console/org-platform-console.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + R-4 + D-7 (a) — the operator console's
// organization reads (/internal/org/platform/*): caller platform ONLY, every GET parameter and POST body validated
// (400; exact keys), every POST body bound by body_sha256 (missing 400, mismatch 401), nothing on record 404.

const SAVED = { ...process.env };
const SECRET = 'org-s2s-platform-console-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000f1';
const USER = '01900000-0000-7000-8000-0000000000f2';

beforeEach(() => {
  for (const k of ['ORG_S2S_KEY_ATS', 'ORG_S2S_KEY_AUTH', 'ORG_S2S_KEY_COMMERCE', 'ORG_S2S_KEY_DOCUMENTS', 'ORG_S2S_KEY_PLATFORM', 'ORG_S2S_KEY_SIGN']) process.env[k] = SECRET;
});
afterEach(() => {
  process.env = { ...SAVED };
});

function reads(found = true) {
  const v = <T>(x: T) => vi.fn(async () => (found ? x : null));
  return {
    me: v({ user_id: USER, tenant_id: TENANT, email: 'ops@aramo.ai', display_name: null, tenant_name: 'Aramo', tenant_display_name: null, role_keys: ['super_admin'] }),
    tenants: vi.fn(async () => ({ tenants: [] })),
    dashboard: vi.fn(async () => ({ status_counts: [], onboarding: [], recent_activity: [] })),
    tenantDetail: v({ tenant: { id: TENANT } }),
    tenantAudit: v({ tenant_id: TENANT, events: [] }),
    tenantDomain: v({ tenant_id: TENANT, domain_claim: null, exceptions: [] }),
    ownerInvite: v({ tenant_id: TENANT, status: 'PROVISIONED', owner: null, owner_invite_sent: false }),
    tenantsBatch: vi.fn(async () => ({ tenants: [] })),
    usersBatch: vi.fn(async () => ({ users: [] })),
    operators: vi.fn(async () => ({ tenant_id: TENANT, operators: [] })),
    provisionPrecheck: vi.fn(async () => ({ passed: true })),
    invitePrecheck: vi.fn(async () => ({ tenant_id: TENANT, ownership: 'unregistered', user_id: null, membership_id: null, same_role_set: null })),
    personalReviewEvidence: vi.fn(async () => ({ items: [] })),
    issuePersonalInvite: vi.fn(async () => ({ code: 'ABCD-EFGH-JKLM', email: 'p@gmail.com', expires_at: '2026-12-22T00:00:00.000Z' })),
  };
}

describe('the operator-console read controller', () => {
  it('GETs: a malformed id is 400 before any read; nothing on record is 404 with its reason', async () => {
    const r = reads(false);
    const c = new OrgPlatformConsoleController(r as never);
    await expect(c.me('x', USER, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { reason: 'invalid_tenant_id' } } });
    await expect(c.me(TENANT, undefined, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { reason: 'invalid_user_id' } } });
    expect(r.me).not.toHaveBeenCalled();
    await expect(c.me(TENANT, USER, 'r')).rejects.toMatchObject({ statusCode: 404, context: { details: { reason: 'membership_not_found' } } });
    for (const call of [() => c.tenantDetail(TENANT, 'r'), () => c.tenantAudit(TENANT, 'r'), () => c.tenantDomain(TENANT, 'r'), () => c.ownerInvite(TENANT, 'r')]) {
      await expect(call()).rejects.toMatchObject({ statusCode: 404, context: { details: { reason: 'tenant_not_found' } } });
    }
    await expect(c.tenants('x'.repeat(201), undefined, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { reason: 'invalid_status' } } });
    await expect(c.tenants(undefined, 'x'.repeat(201), 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { reason: 'invalid_q' } } });
  });

  it('GETs: the owner answers pass through', async () => {
    const r = reads();
    const c = new OrgPlatformConsoleController(r as never);
    await expect(c.me(TENANT, USER, 'r')).resolves.toMatchObject({ user_id: USER, role_keys: ['super_admin'] });
    expect(r.me).toHaveBeenCalledWith({ tenant_id: TENANT, user_id: USER });
    await expect(c.tenants('ACTIVE', 'acme', 'r')).resolves.toEqual({ tenants: [] });
    expect(r.tenants).toHaveBeenCalledWith({ status: 'ACTIVE', q: 'acme' });
    await expect(c.dashboard()).resolves.toEqual({ status_counts: [], onboarding: [], recent_activity: [] });
    await expect(c.ownerInvite(TENANT, 'r')).resolves.toMatchObject({ status: 'PROVISIONED', owner_invite_sent: false });
  });

  it('POSTs: the digest is required and must match; the body is exact-key validated before any read', async () => {
    const r = reads();
    const c = new OrgPlatformConsoleController(r as never);
    const body = { tenant_ids: [TENANT] };
    await expect(c.tenantsBatch(body, undefined, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { reason: 'missing_body_digest' } } });
    await expect(c.tenantsBatch(body, orgS2sBodyDigest({ tenant_ids: [USER] }), 'r')).rejects.toMatchObject({ code: 'AUTH_REQUIRED', statusCode: 401 });
    const cases: Array<[(b: unknown, d: string) => Promise<unknown>, unknown, string]> = [
      [(b, d) => c.tenantsBatch(b, d, 'r'), { tenant_ids: [] }, 'tenant_ids'],
      [(b, d) => c.tenantsBatch(b, d, 'r'), { tenant_ids: Array.from({ length: 201 }, () => TENANT) }, 'tenant_ids'],
      [(b, d) => c.tenantsBatch(b, d, 'r'), { tenant_ids: [TENANT], extra: 1 }, 'extra'],
      [(b, d) => c.usersBatch(b, d, 'r'), { user_ids: ['x'] }, 'user_ids'],
      [(b, d) => c.operators(b, d, 'r'), { tenant_id: TENANT }, 'user_ids'],
      [(b, d) => c.provisionPrecheck(b, d, 'r'), { name: 'Acme', owner_email: 'no-at-sign', slug: null, kind: 'BUSINESS', request_id: 'r' }, 'owner_email'],
      [(b, d) => c.invitePrecheck(b, d, 'r'), { tenant_id: TENANT, email: 'a@b.test', role_keys: ['Not A Key'], request_id: 'r' }, 'role_keys'],
      [(b, d) => c.personalReviewEvidence(b, d, 'r'), { tenant_ids: ['x'] }, 'tenant_ids'],
      [(b, d) => c.issuePersonalInvite(b, d, 'r'), { email: 'p@gmail.com', issued_by: 'not-a-uuid', request_id: 'r' }, 'issued_by'],
    ];
    for (const [call, bad, field] of cases) {
      await expect(call(bad, orgS2sBodyDigest(bad as object))).rejects.toMatchObject({ statusCode: 400, context: { details: { field } } });
    }
    for (const k of ['tenantsBatch', 'usersBatch', 'operators', 'provisionPrecheck', 'invitePrecheck', 'personalReviewEvidence', 'issuePersonalInvite'] as const) {
      expect(r[k]).not.toHaveBeenCalled();
    }
    await expect(c.tenantsBatch(body, orgS2sBodyDigest(body), 'r')).resolves.toEqual({ tenants: [] });
    expect(r.tenantsBatch).toHaveBeenCalledWith(body);
    const ops = { tenant_id: TENANT, user_ids: null };
    await expect(c.operators(ops, orgS2sBodyDigest(ops), 'r')).resolves.toEqual({ tenant_id: TENANT, operators: [] });
    const pre = { name: 'Acme', owner_email: 'owner@acme.test', slug: null, kind: 'BUSINESS', request_id: 'r' };
    await expect(c.provisionPrecheck(pre, orgS2sBodyDigest(pre), 'r')).resolves.toEqual({ passed: true });
    expect(r.provisionPrecheck).toHaveBeenCalledWith(pre);
  });
});

function ctx(r: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => r }) } as unknown as ExecutionContext;
}

function asRequest(r: { url: string; method: string; headers: Record<string, string> }): Record<string, unknown> {
  const u = new URL(r.url);
  return { method: r.method, originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers: r.headers, requestId: 'r' };
}

const GETS: readonly string[] = [
  ORG_PLATFORM_ME_PATH,
  ORG_PLATFORM_TENANTS_PATH,
  ORG_PLATFORM_DASHBOARD_PATH,
  ORG_PLATFORM_TENANT_DETAIL_PATH,
  ORG_PLATFORM_TENANT_AUDIT_PATH,
  ORG_PLATFORM_TENANT_DOMAIN_PATH,
  ORG_PLATFORM_TENANT_OWNER_INVITE_PATH,
];

describe('the operator-console routes are signed with aramo-org-s2s-v2 for caller platform (PU-DV-1; two reads also commerce, S4c)', () => {
  const guard = new OrgS2sRequestGuard();
  const now = (): number => Math.floor(Date.now() / 1000);

  // COMMERCE-OWNER-1 S4c — the CCP console's services run in commerce-service: users batch and the operator roster
  // also take commerce; every other route of the family stays platform alone.
  const COMMERCE_TOO: readonly string[] = [ORG_PLATFORM_USERS_BATCH_PATH, ORG_PLATFORM_OPERATORS_PATH];
  const allowed = (path: string): readonly string[] => (COMMERCE_TOO.includes(path) ? ['platform', 'commerce'] : ['platform']);

  it('names 14 routes, each listing platform alone except users batch and the operator roster (platform, commerce)', () => {
    expect(ORG_PLATFORM_CONSOLE_PATHS).toHaveLength(14);
    for (const path of ORG_PLATFORM_CONSOLE_PATHS) expect(orgS2sRouteCallers(path)).toEqual(allowed(path));
  });

  it.each([...ORG_PLATFORM_CONSOLE_PATHS])('%s: its listed callers pass, every other product is 403', (path) => {
    for (const caller of ['ats', 'auth', 'commerce', 'documents', 'platform', 'sign'] as const) {
      const signed = GETS.includes(path)
        ? buildOrgDirectoryGet({ baseUrl: 'http://org-service:3005', path, query: { tenant_id: TENANT }, caller, secret: SECRET, nowSec: now() })
        : buildOrgCommandRequest({ baseUrl: 'http://org-service:3005', path, body: { tenant_ids: [TENANT] }, caller, secret: SECRET, nowSec: now() });
      const r = asRequest(signed);
      if (allowed(path).includes(caller)) expect(guard.canActivate(ctx(r))).toBe(true);
      else expect(() => guard.canActivate(ctx(r))).toThrow(expect.objectContaining({ statusCode: 403 }));
    }
  });
});
