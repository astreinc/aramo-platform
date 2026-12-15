import type { ExecutionContext } from '@nestjs/common';
import {
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_TENANT_LEGAL_HOLDS_PATH,
  ORG_USERS_LIFECYCLE_PATH,
  buildOrgDirectoryGet,
  buildOrgUsersLifecycleRequest,
  orgS2sBodyDigest,
  orgS2sRouteCallers,
  signOrgServiceRequest,
} from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';
import { OrgTenantLegalHoldsController, OrgUsersLifecycleController } from '../app/sign-retention/org-sign-retention-reads.controller.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-6 / S5 — org-service's reads for Sign's batch
// jobs: the legal-hold list and the (tenant, user) lifecycle at an instant. Body bound by body_sha256, every
// field validated (400), each route signed aramo-org-s2s-v2 for caller sign only.

const SAVED = { ...process.env };
const SECRET = 'org-s2s-sign-retention-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000f1';
const USER = '01900000-0000-7000-8000-0000000000f2';
const AS_OF = '2026-12-14T10:00:00.000Z';

beforeEach(() => {
  for (const k of ['ORG_S2S_KEY_ATS', 'ORG_S2S_KEY_AUTH', 'ORG_S2S_KEY_DOCUMENTS', 'ORG_S2S_KEY_PLATFORM', 'ORG_S2S_KEY_SIGN']) process.env[k] = SECRET;
});
afterEach(() => {
  process.env = { ...SAVED };
});

function reads() {
  return {
    tenantsUnderLegalHold: vi.fn(async () => [TENANT]),
    usersLifecycle: vi.fn(async (q: { pairs: Array<{ tenant_id: string; user_id: string }> }) =>
      q.pairs.map((p) => ({ ...p, tenant_closed: false, membership_inactive: true, user_inactive: false })),
    ),
  };
}

describe('the Sign batch-job read controllers', () => {
  it('tenants/legal-holds: the held tenant ids', async () => {
    const r = reads();
    await expect(new OrgTenantLegalHoldsController(r as never).read()).resolves.toEqual({ tenant_ids: [TENANT] });
  });

  it('users/lifecycle: the digest is required and must match; the body is validated; the answer echoes as_of', async () => {
    const r = reads();
    const ctl = new OrgUsersLifecycleController(r as never);
    const body = { as_of: AS_OF, pairs: [{ tenant_id: TENANT, user_id: USER }] };
    await expect(ctl.read(body, undefined, 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { reason: 'missing_body_digest' } } });
    await expect(ctl.read(body, orgS2sBodyDigest({ ...body, as_of: '2026-12-15T10:00:00.000Z' }), 'r')).rejects.toMatchObject({ code: 'AUTH_REQUIRED', statusCode: 401 });
    for (const [bad, field] of [
      [{ as_of: 'yesterday', pairs: body.pairs }, 'as_of'],
      [{ as_of: AS_OF, pairs: [] }, 'pairs'],
      [{ as_of: AS_OF, pairs: [{ tenant_id: TENANT, user_id: 'x' }] }, 'pairs'],
      [{ as_of: AS_OF, pairs: [{ tenant_id: TENANT, user_id: USER, email: 'a@b.test' }] }, 'pairs'],
      [{ as_of: AS_OF, pairs: Array.from({ length: 201 }, () => ({ tenant_id: TENANT, user_id: USER })) }, 'pairs'],
      [{ ...body, extra: 1 }, 'extra'],
    ] as const) {
      await expect(ctl.read(bad, orgS2sBodyDigest(bad), 'r')).rejects.toMatchObject({ statusCode: 400, context: { details: { field } } });
    }
    expect(r.usersLifecycle).not.toHaveBeenCalled();
    const out = await ctl.read(body, orgS2sBodyDigest(body), 'r');
    expect(out).toEqual({ as_of: AS_OF, items: [{ tenant_id: TENANT, user_id: USER, tenant_closed: false, membership_inactive: true, user_inactive: false }] });
    expect(r.usersLifecycle).toHaveBeenCalledWith({ as_of: new Date(AS_OF), pairs: body.pairs });
  });
});

function ctx(r: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => r }) } as unknown as ExecutionContext;
}

function asRequest(r: { url: string; method: string; headers: Record<string, string> }): Record<string, unknown> {
  const u = new URL(r.url);
  return { method: r.method, originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers: r.headers, requestId: 'r' };
}

describe('the Sign batch-job routes are signed with aramo-org-s2s-v2 for their listed callers only', () => {
  const guard = new OrgS2sRequestGuard();
  const now = (): number => Math.floor(Date.now() / 1000);

  it.each([ORG_TENANT_LEGAL_HOLDS_PATH, ORG_USERS_LIFECYCLE_PATH])('%s: its listed callers pass, every other product is 403', (path) => {
    // PO ruling 2026-12-15 — the legal-hold read also serves the ATS talent-erasure hold guard.
    const allowed: readonly string[] = path === ORG_TENANT_LEGAL_HOLDS_PATH ? ['sign', 'ats'] : ['sign'];
    expect(orgS2sRouteCallers(path)).toEqual(allowed);
    for (const caller of ['ats', 'auth', 'documents', 'platform', 'sign'] as const) {
      let r: Record<string, unknown>;
      if (path === ORG_USERS_LIFECYCLE_PATH) {
        const signed = buildOrgUsersLifecycleRequest({ baseUrl: 'http://org-service:3005', request: { as_of: AS_OF, pairs: [{ tenant_id: TENANT, user_id: USER }] }, secret: SECRET, nowSec: now() });
        // Re-sign as `caller` (the builder always signs as sign) to prove the route list refuses the others.
        const headers = { ...signed.headers, ...signOrgServiceRequest({ method: 'POST', url: signed.url, caller, secret: SECRET, nowSec: now() }) };
        r = asRequest({ url: signed.url, method: 'POST', headers });
        expect(signed.url).toContain(`${ORG_S2S_BODY_DIGEST_PARAM}=`);
      } else {
        r = asRequest(buildOrgDirectoryGet({ baseUrl: 'http://org-service:3005', path, query: {}, caller, secret: SECRET, nowSec: now() }));
      }
      if (allowed.includes(caller)) expect(guard.canActivate(ctx(r))).toBe(true);
      else expect(() => guard.canActivate(ctx(r))).toThrow(expect.objectContaining({ statusCode: 403 }));
    }
  });
});
