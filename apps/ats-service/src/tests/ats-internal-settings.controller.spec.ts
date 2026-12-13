import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AramoError } from '@aramo/common';
import {
  ATS_AUDIT_FINANCIALS_PATH,
  ORG_S2S_SECRET_ENV,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  signOrgServiceRequest,
} from '@aramo/org-connections';
import type { TenantSettingService } from '@aramo/settings';

import {
  AtsInternalSettingsController,
  OrgServiceRequestGuard,
} from '../controllers/ats-internal-settings.controller.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-4 — the ONE ATS read org-service
// makes: GET /internal/ats/settings/audit-financials?tenant_id=, guarded by aramo-org-s2s-v1.
//   - the guard refuses a missing / bad signature (401 AUTH_REQUIRED) and an unconfigured secret
//     (503 ORG_SERVICE_UNAVAILABLE) — it never lets an unsigned caller through;
//   - a validly signed request reaches the handler, which answers { enabled } from
//     TenantSettingService ('audit.financials_enabled');
//   - a missing / malformed tenant_id is a 400 VALIDATION_ERROR (no settings read).

const SECRET = 'org-s2s-ats-guard-unit-secret';
const TENANT = '01900000-0000-7000-8000-0000000000a1';

interface FakeRequest {
  method: string;
  url: string;
  originalUrl: string;
  headers: Record<string, string | undefined>;
  requestId?: string;
}

function contextFor(req: FakeRequest): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}), getNext: () => undefined }),
  } as unknown as ExecutionContext;
}

function signedRequest(pathAndQuery: string, opts: { secret?: string; method?: string; nowSec?: number } = {}): FakeRequest {
  const method = opts.method ?? 'GET';
  const headers = signOrgServiceRequest({
    method,
    url: `http://ats-service:3000${pathAndQuery}`,
    secret: opts.secret ?? SECRET,
    nowSec: opts.nowSec ?? Math.floor(Date.now() / 1000),
  });
  return { method, url: pathAndQuery, originalUrl: pathAndQuery, headers, requestId: 'req-unit' };
}

function thrown(fn: () => unknown): AramoError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AramoError);
    return e as AramoError;
  }
  throw new Error('expected the guard to throw');
}

const PATH_WITH_TENANT = `${ATS_AUDIT_FINANCIALS_PATH}?tenant_id=${TENANT}`;

describe('OrgServiceRequestGuard (aramo-org-s2s-v1 on /internal/ats/settings/audit-financials)', () => {
  const guard = new OrgServiceRequestGuard();
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env[ORG_S2S_SECRET_ENV];
    process.env[ORG_S2S_SECRET_ENV] = SECRET;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[ORG_S2S_SECRET_ENV];
    else process.env[ORG_S2S_SECRET_ENV] = saved;
  });

  it('the controller is mounted at the contract path and carries the guard', () => {
    expect(`/${Reflect.getMetadata(PATH_METADATA, AtsInternalSettingsController) as string}`).toBe(ATS_AUDIT_FINANCIALS_PATH);
    expect(Reflect.getMetadata(GUARDS_METADATA, AtsInternalSettingsController)).toEqual([OrgServiceRequestGuard]);
  });

  it('a validly signed request passes', () => {
    expect(guard.canActivate(contextFor(signedRequest(PATH_WITH_TENANT)))).toBe(true);
  });

  it('missing signature headers → 401 AUTH_REQUIRED', () => {
    const req: FakeRequest = { method: 'GET', url: PATH_WITH_TENANT, originalUrl: PATH_WITH_TENANT, headers: {} };
    const e = thrown(() => guard.canActivate(contextFor(req)));
    expect(e.code).toBe('AUTH_REQUIRED');
    expect(e.statusCode).toBe(401);
  });

  it('a signature made with a different key → 401 AUTH_REQUIRED', () => {
    const e = thrown(() => guard.canActivate(contextFor(signedRequest(PATH_WITH_TENANT, { secret: 'not-the-shared-secret' }))));
    expect(e.code).toBe('AUTH_REQUIRED');
    expect(e.statusCode).toBe(401);
  });

  it('a tampered signature header → 401 AUTH_REQUIRED', () => {
    const req = signedRequest(PATH_WITH_TENANT);
    const sig = req.headers[ORG_S2S_SIGNATURE_HEADER] ?? '';
    expect(sig.length).toBeGreaterThan(2);
    req.headers[ORG_S2S_SIGNATURE_HEADER] = `${sig.slice(0, -2)}${sig.endsWith('AA') ? 'BB' : 'AA'}`;
    const e = thrown(() => guard.canActivate(contextFor(req)));
    expect(e.statusCode).toBe(401);
  });

  it('a signature for another tenant_id (query tampered after signing) → 401 AUTH_REQUIRED', () => {
    const req = signedRequest(PATH_WITH_TENANT);
    const other = `${ATS_AUDIT_FINANCIALS_PATH}?tenant_id=01900000-0000-7000-8000-0000000000b2`;
    req.url = other;
    req.originalUrl = other;
    const e = thrown(() => guard.canActivate(contextFor(req)));
    expect(e.statusCode).toBe(401);
  });

  it('a stale timestamp (outside ±300 s) → 401 AUTH_REQUIRED', () => {
    const req = signedRequest(PATH_WITH_TENANT, { nowSec: Math.floor(Date.now() / 1000) - 3_600 });
    expect(req.headers[ORG_S2S_TIMESTAMP_HEADER]).toBeDefined();
    const e = thrown(() => guard.canActivate(contextFor(req)));
    expect(e.statusCode).toBe(401);
  });

  it('secret unset on ats-service → 503 ORG_SERVICE_UNAVAILABLE (even for a request signed with some key)', () => {
    const req = signedRequest(PATH_WITH_TENANT);
    delete process.env[ORG_S2S_SECRET_ENV];
    const e = thrown(() => guard.canActivate(contextFor(req)));
    expect(e.code).toBe('ORG_SERVICE_UNAVAILABLE');
    expect(e.statusCode).toBe(503);
  });

  it('secret empty on ats-service → 503 ORG_SERVICE_UNAVAILABLE', () => {
    const req = signedRequest(PATH_WITH_TENANT);
    process.env[ORG_S2S_SECRET_ENV] = '';
    const e = thrown(() => guard.canActivate(contextFor(req)));
    expect(e.code).toBe('ORG_SERVICE_UNAVAILABLE');
    expect(e.statusCode).toBe(503);
  });
});

describe('AtsInternalSettingsController.auditFinancials', () => {
  function controllerWith(value: boolean) {
    const get = vi.fn().mockResolvedValue(value);
    const settings = { get } as unknown as TenantSettingService;
    return { controller: new AtsInternalSettingsController(settings), get };
  }

  it.each([true, false])('returns { enabled: %s } from TenantSettingService audit.financials_enabled', async (value) => {
    const { controller, get } = controllerWith(value);
    await expect(controller.auditFinancials(TENANT, 'req-unit')).resolves.toEqual({ enabled: value });
    expect(get).toHaveBeenCalledWith(TENANT, 'audit.financials_enabled');
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['not a uuid', 'tenant-a'],
    ['uuid with trailing junk', `${TENANT}x`],
  ])('tenant_id %s → 400 VALIDATION_ERROR, no settings read', async (_label, tenantId) => {
    const { controller, get } = controllerWith(true);
    const err = await controller.auditFinancials(tenantId, 'req-unit').then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AramoError);
    expect((err as AramoError).code).toBe('VALIDATION_ERROR');
    expect((err as AramoError).statusCode).toBe(400);
    expect(get).not.toHaveBeenCalled();
  });
});
