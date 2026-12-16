import { createHash } from 'node:crypto';

import { AramoError } from '@aramo/common';

import { commerceS2sKey, signCommerceServiceRequest, type CommerceS2sCaller } from '../s2s/commerce-s2s.js';

import { type Capability, isCapability } from './capability.js';
import type { TenantCapabilitiesReader } from './tenant-capabilities-reader.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-2 / R-3 / R-11, §3 (shapes fixed in S2) — the plan-access contracts of
// commerce-service, the only owner of the entitlement schema. Private network only (nginx never exposes
// /internal/), signed aramo-commerce-s2s-v1 with the caller's own key, the parameters in the signed query:
//
//   GET  /internal/commerce/tenants/capabilities?tenant_id=                → CommerceTenantCapabilitiesV1
//        callers ats, sign, org, documents, platform. The tenant's granted, non-revoked capabilities
//        (exactly the former in-process EntitlementRepository.getCapabilities).
//   GET  /internal/commerce/capabilities/tenants?capability=&after=&limit= → CommerceCapabilityTenantsPageV1
//        caller ats (Talent Intelligence sync / backfill, recon D-14). Every tenant holding the
//        capability, ordered by tenant_id, paged by `after` (exclusive), limit 1..1000 (default 500).
//   POST /internal/commerce/grants?body_sha256=                           → CommerceGrantOutcomeV1
//        callers org (signup), platform (provisioning) — R-11. The ungoverned grant (source SIGNUP or
//        PROVISIONING): idempotent (an active row is left as it is) and it never clears a governed revoke
//        (the CCP-A7 resurrection guard). The body is bound by body_sha256. The governed revoke stays
//        inside commerce (the CCP apply transaction, R-5); no service revokes over the wire.
//
// The caller side (CommercePlanAccessHttpClient): no cache, a 1 s timeout, never retried (R-3); an unset key,
// an unreachable commerce-service, a timeout, a non-2xx or a malformed answer raise 503
// COMMERCE_SERVICE_UNAVAILABLE — the request is refused (fail closed), never allowed.

export const COMMERCE_TENANT_CAPABILITIES_PATH = '/internal/commerce/tenants/capabilities';
export const COMMERCE_CAPABILITY_TENANTS_PATH = '/internal/commerce/capabilities/tenants';
export const COMMERCE_GRANTS_PATH = '/internal/commerce/grants';
/** R-3 — the caller's timeout. */
export const COMMERCE_PLAN_ACCESS_TIMEOUT_MS = 1_000;
export const COMMERCE_SERVICE_URL_ENV = 'COMMERCE_SERVICE_URL';
export const DEFAULT_COMMERCE_SERVICE_URL = 'http://commerce-service:3007';
export const COMMERCE_S2S_BODY_DIGEST_PARAM = 'body_sha256';
export const COMMERCE_CAPABILITY_TENANTS_DEFAULT_LIMIT = 500;
export const COMMERCE_CAPABILITY_TENANTS_MAX_LIMIT = 1_000;
/** The ungoverned grant sources a service may send (CCP-A7 D4: never evidence of payment). */
export const COMMERCE_GRANT_SOURCES = ['SIGNUP', 'PROVISIONING'] as const;
export type CommerceGrantSource = (typeof COMMERCE_GRANT_SOURCES)[number];

export const COMMERCE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CommerceTenantCapabilitiesV1 {
  tenant_id: string;
  /** Granted, non-revoked, known capabilities (sorted, unique). */
  capabilities: Capability[];
}

export interface CommerceCapabilityTenantsPageV1 {
  capability: Capability;
  /** Ascending. */
  tenant_ids: string[];
  /** The last tenant_id of this page when another page may follow; null on the last page. */
  next_after: string | null;
}

export interface CommerceGrantRequestV1 {
  tenant_id: string;
  capabilities: readonly Capability[];
  granted_source: CommerceGrantSource;
  /** The acting principal (operator or system actor); absent ⇒ null on the wire. */
  granted_by?: string | null;
}

/** The provenance outcome of an ungoverned grant (each list sorted). */
export interface CommerceGrantOutcomeV1 {
  granted: Capability[];
  already_held: Capability[];
  /** Revoked by a governed change and NOT restored (the resurrection guard). */
  withheld_revoked: Capability[];
}

/** The plan-access port every non-commerce service uses (COMMERCE_PLAN_ACCESS). */
export interface CommercePlanAccess extends TenantCapabilitiesReader {
  /** Every tenant holding `capability`, all pages, ascending. */
  listTenantIdsWithCapability(capability: Capability): Promise<string[]>;
  /** R-11 — the signup / provisioning grant. */
  grantCapabilities(request: CommerceGrantRequestV1): Promise<CommerceGrantOutcomeV1>;
}

/** The DI token of the CommercePlanAccess port. */
export const COMMERCE_PLAN_ACCESS = Symbol.for('aramo.commerce.PlanAccess');

// ── shapes ────────────────────────────────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const onlyKeys = (o: Obj, keys: readonly string[]): boolean => Object.keys(o).every((k) => keys.includes(k)) && keys.every((k) => k in o);
const isCapabilityList = (v: unknown): v is Capability[] => Array.isArray(v) && v.every((c) => isCapability(c));

export function isCommerceTenantCapabilitiesV1(v: unknown): v is CommerceTenantCapabilitiesV1 {
  return isObj(v) && onlyKeys(v, ['tenant_id', 'capabilities']) && typeof v['tenant_id'] === 'string' && isCapabilityList(v['capabilities']);
}

export function isCommerceCapabilityTenantsPageV1(v: unknown): v is CommerceCapabilityTenantsPageV1 {
  if (!isObj(v) || !onlyKeys(v, ['capability', 'tenant_ids', 'next_after'])) return false;
  const ids = v['tenant_ids'];
  const next = v['next_after'];
  return isCapability(v['capability']) && Array.isArray(ids) && ids.every((t) => typeof t === 'string' && COMMERCE_UUID_RE.test(t)) && (next === null || (typeof next === 'string' && COMMERCE_UUID_RE.test(next)));
}

export function isCommerceGrantOutcomeV1(v: unknown): v is CommerceGrantOutcomeV1 {
  return isObj(v) && onlyKeys(v, ['granted', 'already_held', 'withheld_revoked']) && isCapabilityList(v['granted']) && isCapabilityList(v['already_held']) && isCapabilityList(v['withheld_revoked']);
}

/** Server-side shape check of a grant request: the first bad field, or null. */
export function commerceGrantRequestProblem(v: unknown): string | null {
  if (!isObj(v)) return 'body';
  for (const k of Object.keys(v)) if (!['tenant_id', 'capabilities', 'granted_source', 'granted_by'].includes(k)) return k;
  if (typeof v['tenant_id'] !== 'string' || !COMMERCE_UUID_RE.test(v['tenant_id'])) return 'tenant_id';
  const caps = v['capabilities'];
  if (!Array.isArray(caps) || caps.length === 0 || !caps.every((c) => isCapability(c))) return 'capabilities';
  if (typeof v['granted_source'] !== 'string' || !(COMMERCE_GRANT_SOURCES as readonly string[]).includes(v['granted_source'])) return 'granted_source';
  const by = v['granted_by'];
  if (by !== null && (typeof by !== 'string' || by.length === 0 || by.length > 200)) return 'granted_by';
  return null;
}

// ── signing ───────────────────────────────────────────────────────────────────────────────────────

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Obj)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** The body digest a signed POST carries in its query (key order does not matter). */
export function commerceS2sBodyDigest(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

export interface CommerceSignedRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

function queryOf(query: Record<string, string | number | null | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== null && v !== undefined) p.set(k, String(v));
  return p.toString();
}

/** A signed GET (the client and the Pact consumers use this). */
export function buildCommerceGet(input: {
  baseUrl: string;
  path: string;
  query: Record<string, string | number | null | undefined>;
  caller: CommerceS2sCaller;
  secret: string;
  nowSec: number;
}): CommerceSignedRequest {
  const q = queryOf(input.query);
  const url = `${input.baseUrl.replace(/\/+$/, '')}${input.path}${q.length > 0 ? `?${q}` : ''}`;
  const signed = signCommerceServiceRequest({ method: 'GET', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'GET', headers: { ...signed, accept: 'application/json' } };
}

/** A signed POST, the body bound by body_sha256. */
export function buildCommercePost(input: { baseUrl: string; path: string; body: object; caller: CommerceS2sCaller; secret: string; nowSec: number }): CommerceSignedRequest {
  const url = `${input.baseUrl.replace(/\/+$/, '')}${input.path}?${COMMERCE_S2S_BODY_DIGEST_PARAM}=${commerceS2sBodyDigest(input.body)}`;
  const signed = signCommerceServiceRequest({ method: 'POST', url, caller: input.caller, secret: input.secret, nowSec: input.nowSec });
  return { url, method: 'POST', headers: { ...signed, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(input.body) };
}

// ── the caller ────────────────────────────────────────────────────────────────────────────────────

export type CommerceFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface CommercePlanAccessClientOptions {
  /** The calling service's commerce identity; unset ⇒ every call fails closed (not_configured). */
  caller?: CommerceS2sCaller;
  fetchFn?: CommerceFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Told why a call was refused (never a key). */
  onFailure?: (reason: string) => void;
}

/** commerce-service could not answer: 503 COMMERCE_SERVICE_UNAVAILABLE (fail closed). */
export function commerceUnavailable(reason: string, requestId = 'unknown'): AramoError {
  return new AramoError('COMMERCE_SERVICE_UNAVAILABLE', 'The plan could not be read; try again shortly.', 503, { requestId, details: { reason } });
}

/** The CommercePlanAccess of every service except commerce-service: one signed call per check. */
export class CommercePlanAccessHttpClient implements CommercePlanAccess {
  private readonly fetchFn: CommerceFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: CommercePlanAccessClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? COMMERCE_PLAN_ACCESS_TIMEOUT_MS;
  }

  async getCapabilities(tenantId: string): Promise<Set<Capability>> {
    const body = await this.call((caller, secret, baseUrl, nowSec) =>
      buildCommerceGet({ baseUrl, path: COMMERCE_TENANT_CAPABILITIES_PATH, query: { tenant_id: tenantId }, caller, secret, nowSec }),
    );
    if (!isCommerceTenantCapabilitiesV1(body) || body.tenant_id !== tenantId) throw this.fail('commerce_malformed');
    return new Set(body.capabilities);
  }

  async listTenantIdsWithCapability(capability: Capability): Promise<string[]> {
    const out: string[] = [];
    let after: string | null = null;
    for (;;) {
      const cursor: string | null = after;
      const body = await this.call((caller, secret, baseUrl, nowSec) =>
        buildCommerceGet({ baseUrl, path: COMMERCE_CAPABILITY_TENANTS_PATH, query: { capability, after: cursor, limit: COMMERCE_CAPABILITY_TENANTS_MAX_LIMIT }, caller, secret, nowSec }),
      );
      if (!isCommerceCapabilityTenantsPageV1(body) || body.capability !== capability) throw this.fail('commerce_malformed');
      out.push(...body.tenant_ids);
      if (body.next_after === null) return out;
      if (cursor !== null && body.next_after <= cursor) throw this.fail('commerce_malformed');
      after = body.next_after;
    }
  }

  async grantCapabilities(request: CommerceGrantRequestV1): Promise<CommerceGrantOutcomeV1> {
    // Mirrors the repository: an empty grant is a no-op, never a round trip.
    if (request.capabilities.length === 0) return { granted: [], already_held: [], withheld_revoked: [] };
    const wire = {
      tenant_id: request.tenant_id,
      capabilities: [...request.capabilities],
      granted_source: request.granted_source,
      granted_by: request.granted_by ?? null,
    };
    const body = await this.call((caller, secret, baseUrl, nowSec) => buildCommercePost({ baseUrl, path: COMMERCE_GRANTS_PATH, body: wire, caller, secret, nowSec }));
    if (!isCommerceGrantOutcomeV1(body)) throw this.fail('commerce_malformed');
    return body;
  }

  private async call(build: (caller: CommerceS2sCaller, secret: string, baseUrl: string, nowSec: number) => CommerceSignedRequest): Promise<unknown> {
    const caller = this.options.caller;
    const secret = caller === undefined ? undefined : commerceS2sKey(caller, this.env);
    if (caller === undefined || secret === undefined) throw this.fail('not_configured');
    const req = build(caller, secret, this.env[COMMERCE_SERVICE_URL_ENV] ?? DEFAULT_COMMERCE_SERVICE_URL, Math.floor(Date.now() / 1000));
    let res: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      res = await this.fetchFn(req.url, { method: req.method, headers: req.headers, ...(req.body === undefined ? {} : { body: req.body }), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      throw this.fail(e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'timeout' : 'commerce_unreachable');
    }
    if (!res.ok) throw this.fail(`status_${String(res.status)}`);
    try {
      return await res.json();
    } catch {
      throw this.fail('commerce_malformed');
    }
  }

  private fail(reason: string): AramoError {
    this.options.onFailure?.(reason);
    return commerceUnavailable(reason);
  }
}
