import { describe, expect, it } from 'vitest';

import {
  ORG_MICROSOFT_TOKEN_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  buildOrgMicrosoftTokenRequest,
  isOrgMicrosoftTokenResponseV1,
  orgS2sBodyDigest,
  verifyOrgServiceRequest,
} from '../index.js';

// R-4 — the signed token request; the body is bound by the signed body_sha256.
const SECRET = 'org-token-test-secret';
const NOW = 1_800_000_000;
const T = '01900000-0000-7000-8000-0000000000aa';

describe('buildOrgMicrosoftTokenRequest', () => {
  it('POSTs the token path with the body digest in the signed query', () => {
    const req = buildOrgMicrosoftTokenRequest({ baseUrl: 'http://org-service:3005/', tenant_id: T, secret: SECRET, nowSec: NOW });
    const u = new URL(req.url);
    expect(u.pathname).toBe(ORG_MICROSOFT_TOKEN_PATH);
    expect(u.searchParams.get(ORG_S2S_BODY_DIGEST_PARAM)).toBe(orgS2sBodyDigest(JSON.parse(req.body)));
    expect(JSON.parse(req.body)).toEqual({ tenant_id: T, product: 'sign' });
    const verdict = verifyOrgServiceRequest({
      method: 'POST',
      path: u.pathname,
      rawQuery: u.search,
      timestampHeader: req.headers[ORG_S2S_TIMESTAMP_HEADER],
      signatureHeader: req.headers[ORG_S2S_SIGNATURE_HEADER],
      secret: SECRET,
      nowSec: NOW,
    });
    expect(verdict).toEqual({ ok: true });
  });

  it('the digest is key-order independent and changes with any value', () => {
    expect(orgS2sBodyDigest({ a: 1, b: 'x' })).toBe(orgS2sBodyDigest({ b: 'x', a: 1 }));
    expect(orgS2sBodyDigest({ tenant_id: T, product: 'sign' })).not.toBe(orgS2sBodyDigest({ tenant_id: T, product: 'ats' }));
    expect(orgS2sBodyDigest({ x: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a different digest breaks the signature', () => {
    const req = buildOrgMicrosoftTokenRequest({ baseUrl: 'http://org-service:3005', tenant_id: T, secret: SECRET, nowSec: NOW });
    const verdict = verifyOrgServiceRequest({
      method: 'POST',
      path: ORG_MICROSOFT_TOKEN_PATH,
      rawQuery: `${ORG_S2S_BODY_DIGEST_PARAM}=${'0'.repeat(64)}`,
      timestampHeader: req.headers[ORG_S2S_TIMESTAMP_HEADER],
      signatureHeader: req.headers[ORG_S2S_SIGNATURE_HEADER],
      secret: SECRET,
      nowSec: NOW,
    });
    expect(verdict).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });
});

describe('isOrgMicrosoftTokenResponseV1', () => {
  it('accepts exactly { access_token, expires_at }', () => {
    expect(isOrgMicrosoftTokenResponseV1({ access_token: 'a', expires_at: '2026-12-14T10:00:00Z' })).toBe(true);
    expect(isOrgMicrosoftTokenResponseV1({ access_token: '', expires_at: '2026-12-14T10:00:00Z' })).toBe(false);
    expect(isOrgMicrosoftTokenResponseV1({ access_token: 'a', expires_at: 'soon' })).toBe(false);
    expect(isOrgMicrosoftTokenResponseV1({ access_token: 'a', expires_at: '2026-12-14T10:00:00Z', extra: 1 })).toBe(false);
    expect(isOrgMicrosoftTokenResponseV1(null)).toBe(false);
  });
});
