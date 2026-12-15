import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  buildOrgMicrosoftTokenRequest,
  isOrgMicrosoftTokenResponseV1,
  orgS2sKey,
  type OrgMicrosoftTokenRefusalV1,
} from '@aramo/org-connections';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 — Sign never holds the "Aramo"
// app credential. When it needs Graph access to a granted SharePoint site it asks org-service for
// an app-only token: POST /internal/org/microsoft/token on the private network (nginx never exposes
// /internal/), signed with aramo-org-s2s-v2 as caller `sign` with ORG_S2S_KEY_SIGN (Phase 3 Amendment
// A2-1: the token route takes no other caller). The JSON body is bound to the
// signature through the signed `body_sha256` query parameter (sha256 hex of its key-sorted canonical
// JSON, the aramo-sign-s2s-v1 precedent). The request is built by the ONE helper org-service verifies
// with (@aramo/org-connections buildOrgMicrosoftTokenRequest), so the two sides cannot drift. The
// token is kept in memory only, until a minute before it expires; it is never logged or stored.
//
// ORG_SERVICE_URL is org-service's private origin (default http://org-service:3005).

export const ORG_TOKEN_FETCH = 'ORG_TOKEN_FETCH';
export const ORG_TOKEN_ENV = 'ORG_TOKEN_ENV';
export const ORG_SERVICE_URL_ENV = 'ORG_SERVICE_URL';
export const ORG_SERVICE_DEFAULT_URL = 'http://org-service:3005';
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
    const secret = orgS2sKey('sign', this.env);
    if (secret === undefined) throw new OrgMicrosoftTokenError('unavailable');
    const req = buildOrgMicrosoftTokenRequest({ baseUrl: this.baseUrl(), tenant_id, secret, nowSec: Math.floor(now.getTime() / 1000) });
    let res: Response;
    try {
      res = await this.fetchFn(req.url, { method: req.method, headers: req.headers, body: req.body, signal: AbortSignal.timeout(TIMEOUT_MS) });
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
      if (!isOrgMicrosoftTokenResponseV1(parsed)) throw new OrgMicrosoftTokenError('unavailable');
      const t = parsed;
      const until = Date.parse(t.expires_at) - EXPIRY_SKEW_MS;
      if (until > now.getTime()) this.cache.set(tenant_id, { token: t.access_token, until });
      return t.access_token;
    }
    const reason = (parsed as { error?: { details?: { reason?: unknown } } } | null)?.error?.details?.reason;
    if (typeof reason === 'string' && (REFUSALS as readonly string[]).includes(reason)) throw new OrgMicrosoftTokenError(reason as OrgMicrosoftTokenRefusalV1);
    // Anything else (org-service or Microsoft unreachable, a refused signature) is transient here.
    throw new OrgMicrosoftTokenError('unavailable');
  }
}
