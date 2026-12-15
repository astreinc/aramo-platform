import type { ExecutionContext } from '@nestjs/common';
import { buildOrgTenantBrandingRequest, isOrgTenantBrandingV1, ORG_TENANT_BRANDING_PATH } from '@aramo/org-connections';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { OrgTenantBrandingController } from '../app/branding/org-tenant-branding.controller.js';
import { OrgTenantBrandingService } from '../app/branding/org-tenant-branding.service.js';
import { OrgS2sRequestGuard } from '../app/microsoft/org-service-request.guard.js';

// Documents-Service Amendment A1 (LOCKED) A1-3 — the private organization-branding read: fields as
// stored (names, logo, kind, address, the owner's display name), 404 for an unknown tenant, a
// tenant_id that is not a uuid refused, and the route signed with aramo-org-s2s-v2 (tenant bound; Phase 3
// Amendment A2-1: callers ats, sign and documents, each with its own key).

const SAVED = { ...process.env };
const SECRET = 'org-s2s-branding-test-secret';
const TENANT = '01900000-0000-7000-8000-0000000000b1';
const OTHER = '01900000-0000-7000-8000-0000000000b2';
const OWNER = '01900000-0000-7000-8000-0000000000b3';

beforeEach(() => {
  process.env['ORG_S2S_KEY_ATS'] = SECRET;
  process.env['ORG_S2S_KEY_SIGN'] = SECRET;
  process.env['ORG_S2S_KEY_DOCUMENTS'] = SECRET;
});
afterEach(() => {
  process.env = { ...SAVED };
});

const ROW = {
  name: 'Jane Doe (Personal 88df9551)',
  kind: 'PERSONAL',
  display_name: null,
  legal_name: 'Jane Doe LLC',
  logo_url: 'https://cdn.example.com/logo.png',
  address_line1: '1 Main St',
  address_line2: null,
  city: 'Springfield',
  state_province: 'IL',
  postal_code: '62701',
  country_code: 'US',
};

function service(opts: { owner?: boolean; userName?: string | null } = {}): { svc: OrgTenantBrandingService; reads: string[] } {
  const reads: string[] = [];
  const tenants = {
    findBrandingById: async (id: string) => {
      reads.push(`branding:${id}`);
      return id === TENANT ? ROW : null;
    },
  };
  const identity = {
    findTenantOwner: async (id: string) => {
      reads.push(`owner:${id}`);
      return opts.owner === false ? null : { user_id: OWNER, email: 'jane@example.com' };
    },
    findUserById: async (id: string) => {
      reads.push(`user:${id}`);
      return { id, email: 'jane@example.com', display_name: opts.userName === undefined ? ' Jane Doe ' : opts.userName };
    },
  };
  return { svc: new OrgTenantBrandingService(tenants as never, identity as never), reads };
}

describe('OrgTenantBrandingService — fields as stored', () => {
  it('returns every branding field unchanged plus the owner display name as stored (untrimmed)', async () => {
    const { svc, reads } = service();
    const b = await svc.forTenant(TENANT);
    expect(b).toEqual({ tenant_id: TENANT, ...ROW, owner_display_name: ' Jane Doe ' });
    expect(isOrgTenantBrandingV1(b)).toBe(true);
    expect(reads).toEqual([`branding:${TENANT}`, `owner:${TENANT}`, `user:${OWNER}`]);
  });

  it('no owner on record ⇒ owner_display_name null; owner without a display name ⇒ null', async () => {
    expect((await service({ owner: false }).svc.forTenant(TENANT))?.owner_display_name).toBeNull();
    expect((await service({ userName: null }).svc.forTenant(TENANT))?.owner_display_name).toBeNull();
  });

  it('an unknown tenant ⇒ null (no owner read)', async () => {
    const { svc, reads } = service();
    expect(await svc.forTenant(OTHER)).toBeNull();
    expect(reads).toEqual([`branding:${OTHER}`]);
  });
});

describe('OrgTenantBrandingController', () => {
  it('answers the branding; 404 NOT_FOUND tenant_not_found for an unknown tenant; 400 for a non-uuid tenant_id', async () => {
    const ctl = new OrgTenantBrandingController(service().svc);
    await expect(ctl.read(TENANT, 'r')).resolves.toMatchObject({ tenant_id: TENANT, kind: 'PERSONAL' });
    await expect(ctl.read(OTHER, 'r')).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404, context: { details: { reason: 'tenant_not_found' } } });
    await expect(ctl.read('not-a-uuid', 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
    await expect(ctl.read(undefined, 'r')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

function ctx(req: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

function signed(tenant: string, nowSec: number, caller: 'ats' | 'sign' | 'documents' = 'ats'): Record<string, unknown> {
  const r = buildOrgTenantBrandingRequest({ baseUrl: 'http://org-service:3005', tenant_id: tenant, caller, secret: SECRET, nowSec });
  const u = new URL(r.url);
  return { method: 'GET', originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers: r.headers, requestId: 'r' };
}

describe('the branding route is signed with aramo-org-s2s-v2', () => {
  const guard = new OrgS2sRequestGuard();
  const now = (): number => Math.floor(Date.now() / 1000);

  it('the builder targets the contract path and the guard accepts each of its three callers', () => {
    const req = signed(TENANT, now());
    expect(String(req['originalUrl'])).toBe(`${ORG_TENANT_BRANDING_PATH}?tenant_id=${TENANT}`);
    for (const caller of ['ats', 'sign', 'documents'] as const) expect(guard.canActivate(ctx(signed(TENANT, now(), caller)))).toBe(true);
  });

  it('Amendment A2-1 — a sign key with a mismatched caller header is refused 401 (the key follows the declared caller)', () => {
    process.env['ORG_S2S_KEY_ATS'] = 'the-ats-key';
    const req = signed(TENANT, now(), 'sign');
    const lied = { ...req, headers: { ...(req['headers'] as Record<string, string>), 'x-aramo-org-s2s-caller': 'ats' } };
    expect(() => guard.canActivate(ctx(lied))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
  });

  it('a request re-targeted to another tenant is refused 401', () => {
    const req = signed(TENANT, now());
    const swapped = { ...req, originalUrl: `${ORG_TENANT_BRANDING_PATH}?tenant_id=${OTHER}`, url: `${ORG_TENANT_BRANDING_PATH}?tenant_id=${OTHER}` };
    expect(() => guard.canActivate(ctx(swapped))).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', statusCode: 401 }));
  });

  it('the caller key unset ⇒ 503 ORG_SERVICE_UNAVAILABLE (fail closed); the retired shared key does not count', () => {
    delete process.env['ORG_S2S_KEY_ATS'];
    process.env['ORG_S2S_SIGNING_SECRET'] = SECRET;
    expect(() => guard.canActivate(ctx(signed(TENANT, now())))).toThrow(expect.objectContaining({ code: 'ORG_SERVICE_UNAVAILABLE', statusCode: 503 }));
  });
});
