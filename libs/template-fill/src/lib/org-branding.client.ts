import { Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  DEFAULT_ORG_SERVICE_URL,
  ORG_SERVICE_URL_ENV,
  buildOrgTenantBrandingRequest,
  isOrgTenantBrandingV1,
  orgS2sKey,
  type OrgS2sProductCaller,
  type OrgTenantBrandingV1,
} from '@aramo/org-connections';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 — the ONE client of
// org-service's organization-branding contract (GET /internal/org/tenants/branding, aramo-org-s2s-v2),
// used by ats-service (the RTR organization name, organization.* values and letterhead name),
// sign-service (its own template fill-in) and documents-service (the tenant logo captured at template
// authoring, and its previews' organization name). No identity table is read here or by any caller.
//
// Phase 3 Amendment A2-1 (LOCKED) — each service constructs the client with ITS caller id
// ('ats' | 'sign' | 'documents'); the request is signed with that caller's own key
// (ORG_S2S_KEY_ATS / ORG_S2S_KEY_SIGN / ORG_S2S_KEY_DOCUMENTS) and names it in x-aramo-org-s2s-caller.
//
// Fails CLOSED: an unconfigured key, an unreachable org-service, a non-2xx other than 404 or a
// malformed body ⇒ 503 ORG_SERVICE_UNAVAILABLE (the code that already exists). 404 (tenant unknown)
// ⇒ null — exactly what the in-process read returned before A1 for an unknown tenant.

// D-7(b) R-1 — one definition of the org-service URL setting (@aramo/org-connections).
export { ORG_SERVICE_URL_ENV, DEFAULT_ORG_SERVICE_URL };
// The Nest injection token a service binds its OrgBrandingReader under (a test overrides it).
export const ORG_BRANDING_READER = 'ORG_BRANDING_READER';
const TIMEOUT_MS = 5_000;

/** The organization-branding read a template fill-in uses (the contract, or a test fake). */
export interface OrgBrandingReader {
  read(tenant_id: string, requestId?: string): Promise<OrgTenantBrandingV1 | null>;
}

export type OrgBrandingFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class OrgBrandingHttpClient implements OrgBrandingReader {
  private readonly logger = new Logger(OrgBrandingHttpClient.name);

  constructor(
    private readonly caller: OrgS2sProductCaller,
    private readonly fetchFn: OrgBrandingFetch = (url, init) => fetch(url, init),
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async read(tenant_id: string, requestId = 'unknown'): Promise<OrgTenantBrandingV1 | null> {
    const secret = orgS2sKey(this.caller, this.env);
    if (secret === undefined) throw unavailable('not_configured', requestId);
    const baseUrl = this.env[ORG_SERVICE_URL_ENV] ?? DEFAULT_ORG_SERVICE_URL;
    const req = buildOrgTenantBrandingRequest({ baseUrl, tenant_id, caller: this.caller, secret, nowSec: Math.floor(Date.now() / 1000) });
    let status: number;
    let body: unknown;
    try {
      const res = await this.fetchFn(req.url, { method: req.method, headers: req.headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
      status = res.status;
      if (status === 404) return null;
      if (!res.ok) throw new Error(`status ${status}`);
      body = await res.json();
    } catch (e) {
      this.logger.warn(`organization branding read failed (fail closed): ${e instanceof Error ? e.message : 'error'}`);
      throw unavailable('org_unreachable', requestId);
    }
    if (!isOrgTenantBrandingV1(body) || body.tenant_id !== tenant_id) throw unavailable('org_malformed', requestId);
    return body;
  }
}

function unavailable(reason: string, requestId: string): AramoError {
  return new AramoError('ORG_SERVICE_UNAVAILABLE', 'The organization details could not be read. Try again in a moment.', 503, {
    requestId,
    details: { reason },
  });
}

/**
 * Memoizes one tenant's branding for the duration of a single fill-in (one read per document,
 * whichever values and letterhead need it).
 */
export function memoizedBranding(reader: OrgBrandingReader, tenant_id: string, requestId: string): () => Promise<OrgTenantBrandingV1 | null> {
  let p: Promise<OrgTenantBrandingV1 | null> | undefined;
  return () => {
    if (p === undefined) p = reader.read(tenant_id, requestId);
    return p;
  };
}
