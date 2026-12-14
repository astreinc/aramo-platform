import { describe, expect, it } from 'vitest';

import { ORG_S2S_SIGNATURE_HEADER, ORG_S2S_TIMESTAMP_HEADER, signOrgServiceRequest, verifyOrgServiceRequest } from '../index.js';

// Phase 3 (LOCKED) M-4 — the aramo-org-s2s-v1 scheme.
const SECRET = 'org-test-secret';
const NOW = 1_800_000_000;
const URL_ = 'http://ats-service:3000/internal/ats/settings/audit-financials?tenant_id=t1';

function verify(headers: Record<string, string>, over: { path?: string; rawQuery?: string; nowSec?: number; secret?: string; method?: string } = {}) {
  return verifyOrgServiceRequest({
    method: over.method ?? 'GET',
    path: over.path ?? '/internal/ats/settings/audit-financials',
    rawQuery: over.rawQuery ?? 'tenant_id=t1',
    timestampHeader: headers[ORG_S2S_TIMESTAMP_HEADER],
    signatureHeader: headers[ORG_S2S_SIGNATURE_HEADER],
    secret: over.secret ?? SECRET,
    nowSec: over.nowSec ?? NOW,
  });
}

describe('aramo-org-s2s-v1', () => {
  const headers = signOrgServiceRequest({ method: 'GET', url: URL_, secret: SECRET, nowSec: NOW });
  it('a signed request verifies', () => expect(verify(headers)).toEqual({ ok: true }));
  it('another path, query, method or key is refused', () => {
    expect(verify(headers, { path: '/internal/ats/other' }).reason).toBe('BAD_SIGNATURE');
    expect(verify(headers, { rawQuery: 'tenant_id=t2' }).reason).toBe('BAD_SIGNATURE');
    expect(verify(headers, { method: 'POST' }).reason).toBe('BAD_SIGNATURE');
    expect(verify(headers, { secret: 'other' }).reason).toBe('BAD_SIGNATURE');
  });
  it('stale, missing or unconfigured is refused', () => {
    expect(verify(headers, { nowSec: NOW + 301 }).reason).toBe('STALE');
    expect(verify({}).reason).toBe('MISSING');
    expect(verify(headers, { secret: '' }).reason).toBe('NO_SECRET');
  });
  it('a repeated query key cannot be signed or verified', () => {
    expect(() => signOrgServiceRequest({ method: 'GET', url: `${URL_}&tenant_id=t2`, secret: SECRET, nowSec: NOW })).toThrow();
    expect(verify(headers, { rawQuery: 'tenant_id=t1&tenant_id=t2' }).reason).toBe('MALFORMED');
  });
});
