import { describe, expect, it } from 'vitest';

import {
  ORG_MICROSOFT_TOKEN_PATH,
  ORG_S2S_BODY_DIGEST_PARAM,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_MICROSOFT_CONNECTION_PATH,
  buildOrgMicrosoftConnectionRequest,
  buildOrgMicrosoftTokenRequest,
  isOrgMicrosoftConnectionV1,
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
      callerHeader: req.headers[ORG_S2S_CALLER_HEADER],
      timestampHeader: req.headers[ORG_S2S_TIMESTAMP_HEADER],
      signatureHeader: req.headers[ORG_S2S_SIGNATURE_HEADER],
      allowedCallers: ['sign'],
      keyFor: () => SECRET,
      nowSec: NOW,
    });
    expect(verdict).toEqual({ ok: true, caller: 'sign' });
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
      callerHeader: req.headers[ORG_S2S_CALLER_HEADER],
      timestampHeader: req.headers[ORG_S2S_TIMESTAMP_HEADER],
      signatureHeader: req.headers[ORG_S2S_SIGNATURE_HEADER],
      allowedCallers: ['sign'],
      keyFor: () => SECRET,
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

// Phase 3 Amendment A2-2 — the signed connection read (caller sign) and its v1 shape guard.
describe('buildOrgMicrosoftConnectionRequest', () => {
  it('GETs the connection path for the tenant, signed as caller sign', () => {
    const req = buildOrgMicrosoftConnectionRequest({ baseUrl: 'http://org-service:3005/', tenant_id: T, secret: SECRET, nowSec: NOW });
    const u = new URL(req.url);
    expect(ORG_MICROSOFT_CONNECTION_PATH).toBe('/internal/org/microsoft/connection');
    expect(u.pathname).toBe(ORG_MICROSOFT_CONNECTION_PATH);
    expect(u.searchParams.get('tenant_id')).toBe(T);
    expect(req.method).toBe('GET');
    expect(req.headers[ORG_S2S_CALLER_HEADER]).toBe('sign');
    const verdict = verifyOrgServiceRequest({
      method: 'GET',
      path: u.pathname,
      rawQuery: u.search,
      callerHeader: req.headers[ORG_S2S_CALLER_HEADER],
      timestampHeader: req.headers[ORG_S2S_TIMESTAMP_HEADER],
      signatureHeader: req.headers[ORG_S2S_SIGNATURE_HEADER],
      allowedCallers: ['sign'],
      keyFor: () => SECRET,
      nowSec: NOW,
    });
    expect(verdict).toEqual({ ok: true, caller: 'sign' });
  });
});

describe('isOrgMicrosoftConnectionV1', () => {
  const site = { site_id: 's1', site_url: 'https://x.sharepoint.com/sites/a', display_name: 'A', granted: true, granted_at: '2026-12-14T10:00:00.000Z', revoked_at: null };
  const conn = { status: 'CONNECTED', ms_tenant_id: 'm', sign_enabled: true, ats_enabled: false, sites: [site] };
  it('accepts exactly the v1 shape', () => {
    expect(isOrgMicrosoftConnectionV1(conn)).toBe(true);
    expect(isOrgMicrosoftConnectionV1({ ...conn, ms_tenant_id: null, sites: [] })).toBe(true);
  });
  it('refuses an extra or missing key, an unknown status, or a malformed site', () => {
    expect(isOrgMicrosoftConnectionV1({ ...conn, extra: 1 })).toBe(false);
    const { sites: _sites, ...noSites } = conn;
    expect(isOrgMicrosoftConnectionV1(noSites)).toBe(false);
    expect(isOrgMicrosoftConnectionV1({ ...conn, status: 'ACTIVE' })).toBe(false);
    expect(isOrgMicrosoftConnectionV1({ ...conn, sites: [{ ...site, granted: 'yes' }] })).toBe(false);
    expect(isOrgMicrosoftConnectionV1({ ...conn, sites: [{ ...site, granted_at: 'soon' }] })).toBe(false);
    expect(isOrgMicrosoftConnectionV1({ ...conn, sites: [{ ...site, tenant_id: 't' }] })).toBe(false);
    expect(isOrgMicrosoftConnectionV1(null)).toBe(false);
  });
});
