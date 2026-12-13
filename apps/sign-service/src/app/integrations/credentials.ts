import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// Sign Unified Product S-4 — credential and token material. Every secret is 32
// bytes of CSPRNG output; only its sha256(base64url) digest is ever stored (the
// signing-token precedent, libs/sign signing-token.ts). The prefixes make a
// leaked value recognisable for secret scanning.

export const SIGN_API_AUDIENCE = 'aramo-sign-api';
// Integration access tokens are short-lived (directive §4.4.3).
export const SIGN_ACCESS_TOKEN_TTL_SECONDS = 300;

const material = (prefix: string): string => `${prefix}${randomBytes(32).toString('base64url')}`;

export const newClientId = (): string => `sgc_${randomBytes(18).toString('base64url')}`;
export const newClientSecret = (): string => material('sgs_');
export const newAccessToken = (): string => material('sgt_');

export function digest(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('base64url');
}

// Constant-time comparison of a presented secret with a stored digest.
export function secretMatches(presented: string, storedDigest: string): boolean {
  const a = Buffer.from(digest(presented), 'utf8');
  const b = Buffer.from(storedDigest, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

// Public API Phase 1 (R-2) — authorization codes (single use, 60 s) and rotating refresh
// tokens (30 days without use). Both are stored as digests only.
export const SIGN_AUTHORIZATION_CODE_TTL_SECONDS = 60;
export const SIGN_REFRESH_TOKEN_IDLE_SECONDS = 30 * 24 * 60 * 60;
export const newAuthorizationCode = (): string => material('sgz_');
export const newRefreshToken = (): string => material('sgr_');

// RFC 7636 — S256 only. A verifier is 43–128 characters of [A-Za-z0-9-._~].
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
export const isCodeChallenge = (v: unknown): v is string => typeof v === 'string' && CHALLENGE_RE.test(v);
export function pkceMatches(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== 'string' || !VERIFIER_RE.test(verifier)) return false;
  const a = Buffer.from(createHash('sha256').update(verifier, 'ascii').digest('base64url'), 'utf8');
  const b = Buffer.from(challenge, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

// Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-3 — the MCP resource and its token audience
// (RFC 8707). A token for the MCP resource is accepted only at /mcp; an API token only at
// /v1/sign/api. The resource URL is the Sign web base + /mcp.
export const SIGN_MCP_AUDIENCE = 'aramo-sign-mcp';
export const MCP_APPLICATION_KEY = 'aramo-sign-mcp';
export const DEFAULT_SIGN_PUBLIC_URL = 'https://sign.aramo.ai';
export function mcpResourceUrl(base: string | null): string {
  return `${(base ?? DEFAULT_SIGN_PUBLIC_URL).replace(/\/+$/, '')}/mcp`;
}
