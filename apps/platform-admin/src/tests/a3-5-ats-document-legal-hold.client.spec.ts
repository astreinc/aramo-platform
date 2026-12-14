import { describe, expect, it, vi } from 'vitest';
import {
  ATS_DOCUMENT_LEGAL_HOLDS_PATH,
  ATS_PRIVACY_S2S_SECRET_ENV,
  ATS_PRIVACY_S2S_SIGNATURE_HEADER,
  ATS_PRIVACY_S2S_TIMESTAMP_HEADER,
  verifyAtsPrivacyRequest,
} from '@aramo/documents-contracts';

import { AtsDocumentLegalHoldHttpClient, type AtsPrivacyFetch } from '../app/platform/ats-document-legal-hold.client.js';

// Documents Amendment A3 (LOCKED) A3-5 — platform-admin asks the ATS privacy read API for a tenant's
// ATS document legal holds (signed aramo-ats-privacy-s2s-v1) and fails closed on anything else.

const SECRET = 'platform-admin-ats-privacy-unit-secret';
const TENANT = '01900000-0000-7000-8000-0000000000a1';

function client(answer: { ok?: boolean; status?: number; body?: unknown; throws?: boolean }, env: NodeJS.ProcessEnv = { [ATS_PRIVACY_S2S_SECRET_ENV]: SECRET }) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchFn: AtsPrivacyFetch = vi.fn(async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (answer.throws === true) throw new Error('ECONNREFUSED');
    return { ok: answer.ok ?? true, status: answer.status ?? 200, json: async () => answer.body };
  });
  return { c: new AtsDocumentLegalHoldHttpClient(fetchFn, env), calls, fetchFn };
}

describe('A3-5 — AtsDocumentLegalHoldHttpClient', () => {
  it('sends the signed read to the ATS (default origin) and returns the count', async () => {
    const { c, calls } = client({ body: { tenant_id: TENANT, document_artifacts_on_legal_hold: 2 } });
    await expect(c.countOnLegalHold(TENANT)).resolves.toBe(2);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe(`http://ats-service:3000${ATS_DOCUMENT_LEGAL_HOLDS_PATH}`);
    expect(url.searchParams.get('tenant_id')).toBe(TENANT);
    const verdict = verifyAtsPrivacyRequest({
      method: 'GET',
      path: url.pathname,
      rawQuery: url.search,
      timestampHeader: calls[0]!.headers[ATS_PRIVACY_S2S_TIMESTAMP_HEADER],
      signatureHeader: calls[0]!.headers[ATS_PRIVACY_S2S_SIGNATURE_HEADER],
      secret: SECRET,
      nowSec: Math.floor(Date.now() / 1000),
    });
    expect(verdict).toEqual({ ok: true });
  });

  it('uses ATS_SERVICE_URL when set', async () => {
    const { c, calls } = client({ body: { tenant_id: TENANT, document_artifacts_on_legal_hold: 0 } }, { [ATS_PRIVACY_S2S_SECRET_ENV]: SECRET, ATS_SERVICE_URL: 'http://ats.internal:9000/' });
    await expect(c.countOnLegalHold(TENANT)).resolves.toBe(0);
    expect(calls[0]!.url.startsWith(`http://ats.internal:9000${ATS_DOCUMENT_LEGAL_HOLDS_PATH}?`)).toBe(true);
  });

  it('fails closed (503 ATS_SERVICE_UNAVAILABLE): no secret (nothing sent), unreachable, non-2xx, malformed, another tenant', async () => {
    const none = client({ body: {} }, {});
    await expect(none.c.countOnLegalHold(TENANT)).rejects.toMatchObject({ code: 'ATS_SERVICE_UNAVAILABLE', statusCode: 503, context: { details: { reason: 'not_configured' } } });
    expect(none.fetchFn).not.toHaveBeenCalled();
    await expect(client({ throws: true }).c.countOnLegalHold(TENANT)).rejects.toMatchObject({ code: 'ATS_SERVICE_UNAVAILABLE', context: { details: { reason: 'ats_unreachable' } } });
    await expect(client({ ok: false, status: 401, body: {} }).c.countOnLegalHold(TENANT)).rejects.toMatchObject({ code: 'ATS_SERVICE_UNAVAILABLE' });
    await expect(client({ body: { tenant_id: TENANT } }).c.countOnLegalHold(TENANT)).rejects.toMatchObject({ context: { details: { reason: 'ats_malformed' } } });
    await expect(
      client({ body: { tenant_id: '01900000-0000-7000-8000-0000000000a2', document_artifacts_on_legal_hold: 0 } }).c.countOnLegalHold(TENANT),
    ).rejects.toMatchObject({ context: { details: { reason: 'ats_malformed' } } });
  });
});
