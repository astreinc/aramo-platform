import type { ExecutionContext } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AramoError } from '@aramo/common';
import {
  COMMERCE_S2S_KEY_ENV,
  COMMERCE_S2S_ROUTE_CALLERS,
  signCommerceServiceRequest,
  type CommerceS2sCaller,
} from '@aramo/commerce-contracts';

import { CommerceS2sRequestGuard, COMMERCE_S2S_VERIFIED_CALLER, verifiedCommerceS2sCaller } from '../app/s2s/commerce-s2s-request.guard.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-2 — commerce-service's verifier: 403 for a caller the route does not
// list (checked before the signature), 503 when the caller's key is unset, 401 for any bad, stale or
// missing signature; on success the verified caller is set on the request.
const PATH = '/internal/commerce/test-route';
const KEYS: Record<CommerceS2sCaller, string> = { ats: 'k-ats', sign: 'k-sign', org: 'k-org', documents: 'k-documents', platform: 'k-platform' };

function ctx(req: Record<string, unknown>): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

function signed(caller: CommerceS2sCaller, secret = KEYS[caller], method = 'GET', query = '?tenant_id=t1') {
  const headers = signCommerceServiceRequest({ method, url: `http://commerce-service:3007${PATH}${query}`, caller, secret, nowSec: Math.floor(Date.now() / 1000) });
  return { method, originalUrl: `${PATH}${query}`, url: `${PATH}${query}`, headers };
}

function refusal(req: Record<string, unknown>): AramoError {
  try {
    new CommerceS2sRequestGuard().canActivate(ctx(req));
  } catch (e) {
    return e as AramoError;
  }
  throw new Error('expected a refusal');
}

describe('CommerceS2sRequestGuard', () => {
  const table = COMMERCE_S2S_ROUTE_CALLERS as Record<string, readonly CommerceS2sCaller[]>;

  beforeEach(() => {
    for (const c of Object.keys(KEYS) as CommerceS2sCaller[]) vi.stubEnv(COMMERCE_S2S_KEY_ENV[c], KEYS[c]);
    table[PATH] = ['sign'];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete table[PATH];
  });

  it('admits a listed caller with a valid signature and records the verified caller', () => {
    const req = signed('sign');
    expect(new CommerceS2sRequestGuard().canActivate(ctx(req))).toBe(true);
    expect((req as Record<string, unknown>)[COMMERCE_S2S_VERIFIED_CALLER]).toBe('sign');
    expect(verifiedCommerceS2sCaller(req as never)).toBe('sign');
  });

  it('refuses a caller the route does not list: 403', () => {
    const e = refusal(signed('ats'));
    expect(e.statusCode).toBe(403);
    expect(e.code).toBe('INSUFFICIENT_PERMISSIONS');
  });

  it("refuses another caller's key: 401", () => {
    const e = refusal(signed('sign', KEYS.ats));
    expect(e.statusCode).toBe(401);
    expect(e.code).toBe('AUTH_REQUIRED');
  });

  it("an unset key for the caller: 503 COMMERCE_SERVICE_UNAVAILABLE", () => {
    vi.stubEnv(COMMERCE_S2S_KEY_ENV.sign, '');
    const e = refusal(signed('sign'));
    expect(e.statusCode).toBe(503);
    expect(e.code).toBe('COMMERCE_SERVICE_UNAVAILABLE');
  });

  it('an unlisted path refuses every caller: 403', () => {
    const req = signed('sign');
    req.originalUrl = '/internal/commerce/other?tenant_id=t1';
    expect(refusal(req).statusCode).toBe(403);
  });

  it('the verified caller is required downstream (a wiring defect throws)', () => {
    expect(() => verifiedCommerceS2sCaller({} as never)).toThrow(/not verified/);
  });
});
