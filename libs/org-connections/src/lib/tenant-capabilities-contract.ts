import { buildOrgDirectoryGet, type OrgSignedGet } from './identity-directory-contract.js';
import { orgS2sKey } from './org-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-3 + D-4 — PO ruling 2026-12-15 (replaces typed
// divergence SU-DV-1). An Aramo Sign API / MCP token has no user, so the R-1 per-request resolver does not fit its
// plan check; the tenant's granted capabilities come from org-service instead of sign-service reading the
// entitlement store in-process:
//
//   GET /internal/org/tenants/capabilities?tenant_id=   caller sign only   → OrgTenantCapabilitiesV1
//
// Semantics are exactly the former read (EntitlementRepository.getCapabilities): the tenant's entitlement rows
// with revoked_at null, the known capabilities only. The answer is `{ tenant_id, capabilities }` (sorted, unique)
// and nothing else. Signed aramo-org-s2s-v2 with sign-service's own key (ORG_S2S_KEY_SIGN), the tenant_id in the
// signed query. Never cached; the client fails closed: an unconfigured key, an unreachable org-service, a timeout,
// a non-2xx or a malformed answer (or one for another tenant) raises — the Sign API call is refused.

export const ORG_TENANT_CAPABILITIES_PATH = '/internal/org/tenants/capabilities';
/** The DI token sign-service binds to its OrgTenantCapabilitiesReader. */
export const ORG_TENANT_CAPABILITIES = 'ORG_TENANT_CAPABILITIES';
const TIMEOUT_MS = 5_000;
const DEFAULT_URL = 'http://org-service:3005';
const URL_ENV = 'ORG_SERVICE_URL';
const CAPABILITY_RE = /^[a-z][a-z0-9_]{0,63}$/;

export interface OrgTenantCapabilitiesV1 {
  tenant_id: string;
  /** The tenant's granted, non-revoked capabilities (sorted, unique). */
  capabilities: string[];
}

export interface OrgTenantCapabilitiesReader {
  /** The tenant's granted capabilities. Throws (fail closed) when org-service cannot answer. */
  capabilities(tenant_id: string, requestId?: string): Promise<ReadonlySet<string>>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export function isOrgTenantCapabilitiesV1(v: unknown): v is OrgTenantCapabilitiesV1 {
  if (!isObj(v) || Object.keys(v).some((k) => k !== 'tenant_id' && k !== 'capabilities')) return false;
  const caps = v['capabilities'];
  return typeof v['tenant_id'] === 'string' && Array.isArray(caps) && caps.every((c) => typeof c === 'string' && CAPABILITY_RE.test(c));
}

/** The signed request (caller sign; `secret` = ORG_S2S_KEY_SIGN). */
export function buildOrgTenantCapabilitiesRequest(input: { baseUrl: string; tenant_id: string; secret: string; nowSec: number }): OrgSignedGet {
  return buildOrgDirectoryGet({ baseUrl: input.baseUrl, path: ORG_TENANT_CAPABILITIES_PATH, query: { tenant_id: input.tenant_id }, caller: 'sign', secret: input.secret, nowSec: input.nowSec });
}

export type OrgTenantCapabilitiesFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface OrgTenantCapabilitiesClientOptions {
  fetchFn?: OrgTenantCapabilitiesFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** The caller's own error for a failed read (sign-service: 503 ORG_SERVICE_UNAVAILABLE). */
  unavailable?: (reason: string, requestId: string) => Error;
  onFailure?: (reason: string) => void;
}

/** org-service could not answer (fail closed). */
export class OrgTenantCapabilitiesUnavailableError extends Error {
  readonly code = 'ORG_SERVICE_UNAVAILABLE';
  readonly statusCode = 503;
  constructor(readonly reason: string) {
    super(`The organization's plan could not be read (${reason}).`);
    this.name = 'OrgTenantCapabilitiesUnavailableError';
  }
}

/** sign-service's client: one signed call per check. Never retried, never cached. */
export class OrgTenantCapabilitiesHttpClient implements OrgTenantCapabilitiesReader {
  private readonly fetchFn: OrgTenantCapabilitiesFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: OrgTenantCapabilitiesClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  }

  async capabilities(tenant_id: string, requestId = 'unknown'): Promise<ReadonlySet<string>> {
    const secret = orgS2sKey('sign', this.env);
    if (secret === undefined) throw this.fail('not_configured', requestId);
    const req = buildOrgTenantCapabilitiesRequest({ baseUrl: this.env[URL_ENV] ?? DEFAULT_URL, tenant_id, secret, nowSec: Math.floor(Date.now() / 1000) });
    let res: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      res = await this.fetchFn(req.url, { method: 'GET', headers: req.headers, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      throw this.fail(e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'org_unreachable', requestId);
    }
    if (!res.ok) throw this.fail(`status_${String(res.status)}`, requestId);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw this.fail('org_malformed', requestId);
    }
    if (!isOrgTenantCapabilitiesV1(body) || body.tenant_id !== tenant_id) throw this.fail('org_malformed', requestId);
    return new Set(body.capabilities);
  }

  private fail(reason: string, requestId: string): Error {
    this.options.onFailure?.(reason);
    return this.options.unavailable?.(reason, requestId) ?? new OrgTenantCapabilitiesUnavailableError(reason);
  }
}
