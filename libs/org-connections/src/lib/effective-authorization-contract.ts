import { ORG_S2S_BODY_DIGEST_PARAM, orgS2sBodyDigest } from './microsoft-token-request.js';
import { orgS2sKey, signOrgServiceRequest, type OrgS2sProductCaller } from './org-s2s.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 (D-1 (a), D-4, D-6) — the one
// authorization endpoint. Every service other than org-service asks org-service for a principal's
// effective scopes on every request, instead of reading the identity schema itself:
//
//   POST /internal/org/authorization/effective?body_sha256=<hex>      aramo-org-s2s-v2
//        callers: ats, auth, documents, platform, sign (ORG_S2S_ROUTE_CALLERS)
//        body   OrgEffectiveAuthorizationRequestV1 — the EffectiveAuthorizationResolver input
//               (libs/auth effective-authorization-resolver.port.ts)
//        200    OrgEffectiveAuthorizationResponseV1 — the port result:
//               { status: 'ok', scopes } | { status: 'stale' } | { status: 'unresolvable' }
//
// org-service runs exactly the resolver it runs in-process (version check, RBAC union with the Sign
// custom roles, the consumer scope policy, the live entitlement read for consumer `sign`) with its
// versioned scope cache. The body is bound by the signed body_sha256 (the audit-event precedent).
//
// The caller side (OrgEffectiveAuthorizationHttpClient below):
//   - no caching: every request asks (HF-AUTH-1 immediate revocation is unchanged);
//   - the portal consumer never leaves the service: its fixed scopes are the app's configured
//     portalScopes, version pinned to 1 (the resolver's portal branch reads nothing from identity);
//   - a 1 s timeout (D-6), a transport error, a non-2xx answer, a malformed answer or an unset key
//     all yield `unresolvable` — the JWT guard then fails closed (401 authz_unresolvable), as today.
//
// `token_authz_version: null` (typed divergence D7B-S1-DV-1) — "no token, resolve at the current
// version". Only sign-service's delegated-grant refresh (user-grant-token.service.ts) needs it: it holds a
// stored grant, not an access token. org-service accepts null from caller `sign` only.

export const ORG_EFFECTIVE_AUTHORIZATION_PATH = '/internal/org/authorization/effective';
/** D-6 — the caller's timeout; on expiry the request is `unresolvable` (fail closed). */
export const ORG_EFFECTIVE_AUTHORIZATION_TIMEOUT_MS = 1_000;
/** The organization service base URL (private network). */
export const ORG_SERVICE_URL_ENV = 'ORG_SERVICE_URL';
export const DEFAULT_ORG_SERVICE_URL = 'http://org-service:3005';

/** The consumers org-service resolves for. `portal` is resolved by the caller and never sent. */
export const ORG_AUTHORIZATION_CONSUMER_TYPES = ['recruiter', 'ingestion', 'platform', 'sign', 'org'] as const;
export type OrgAuthorizationConsumerType = (typeof ORG_AUTHORIZATION_CONSUMER_TYPES)[number];
export const ORG_AUTHORIZATION_ACTOR_KINDS = ['system', 'service_account', 'user'] as const;
export type OrgAuthorizationActorKind = (typeof ORG_AUTHORIZATION_ACTOR_KINDS)[number];

export interface OrgEffectiveAuthorizationRequestV1 {
  tenant_id: string;
  principal_id: string;
  consumer_type: OrgAuthorizationConsumerType;
  actor_kind: OrgAuthorizationActorKind;
  site_id?: string;
  /** The authorization revision the token was minted at; null = no token (caller `sign` only). */
  token_authz_version: number | null;
}

export type OrgEffectiveAuthorizationResponseV1 =
  // COMMERCE-OWNER-1 R-4 — `capabilities` (optional, consumer `sign` only): the tenant's plan capabilities
  // org-service read from commerce for the esign namespace check, so sign-service's plan guard makes no
  // second read on the same request. Omitted when that read failed (the guard then reads itself).
  | { status: 'ok'; scopes: string[]; capabilities?: string[] }
  | { status: 'stale' }
  | { status: 'unresolvable' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_KEYS = new Set(['tenant_id', 'principal_id', 'consumer_type', 'actor_kind', 'site_id', 'token_authz_version']);

/** Builds the signed authorization request, the body bound by body_sha256 (the client and the Pact consumers use this). */
export function buildOrgEffectiveAuthorizationRequest(input: {
  baseUrl: string;
  request: OrgEffectiveAuthorizationRequestV1;
  caller: OrgS2sProductCaller;
  secret: string;
  nowSec: number;
}): { url: string; method: 'POST'; headers: Record<string, string>; body: string } {
  const base = input.baseUrl.replace(/\/+$/, '');
  const url = `${base}${ORG_EFFECTIVE_AUTHORIZATION_PATH}?${ORG_S2S_BODY_DIGEST_PARAM}=${orgS2sBodyDigest(input.request)}`;
  const signed = signOrgServiceRequest({ method: 'POST', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return {
    url,
    method: 'POST',
    headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(input.request),
  };
}

/** Server-side shape check of an authorization request: the first bad field, or null. */
export function orgEffectiveAuthorizationRequestProblem(v: unknown): string | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'body';
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!REQUEST_KEYS.has(k)) return k;
  if (typeof o['tenant_id'] !== 'string' || !UUID.test(o['tenant_id'])) return 'tenant_id';
  if (typeof o['principal_id'] !== 'string' || !UUID.test(o['principal_id'])) return 'principal_id';
  if (typeof o['consumer_type'] !== 'string' || !(ORG_AUTHORIZATION_CONSUMER_TYPES as readonly string[]).includes(o['consumer_type'])) {
    return 'consumer_type';
  }
  if (typeof o['actor_kind'] !== 'string' || !(ORG_AUTHORIZATION_ACTOR_KINDS as readonly string[]).includes(o['actor_kind'])) return 'actor_kind';
  if (o['site_id'] !== undefined && (typeof o['site_id'] !== 'string' || !UUID.test(o['site_id']))) return 'site_id';
  const version = o['token_authz_version'];
  if (version !== null && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0)) return 'token_authz_version';
  return null;
}

/** The response shape, exactly its keys. */
export function isOrgEffectiveAuthorizationResponseV1(v: unknown): v is OrgEffectiveAuthorizationResponseV1 {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  if (o['status'] === 'ok') {
    const strings = (x: unknown): boolean => Array.isArray(x) && x.every((s) => typeof s === 'string');
    if (!strings(o['scopes'])) return false;
    if (keys.length === 2) return keys[0] === 'scopes' && keys[1] === 'status';
    return keys.length === 3 && keys[0] === 'capabilities' && keys[1] === 'scopes' && keys[2] === 'status' && strings(o['capabilities']);
  }
  return keys.length === 1 && (o['status'] === 'stale' || o['status'] === 'unresolvable');
}

// ── the caller ────────────────────────────────────────────────────────────────────────────────────

/** The libs/auth EffectiveAuthorizationInput, structurally (org-connections takes no @aramo/auth edge). */
export interface OrgEffectiveAuthorizationInput {
  tenant_id: string;
  principal_id: string;
  consumer_type: string;
  actor_kind: string;
  site_id?: string;
  token_authz_version: number;
}

export type OrgEffectiveAuthorizationFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface OrgEffectiveAuthorizationClientOptions {
  /** The calling service's org S2S identity (its key signs every request). */
  caller: OrgS2sProductCaller;
  /** The app's fixed portal session scopes (the resolver's portal branch; never sent to org-service). */
  portalScopes: readonly string[];
  fetchFn?: OrgEffectiveAuthorizationFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Told why a request was refused (never a key or a token). */
  onFailure?: (reason: string) => void;
}

const UNRESOLVABLE: OrgEffectiveAuthorizationResponseV1 = { status: 'unresolvable' };

/**
 * The EffectiveAuthorizationResolver (libs/auth port) of every service except org-service: each
 * resolution is one signed call to org-service. Never caches; fails closed.
 */
export class OrgEffectiveAuthorizationHttpClient {
  private readonly fetchFn: OrgEffectiveAuthorizationFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: OrgEffectiveAuthorizationClientOptions) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? ORG_EFFECTIVE_AUTHORIZATION_TIMEOUT_MS;
  }

  async resolve(input: OrgEffectiveAuthorizationInput): Promise<OrgEffectiveAuthorizationResponseV1> {
    // Portal: the fixed authorization set, version pinned to 1 — the same answer the in-process
    // resolver gave, without a call (it reads nothing from identity).
    if (input.consumer_type === 'portal') {
      if (input.token_authz_version !== 1) return { status: 'stale' };
      return { status: 'ok', scopes: [...this.options.portalScopes] };
    }
    return this.call(input, input.token_authz_version);
  }

  /**
   * The principal's effective scopes at the CURRENT authorization version, for a caller that holds
   * no token (sign-service's delegated-grant refresh). `stale` cannot occur; failure is `unresolvable`.
   */
  async resolveCurrent(input: Omit<OrgEffectiveAuthorizationInput, 'token_authz_version'>): Promise<OrgEffectiveAuthorizationResponseV1> {
    if (input.consumer_type === 'portal') return UNRESOLVABLE;
    return this.call(input, null);
  }

  private async call(input: Omit<OrgEffectiveAuthorizationInput, 'token_authz_version'>, version: number | null): Promise<OrgEffectiveAuthorizationResponseV1> {
    const request = {
      tenant_id: input.tenant_id,
      principal_id: input.principal_id,
      consumer_type: input.consumer_type,
      actor_kind: input.actor_kind,
      ...(input.site_id !== undefined ? { site_id: input.site_id } : {}),
      token_authz_version: version,
    } as OrgEffectiveAuthorizationRequestV1;
    // A request org-service would refuse is not sent (the answer could only be unresolvable).
    if (orgEffectiveAuthorizationRequestProblem(request) !== null) return this.fail('invalid_request');
    const secret = orgS2sKey(this.options.caller, this.env);
    if (secret === undefined) return this.fail('not_configured');
    const req = buildOrgEffectiveAuthorizationRequest({
      baseUrl: this.env[ORG_SERVICE_URL_ENV] ?? DEFAULT_ORG_SERVICE_URL,
      request,
      caller: this.options.caller,
      secret,
      nowSec: Math.floor(Date.now() / 1000),
    });
    let body: unknown;
    try {
      const res = await this.fetchFn(req.url, { method: req.method, headers: req.headers, body: req.body, signal: AbortSignal.timeout(this.timeoutMs) });
      if (!res.ok) return this.fail(`status_${String(res.status)}`);
      body = await res.json();
    } catch (e) {
      return this.fail(e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'org_unreachable');
    }
    if (!isOrgEffectiveAuthorizationResponseV1(body)) return this.fail('org_malformed');
    if (body.status !== 'ok') return { status: body.status };
    // R-4: the plan capabilities ride along for consumer `sign` only; anything else is dropped.
    return body.capabilities !== undefined && input.consumer_type === 'sign'
      ? { status: 'ok', scopes: [...body.scopes], capabilities: [...body.capabilities] }
      : { status: 'ok', scopes: [...body.scopes] };
  }

  private fail(reason: string): OrgEffectiveAuthorizationResponseV1 {
    this.options.onFailure?.(reason);
    return UNRESOLVABLE;
  }
}
