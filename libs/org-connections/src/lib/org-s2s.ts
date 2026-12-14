import { createHmac, timingSafeEqual } from 'node:crypto';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-4 / R-4 — the organization
// service's signed service-to-service request scheme `aramo-org-s2s-v1`. Same construction as the
// `aramo-sign-s2s-v1` precedent (libs/documents-contracts esign-service-request-auth.ts): HMAC-SHA256
// over scheme, method, exact path, normalized query and a timestamp, ±300 s, keyed by
// ORG_S2S_SIGNING_SECRET. A different scheme string, headers and key, so a Sign request can never be
// replayed as an organization request (or the other way round). Private network only; nginx never
// exposes /internal/.

export const ORG_S2S_SCHEME = 'aramo-org-s2s-v1';
export const ORG_S2S_TIMESTAMP_HEADER = 'x-aramo-org-s2s-timestamp';
export const ORG_S2S_SIGNATURE_HEADER = 'x-aramo-org-s2s-signature';
export const ORG_S2S_TIMESTAMP_TOLERANCE_SEC = 300;
export const ORG_S2S_SECRET_ENV = 'ORG_S2S_SIGNING_SECRET';

export type OrgS2sVerifyReason = 'NO_SECRET' | 'MISSING' | 'MALFORMED' | 'STALE' | 'BAD_SIGNATURE';

export interface OrgS2sVerifyResult {
  ok: boolean;
  reason?: OrgS2sVerifyReason;
}

// Sorted, re-encoded query; a repeated key cannot be signed (null).
export function normalizeOrgS2sQuery(rawQuery: string): string | null {
  const q = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
  if (q.length === 0) return '';
  const pairs: [string, string][] = [];
  const seen = new Set<string>();
  for (const [k, v] of new URLSearchParams(q)) {
    if (seen.has(k)) return null;
    seen.add(k);
    pairs.push([k, v]);
  }
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

function canonical(method: string, path: string, query: string, timestamp: string): string {
  return [ORG_S2S_SCHEME, method.toUpperCase(), path, query, timestamp].join('\n');
}

function signature(text: string, secret: string): string {
  return createHmac('sha256', secret).update(text, 'utf8').digest('base64');
}

export function signOrgServiceRequest(input: { method: string; url: string; secret: string; nowSec: number }): Record<string, string> {
  const u = new URL(input.url);
  const query = normalizeOrgS2sQuery(u.search);
  if (query === null) throw new Error('org s2s: repeated query parameter cannot be signed');
  const timestamp = String(Math.floor(input.nowSec));
  return {
    [ORG_S2S_TIMESTAMP_HEADER]: timestamp,
    [ORG_S2S_SIGNATURE_HEADER]: signature(canonical(input.method, u.pathname, query, timestamp), input.secret),
  };
}

export function verifyOrgServiceRequest(input: {
  method: string;
  path: string;
  rawQuery: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  secret: string | undefined;
  nowSec: number;
  toleranceSec?: number;
}): OrgS2sVerifyResult {
  const tolerance = input.toleranceSec ?? ORG_S2S_TIMESTAMP_TOLERANCE_SEC;
  if (input.secret === undefined || input.secret.length === 0) return { ok: false, reason: 'NO_SECRET' };
  const ts = input.timestampHeader;
  const sig = input.signatureHeader;
  if (ts === undefined || ts.length === 0 || sig === undefined || sig.length === 0) return { ok: false, reason: 'MISSING' };
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: 'MALFORMED' };
  if (Math.abs(input.nowSec - Number(ts)) > tolerance) return { ok: false, reason: 'STALE' };
  if (!input.path.startsWith('/') || input.path.includes('?')) return { ok: false, reason: 'MALFORMED' };
  const query = normalizeOrgS2sQuery(input.rawQuery);
  if (query === null) return { ok: false, reason: 'MALFORMED' };
  const expected = Buffer.from(signature(canonical(input.method, input.path, query, ts), input.secret), 'utf8');
  const provided = Buffer.from(sig, 'utf8');
  if (expected.length !== provided.length) return { ok: false, reason: 'BAD_SIGNATURE' };
  return timingSafeEqual(expected, provided) ? { ok: true } : { ok: false, reason: 'BAD_SIGNATURE' };
}
