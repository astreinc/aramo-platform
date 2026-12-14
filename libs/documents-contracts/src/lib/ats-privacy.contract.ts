import { createHmac, timingSafeEqual } from 'node:crypto';

import { normalizeDocumentsS2sQuery } from './documents-s2s.js';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-5 / A3-8 — the private ATS
// privacy read API. The ATS owns its document data (ats_documents); the platform-admin privacy
// inspector no longer reads `DocumentArtifact.legal_hold` from another service's schema. It asks the
// ATS instead:
//
//   GET /internal/ats/privacy/legal-holds?tenant_id=<uuid>   (aramo-ats-privacy-s2s-v1, private network only)
//   → { tenant_id, document_artifacts_on_legal_hold }
//
// The count is the one the inspector computed before (every ATS document artifact of the person's
// tenant that is under legal hold — a Personal tenant holds one person), read by the ATS from its own
// schema. nginx exposes no /internal/ location.
//
// Signed request scheme `aramo-ats-privacy-s2s-v1`: the SAME construction as `aramo-documents-s2s-v1`,
// `aramo-sign-s2s-v1` and `aramo-org-s2s-v1` (HMAC-SHA256 over scheme, method, exact path, normalized
// query and a timestamp, ±300 s, constant-time compare), keyed by its own secret
// ATS_PRIVACY_S2S_SIGNING_SECRET (platform-admin signs, ats-service verifies). A different scheme
// string, headers and key, so a request of another pair can never be replayed here.
//
// Pact consumer `platform-admin` (pact/consumers/platform-admin-ats-privacy) pins this shape; verified
// by pact/provider/src/verify-api.ts. The caller FAILS CLOSED on an unreachable, unconfigured or
// malformed answer.

export const ATS_PRIVACY_S2S_SCHEME = 'aramo-ats-privacy-s2s-v1';
export const ATS_PRIVACY_S2S_TIMESTAMP_HEADER = 'x-aramo-ats-privacy-s2s-timestamp';
export const ATS_PRIVACY_S2S_SIGNATURE_HEADER = 'x-aramo-ats-privacy-s2s-signature';
export const ATS_PRIVACY_S2S_TIMESTAMP_TOLERANCE_SEC = 300;
export const ATS_PRIVACY_S2S_SECRET_ENV = 'ATS_PRIVACY_S2S_SIGNING_SECRET';
export const ATS_DOCUMENT_LEGAL_HOLDS_PATH = '/internal/ats/privacy/legal-holds';

export type AtsPrivacyS2sVerifyReason = 'NO_SECRET' | 'MISSING' | 'MALFORMED' | 'STALE' | 'BAD_SIGNATURE';

export interface AtsPrivacyS2sVerifyResult {
  ok: boolean;
  reason?: AtsPrivacyS2sVerifyReason;
}

export interface AtsDocumentLegalHoldsV1 {
  tenant_id: string;
  /** ATS document artifacts of the tenant under legal hold (0 = none). */
  document_artifacts_on_legal_hold: number;
}

function canonical(method: string, path: string, query: string, timestamp: string): string {
  return [ATS_PRIVACY_S2S_SCHEME, method.toUpperCase(), path, query, timestamp].join('\n');
}

function signature(text: string, secret: string): string {
  return createHmac('sha256', secret).update(text, 'utf8').digest('base64');
}

export function signAtsPrivacyRequest(input: { method: string; url: string; secret: string; nowSec: number }): Record<string, string> {
  const u = new URL(input.url);
  const query = normalizeDocumentsS2sQuery(u.search);
  if (query === null) throw new Error('ats privacy s2s: repeated query parameter cannot be signed');
  const timestamp = String(Math.floor(input.nowSec));
  return {
    [ATS_PRIVACY_S2S_TIMESTAMP_HEADER]: timestamp,
    [ATS_PRIVACY_S2S_SIGNATURE_HEADER]: signature(canonical(input.method, u.pathname, query, timestamp), input.secret),
  };
}

// Verifier side. Fail-closed order: secret → header presence → timestamp shape → window →
// path/query shape → length check → constant-time compare.
export function verifyAtsPrivacyRequest(input: {
  method: string;
  path: string;
  rawQuery: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  secret: string | undefined;
  nowSec: number;
  toleranceSec?: number;
}): AtsPrivacyS2sVerifyResult {
  const tolerance = input.toleranceSec ?? ATS_PRIVACY_S2S_TIMESTAMP_TOLERANCE_SEC;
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

/** Builds the signed legal-hold read (the platform-admin client and the Pact consumer use this). */
export function buildAtsDocumentLegalHoldsRequest(input: {
  baseUrl: string;
  tenant_id: string;
  secret: string;
  nowSec: number;
}): { url: string; method: 'GET'; headers: Record<string, string> } {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${ATS_DOCUMENT_LEGAL_HOLDS_PATH}?tenant_id=${encodeURIComponent(input.tenant_id)}`;
  const signed = signAtsPrivacyRequest({ method: 'GET', url, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

export function isAtsDocumentLegalHoldsV1(v: unknown): v is AtsDocumentLegalHoldsV1 {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const n = o['document_artifacts_on_legal_hold'];
  return typeof o['tenant_id'] === 'string' && typeof n === 'number' && Number.isInteger(n) && n >= 0;
}
