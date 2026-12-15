import { createHash } from 'node:crypto';

import {
  ORG_MICROSOFT_CONNECTION_PATH,
  ORG_MICROSOFT_TOKEN_PATH,
  type OrgMicrosoftConnectionV1,
  type OrgMicrosoftTokenRequestV1,
  type OrgMicrosoftTokenResponseV1,
} from './microsoft-contract.js';
import { signOrgServiceRequest } from './org-s2s.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 — how a product asks org-service
// for an app-only Graph token: POST /internal/org/microsoft/token?body_sha256=<hex>, aramo-org-s2s-v2
// (Amendment A2-1: signed as caller `sign` with ORG_S2S_KEY_SIGN; the route takes no other caller).
//
// Body binding (the aramo-sign-s2s-v1 studio precedent, libs/documents-contracts
// sign-template-library.contract.ts): the S2S signature covers method, exact path, every query
// parameter and the timestamp — not the body. So the caller puts the SHA-256 (hex) of the body's
// key-sorted canonical JSON in the signed query parameter `body_sha256`, and org-service recomputes
// it over the body it received. Changing the body breaks the digest; changing the digest breaks the
// signature; replaying the whole request outside ±300 s is refused as stale. ONE helper for both
// sides (caller and server), so they cannot drift.

export const ORG_S2S_BODY_DIGEST_PARAM = 'body_sha256';

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** SHA-256 (hex) of the key-sorted canonical JSON of a request body. */
export function orgS2sBodyDigest(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

/** Builds the signed token request (sign-service's client and the Pact consumer use this). `secret` = ORG_S2S_KEY_SIGN. */
export function buildOrgMicrosoftTokenRequest(input: {
  baseUrl: string;
  tenant_id: string;
  secret: string;
  nowSec: number;
}): { url: string; method: 'POST'; headers: Record<string, string>; body: string } {
  const payload: OrgMicrosoftTokenRequestV1 = { tenant_id: input.tenant_id, product: 'sign' };
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${ORG_MICROSOFT_TOKEN_PATH}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(payload)}`;
  const signed = signOrgServiceRequest({ method: 'POST', url, caller: 'sign', secret: input.secret, nowSec: input.nowSec });
  return {
    url,
    method: 'POST',
    headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(payload),
  };
}

export function isOrgMicrosoftTokenResponseV1(v: unknown): v is OrgMicrosoftTokenResponseV1 {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    Object.keys(o).length === 2 &&
    typeof o['access_token'] === 'string' &&
    o['access_token'].length > 0 &&
    typeof o['expires_at'] === 'string' &&
    !Number.isNaN(Date.parse(o['expires_at']))
  );
}

// Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-2 — Sign reads the
// organization's Microsoft connection from org-service (never from org_integration):
// GET /internal/org/microsoft/connection?tenant_id=<uuid>, aramo-org-s2s-v2, caller `sign` only.

/** Builds the signed connection read (sign-service's client and the Pact consumer use this). `secret` = ORG_S2S_KEY_SIGN. */
export function buildOrgMicrosoftConnectionRequest(input: {
  baseUrl: string;
  tenant_id: string;
  secret: string;
  nowSec: number;
}): { url: string; method: 'GET'; headers: Record<string, string> } {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${ORG_MICROSOFT_CONNECTION_PATH}?tenant_id=${encodeURIComponent(input.tenant_id)}`;
  const signed = signOrgServiceRequest({ method: 'GET', url, caller: 'sign', secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

const CONNECTION_STATUSES = ['PENDING', 'CONNECTED', 'REVOKED'];
const CONNECTION_KEYS = ['ats_enabled', 'ms_tenant_id', 'sign_enabled', 'sites', 'status'];
const SITE_KEYS = ['display_name', 'granted', 'granted_at', 'revoked_at', 'site_id', 'site_url'];

function exactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(o).sort();
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
}

function isIsoOrNull(v: unknown): boolean {
  return v === null || (typeof v === 'string' && !Number.isNaN(Date.parse(v)));
}

/** The OrgMicrosoftConnectionV1 shape, exactly its keys (a v1 answer with anything else is malformed). */
export function isOrgMicrosoftConnectionV1(v: unknown): v is OrgMicrosoftConnectionV1 {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (!exactKeys(o, CONNECTION_KEYS)) return false;
  if (typeof o['status'] !== 'string' || !CONNECTION_STATUSES.includes(o['status'])) return false;
  if (o['ms_tenant_id'] !== null && typeof o['ms_tenant_id'] !== 'string') return false;
  if (typeof o['sign_enabled'] !== 'boolean' || typeof o['ats_enabled'] !== 'boolean') return false;
  if (!Array.isArray(o['sites'])) return false;
  return o['sites'].every((s: unknown) => {
    if (typeof s !== 'object' || s === null || Array.isArray(s)) return false;
    const x = s as Record<string, unknown>;
    return (
      exactKeys(x, SITE_KEYS) &&
      typeof x['site_id'] === 'string' &&
      typeof x['site_url'] === 'string' &&
      typeof x['display_name'] === 'string' &&
      typeof x['granted'] === 'boolean' &&
      isIsoOrNull(x['granted_at']) &&
      isIsoOrNull(x['revoked_at'])
    );
  });
}
