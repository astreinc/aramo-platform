import { describe, expect, it } from 'vitest';

import {
  ATS_DOCUMENT_LEGAL_HOLDS_PATH,
  ATS_PRIVACY_S2S_SIGNATURE_HEADER,
  ATS_PRIVACY_S2S_TIMESTAMP_HEADER,
  buildAtsDocumentLegalHoldsRequest,
  isAtsDocumentLegalHoldsV1,
  signDocumentsServiceRequest,
  verifyAtsPrivacyRequest,
  verifyDocumentsServiceRequest,
} from '../index';

// Documents Amendment A3-5 (LOCKED) — the aramo-ats-privacy-s2s-v1 scheme: method, exact path,
// normalized query and timestamp (±300 s) are signed; a request of another scheme never verifies here,
// and this one never verifies as another scheme.

const SECRET = 'ats-privacy-s2s-scheme-secret';
const NOW = 1_800_000_000;
const T = '01900000-0000-7000-8000-0000000000e1';
const T2 = '01900000-0000-7000-8000-0000000000e2';

function verify(url: string, headers: Record<string, string>, over: Partial<Parameters<typeof verifyAtsPrivacyRequest>[0]> = {}) {
  const u = new URL(url);
  return verifyAtsPrivacyRequest({
    method: 'GET',
    path: u.pathname,
    rawQuery: u.search,
    timestampHeader: headers[ATS_PRIVACY_S2S_TIMESTAMP_HEADER],
    signatureHeader: headers[ATS_PRIVACY_S2S_SIGNATURE_HEADER],
    secret: SECRET,
    nowSec: NOW,
    ...over,
  });
}

describe('aramo-ats-privacy-s2s-v1', () => {
  const req = buildAtsDocumentLegalHoldsRequest({ baseUrl: 'http://ats-service:3000/', tenant_id: T, secret: SECRET, nowSec: NOW });

  it('builds the exact signed GET (path, tenant query, accept header)', () => {
    expect(req.method).toBe('GET');
    expect(req.url).toBe(`http://ats-service:3000${ATS_DOCUMENT_LEGAL_HOLDS_PATH}?tenant_id=${T}`);
    expect(req.headers['accept']).toBe('application/json');
    expect(req.headers[ATS_PRIVACY_S2S_TIMESTAMP_HEADER]).toBe(String(NOW));
    expect(req.headers[ATS_PRIVACY_S2S_SIGNATURE_HEADER]).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it('verifies the signed request', () => {
    expect(verify(req.url, req.headers)).toEqual({ ok: true });
  });

  it('refuses: no secret, missing headers, stale, re-targeted tenant, other key, other method', () => {
    expect(verify(req.url, req.headers, { secret: '' })).toEqual({ ok: false, reason: 'NO_SECRET' });
    expect(verify(req.url, {})).toEqual({ ok: false, reason: 'MISSING' });
    expect(verify(req.url, req.headers, { nowSec: NOW + 301 })).toEqual({ ok: false, reason: 'STALE' });
    expect(verify(req.url.replace(T, T2), req.headers)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verify(req.url, req.headers, { secret: 'another-key' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verify(req.url, req.headers, { method: 'POST' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verify(`${req.url}&tenant_id=${T2}`, req.headers)).toEqual({ ok: false, reason: 'MALFORMED' });
  });

  it('a documents-scheme signature (same key) never verifies here, and this one never verifies as documents', () => {
    const docs = signDocumentsServiceRequest({ method: 'GET', url: req.url, secret: SECRET, nowSec: NOW });
    const asOurs = {
      [ATS_PRIVACY_S2S_TIMESTAMP_HEADER]: docs['x-aramo-documents-s2s-timestamp'] ?? '',
      [ATS_PRIVACY_S2S_SIGNATURE_HEADER]: docs['x-aramo-documents-s2s-signature'] ?? '',
    };
    expect(verify(req.url, asOurs)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    const u = new URL(req.url);
    expect(
      verifyDocumentsServiceRequest({
        method: 'GET',
        path: u.pathname,
        rawQuery: u.search,
        timestampHeader: req.headers[ATS_PRIVACY_S2S_TIMESTAMP_HEADER],
        signatureHeader: req.headers[ATS_PRIVACY_S2S_SIGNATURE_HEADER],
        secret: SECRET,
        nowSec: NOW,
      }),
    ).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('the response guard accepts only a tenant id and a non-negative integer count', () => {
    expect(isAtsDocumentLegalHoldsV1({ tenant_id: T, document_artifacts_on_legal_hold: 0 })).toBe(true);
    expect(isAtsDocumentLegalHoldsV1({ tenant_id: T, document_artifacts_on_legal_hold: 3 })).toBe(true);
    expect(isAtsDocumentLegalHoldsV1({ tenant_id: T, document_artifacts_on_legal_hold: -1 })).toBe(false);
    expect(isAtsDocumentLegalHoldsV1({ tenant_id: T, document_artifacts_on_legal_hold: 1.5 })).toBe(false);
    expect(isAtsDocumentLegalHoldsV1({ tenant_id: T, document_artifacts_on_legal_hold: '1' })).toBe(false);
    expect(isAtsDocumentLegalHoldsV1({ document_artifacts_on_legal_hold: 1 })).toBe(false);
    expect(isAtsDocumentLegalHoldsV1(null)).toBe(false);
  });
});
