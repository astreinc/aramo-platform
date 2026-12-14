import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-4 (scheme name) / Amendment A1-2 — the signed
// service-to-service request scheme `aramo-documents-s2s-v1`: a product (today the ATS) calling
// documents-service's private approved-template contract. Same construction as `aramo-sign-s2s-v1`
// and `aramo-org-s2s-v1` (HMAC-SHA256 over scheme, method, exact path, normalized query and a
// timestamp, ±300 s), keyed by DOCUMENTS_S2S_SIGNING_SECRET. A different scheme string, headers and
// key, so a Sign or organization request can never be replayed as a documents request (or the other
// way round). Private network only; nginx never exposes /internal/.
//
// A request body is bound by the signed `body_sha256` query parameter (SHA-256 hex of the body's
// key-sorted canonical JSON) — the aramo-sign-s2s-v1 studio / aramo-org-s2s-v1 token precedent.

export const DOCUMENTS_S2S_SCHEME = 'aramo-documents-s2s-v1';
export const DOCUMENTS_S2S_TIMESTAMP_HEADER = 'x-aramo-documents-s2s-timestamp';
export const DOCUMENTS_S2S_SIGNATURE_HEADER = 'x-aramo-documents-s2s-signature';
export const DOCUMENTS_S2S_TIMESTAMP_TOLERANCE_SEC = 300;
export const DOCUMENTS_S2S_SECRET_ENV = 'DOCUMENTS_S2S_SIGNING_SECRET';
export const DOCUMENTS_S2S_BODY_DIGEST_PARAM = 'body_sha256';

export type DocumentsS2sVerifyReason = 'NO_SECRET' | 'MISSING' | 'MALFORMED' | 'STALE' | 'BAD_SIGNATURE';

export interface DocumentsS2sVerifyResult {
  ok: boolean;
  reason?: DocumentsS2sVerifyReason;
}

// Sorted, re-encoded query; a repeated key cannot be signed (null).
export function normalizeDocumentsS2sQuery(rawQuery: string): string | null {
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
  return [DOCUMENTS_S2S_SCHEME, method.toUpperCase(), path, query, timestamp].join('\n');
}

function signature(text: string, secret: string): string {
  return createHmac('sha256', secret).update(text, 'utf8').digest('base64');
}

export function signDocumentsServiceRequest(input: { method: string; url: string; secret: string; nowSec: number }): Record<string, string> {
  const u = new URL(input.url);
  const query = normalizeDocumentsS2sQuery(u.search);
  if (query === null) throw new Error('documents s2s: repeated query parameter cannot be signed');
  const timestamp = String(Math.floor(input.nowSec));
  return {
    [DOCUMENTS_S2S_TIMESTAMP_HEADER]: timestamp,
    [DOCUMENTS_S2S_SIGNATURE_HEADER]: signature(canonical(input.method, u.pathname, query, timestamp), input.secret),
  };
}

// Verifier side. Fail-closed order: secret → header presence → timestamp shape → window →
// path/query shape → length check → constant-time compare.
export function verifyDocumentsServiceRequest(input: {
  method: string;
  path: string;
  rawQuery: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  secret: string | undefined;
  nowSec: number;
  toleranceSec?: number;
}): DocumentsS2sVerifyResult {
  const tolerance = input.toleranceSec ?? DOCUMENTS_S2S_TIMESTAMP_TOLERANCE_SEC;
  if (input.secret === undefined || input.secret.length === 0) return { ok: false, reason: 'NO_SECRET' };
  const ts = input.timestampHeader;
  const sig = input.signatureHeader;
  if (ts === undefined || ts.length === 0 || sig === undefined || sig.length === 0) return { ok: false, reason: 'MISSING' };
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: 'MALFORMED' };
  if (Math.abs(input.nowSec - Number(ts)) > tolerance) return { ok: false, reason: 'STALE' };
  if (!input.path.startsWith('/') || input.path.includes('?')) return { ok: false, reason: 'MALFORMED' };
  const query = normalizeDocumentsS2sQuery(input.rawQuery);
  if (query === null) return { ok: false, reason: 'MALFORMED' };
  const expected = Buffer.from(signature(canonical(input.method, input.path, query, ts), input.secret), 'utf8');
  const provided = Buffer.from(sig, 'utf8');
  if (expected.length !== provided.length) return { ok: false, reason: 'BAD_SIGNATURE' };
  return timingSafeEqual(expected, provided) ? { ok: true } : { ok: false, reason: 'BAD_SIGNATURE' };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** SHA-256 (hex) of the key-sorted canonical JSON of a request body. */
export function documentsS2sBodyDigest(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}
