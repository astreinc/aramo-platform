import { describe, expect, it } from 'vitest';

import {
  DOCUMENTS_APPROVED_TEMPLATE_PATH,
  DOCUMENTS_S2S_SIGNATURE_HEADER,
  DOCUMENTS_S2S_TIMESTAMP_HEADER,
  ESIGN_S2S_SIGNATURE_HEADER,
  ESIGN_S2S_TIMESTAMP_HEADER,
  buildApprovedTemplateRequest,
  documentsS2sBodyDigest,
  isApprovedTemplateResponseV1,
  signEsignServiceRequest,
  verifyDocumentsServiceRequest,
  verifyEsignServiceRequest,
} from '../index';

// Documents-Service Amendment A1-2 (LOCKED) — the aramo-documents-s2s-v1 scheme: method, exact path,
// normalized query and timestamp (±300 s) are signed; the body is bound by body_sha256; a Sign
// (aramo-sign-s2s-v1) signature never verifies as a documents one, or the other way round.

const SECRET = 'documents-s2s-scheme-secret';
const NOW = 1_800_000_000;
const T = '01900000-0000-7000-8000-0000000000e1';
const BODY = { tenant_id: T, document_type_id: T, product: 'ats' as const, client_id: null, letterhead: false, actor_id: null };

function verify(url: string, headers: Record<string, string>, over: Partial<Parameters<typeof verifyDocumentsServiceRequest>[0]> = {}) {
  const u = new URL(url);
  return verifyDocumentsServiceRequest({
    method: 'POST',
    path: u.pathname,
    rawQuery: u.search,
    timestampHeader: headers[DOCUMENTS_S2S_TIMESTAMP_HEADER],
    signatureHeader: headers[DOCUMENTS_S2S_SIGNATURE_HEADER],
    secret: SECRET,
    nowSec: NOW,
    ...over,
  });
}

describe('aramo-documents-s2s-v1', () => {
  it('a built approved-template request verifies; its body is bound by the signed digest', () => {
    const r = buildApprovedTemplateRequest({ baseUrl: 'http://documents-service:3006/', body: BODY, secret: SECRET, nowSec: NOW });
    expect(new URL(r.url).pathname).toBe(DOCUMENTS_APPROVED_TEMPLATE_PATH);
    expect(new URL(r.url).searchParams.get('body_sha256')).toBe(documentsS2sBodyDigest(JSON.parse(r.body)));
    expect(verify(r.url, r.headers)).toEqual({ ok: true });
    expect(documentsS2sBodyDigest({ ...BODY, product: 'sign' })).not.toBe(documentsS2sBodyDigest(BODY));
  });

  it('refuses: no secret, missing headers, stale, wrong method, another digest, wrong key', () => {
    const r = buildApprovedTemplateRequest({ baseUrl: 'http://d', body: BODY, secret: SECRET, nowSec: NOW });
    expect(verify(r.url, r.headers, { secret: '' })).toEqual({ ok: false, reason: 'NO_SECRET' });
    expect(verify(r.url, {})).toEqual({ ok: false, reason: 'MISSING' });
    expect(verify(r.url, r.headers, { nowSec: NOW + 301 })).toEqual({ ok: false, reason: 'STALE' });
    expect(verify(r.url, r.headers, { method: 'GET' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verify(r.url.replace(/body_sha256=[0-9a-f]+/, `body_sha256=${'0'.repeat(64)}`), r.headers)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verify(r.url, r.headers, { secret: 'other' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('domain separation: a Sign signature never verifies as a documents one (and the reverse)', () => {
    const r = buildApprovedTemplateRequest({ baseUrl: 'http://d', body: BODY, secret: SECRET, nowSec: NOW });
    const sign = signEsignServiceRequest({ method: 'POST', url: r.url, secret: SECRET, nowSec: NOW });
    expect(verify(r.url, { [DOCUMENTS_S2S_TIMESTAMP_HEADER]: sign[ESIGN_S2S_TIMESTAMP_HEADER] ?? '', [DOCUMENTS_S2S_SIGNATURE_HEADER]: sign[ESIGN_S2S_SIGNATURE_HEADER] ?? '' })).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    const u = new URL(r.url);
    expect(
      verifyEsignServiceRequest({ method: 'POST', path: u.pathname, rawQuery: u.search, timestampHeader: r.headers[DOCUMENTS_S2S_TIMESTAMP_HEADER], signatureHeader: r.headers[DOCUMENTS_S2S_SIGNATURE_HEADER], secret: SECRET, nowSec: NOW }),
    ).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('the response validator accepts the contract shape and rejects a broken one', () => {
    const ok = { template_id: 't', template_version_id: 'v', template_name: 'RTR', version_number: 1, render_schema_version: 'rtr-generated-v1', content: {}, owner_scope: 'TENANT', source: 'TENANT_SELECTION', letterhead: null };
    expect(isApprovedTemplateResponseV1(ok)).toBe(true);
    expect(isApprovedTemplateResponseV1({ ...ok, source: 'GUESS' })).toBe(false);
    expect(isApprovedTemplateResponseV1({ ...ok, letterhead: { image_base64: 'x', image_format: 'GIF', image_sha256: 'a'.repeat(64) } })).toBe(false);
  });
});
