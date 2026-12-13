import { createHash } from 'node:crypto';

import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  ORG_MICROSOFT_TOKEN_PATH,
  ORG_S2S_SECRET_ENV,
  signOrgServiceRequest,
  type OrgMicrosoftTokenRefusalV1,
  type OrgMicrosoftTokenRequestV1,
  type OrgMicrosoftTokenResponseV1,
} from '@aramo/org-connections';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 — Sign never holds the "Aramo"
// app credential. When it needs Graph access to a granted SharePoint site it asks org-service for
// an app-only token: POST /internal/org/microsoft/token on the private network (nginx never exposes
// /internal/), signed with aramo-org-s2s-v1 (ORG_S2S_SIGNING_SECRET). The JSON body is bound to the
// signature through the signed `body_sha256` query parameter (sha256 hex of the exact bytes sent,
// the aramo-sign-s2s-v1 precedent). The token is kept in memory only, until a minute before it
// expires; it is never logged and never stored.
//
// ORG_SERVICE_URL is org-service's private origin (default http://org-service:3005).

export const ORG_TOKEN_FETCH = 'ORG_TOKEN_FETCH';
export const ORG_TOKEN_ENV = 'ORG_TOKEN_ENV';
export const ORG_SERVICE_URL_ENV = 'ORG_SERVICE_URL';
export const ORG_SERVICE_DEFAULT_URL = 'http://org-service:3005';
/** The query parameter that binds the request body to the signature. */
export const ORG_TOKEN_BODY_DIGEST_PARAM = 'body_sha256';
const EXPIRY_SKEW_MS = 60 * 1000;
const TIMEOUT_MS = 10_000;

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Why no token: a refusal of the contract (OrgMicrosoftTokenRefusalV1) or org-service unreachable. */
export type OrgTokenFailure = OrgMicrosoftTokenRefusalV1 | 'unavailable';

export class OrgMicrosoftTokenError extends Error {
  constructor(readonly reason: OrgTokenFailure) {
    super(`org microsoft token: ${reason}`);
    this.name = 'OrgMicrosoftTokenError';
  }
}

const REFUSALS: readonly OrgMicrosoftTokenRefusalV1[] = ['not_available', 'not_connected', 'product_not_enabled'];

/** The request body, keys in sorted order so the bytes equal their canonical JSON. */
export function orgTokenRequestBody(tenant_id: string): string {
  return JSON.stringify({ product: 'sign', tenant_id } satisfies OrgMicrosoftTokenRequestV1);
}

@Injectable()
export class OrgMicrosoftTokenClient {
  private readonly fetchFn: FetchLike;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cache = new Map<string, { token: string; until: number }>();

  constructor(@Optional() @Inject(ORG_TOKEN_FETCH) fetchFn?: FetchLike, @Optional() @Inject(ORG_TOKEN_ENV) env?: NodeJS.ProcessEnv) {
    this.fetchFn = fetchFn ?? ((url, init) => fetch(url, init));
    this.env = env ?? process.env;
  }

  private baseUrl(): string {
    const raw = (this.env[ORG_SERVICE_URL_ENV] ?? '').trim();
    return (raw === '' ? ORG_SERVICE_DEFAULT_URL : raw).replace(/\/+$/, '');
  }

  /** Forget a tenant's token (Graph said 401: ask again next time). */
  invalidate(tenant_id: string): void {
    this.cache.delete(tenant_id);
  }

  /** An app-only Graph token for the tenant's granted SharePoint sites. Throws OrgMicrosoftTokenError. */
  async token(tenant_id: string, now: Date = new Date()): Promise<string> {
    const hit = this.cache.get(tenant_id);
    if (hit !== undefined && hit.until > now.getTime()) return hit.token;
    this.cache.delete(tenant_id);
    const secret = this.env[ORG_S2S_SECRET_ENV];
    if (secret === undefined || secret.length === 0) throw new OrgMicrosoftTokenError('unavailable');
    const body = orgTokenRequestBody(tenant_id);
    const digest = createHash('sha256').update(body, 'utf8').digest('hex');
    const url = `${this.baseUrl()}${ORG_MICROSOFT_TOKEN_PATH}?${ORG_TOKEN_BODY_DIGEST_PARAM}=${digest}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: 'POST',
        headers: { ...signOrgServiceRequest({ method: 'POST', url, secret, nowSec: Math.floor(now.getTime() / 1000) }), 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new OrgMicrosoftTokenError('unavailable');
    }
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    if (res.ok) {
      const t = parsed as Partial<OrgMicrosoftTokenResponseV1> | null;
      const expires = typeof t?.expires_at === 'string' ? Date.parse(t.expires_at) : NaN;
      if (typeof t?.access_token !== 'string' || t.access_token.length === 0 || !Number.isFinite(expires)) throw new OrgMicrosoftTokenError('unavailable');
      const until = expires - EXPIRY_SKEW_MS;
      if (until > now.getTime()) this.cache.set(tenant_id, { token: t.access_token, until });
      return t.access_token;
    }
    const reason = (parsed as { error?: { details?: { reason?: unknown } } } | null)?.error?.details?.reason;
    if (typeof reason === 'string' && (REFUSALS as readonly string[]).includes(reason)) throw new OrgMicrosoftTokenError(reason as OrgMicrosoftTokenRefusalV1);
    if (res.status === 503) throw new OrgMicrosoftTokenError('not_available');
    throw new OrgMicrosoftTokenError('unavailable');
  }
}
