import { AramoError } from '@aramo/common';

import type { BillableProductKey } from '../billing/billable-products.js';
import { commerceS2sKey, type CommerceS2sCaller } from '../s2s/commerce-s2s.js';
import {
  buildCommerceGet,
  buildCommercePost,
  COMMERCE_PLAN_ACCESS_TIMEOUT_MS,
  COMMERCE_SERVICE_URL_ENV,
  commerceUnavailable,
  DEFAULT_COMMERCE_SERVICE_URL,
  type CommerceFetch,
  type CommerceSignedRequest,
} from '../plan-access/plan-access-contract.js';
import type { LegalDocumentVersion } from '../legal/legal-documents.js';

import type {
  AccountView,
  AllowanceReadResult,
  BillingRegionView,
  CapacityReserveResult,
  EnsureFreeResult,
  PersonalSignupMode,
  ReserveResult,
  SignTemplateEntitlement,
} from './subscription-views.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S3 — the subscription read contracts (R-2, R-9, R-10, D-4). Each port has
// exactly the signature of the libs/subscription service it replaces, so a consumer changes only its injection:
//
//   GET  /internal/commerce/accounts?tenant_id&product_key&allowance_key[&at]   AccountView        sign, platform
//        (the 7 Sign plan gates read the account: custom roles, SMS, WhatsApp, correction, public API, SharePoint
//        through the plan-feature reader; payments and branding directly; platform-admin's Sign console)
//   GET  /internal/commerce/sign/template-plan?tenant_id[&at]                    SignTemplateEntitlement   sign
//   POST /internal/commerce/personal/free-subscription                         EnsureFreeResult   sign
//   GET  /internal/commerce/allowances/status?tenant_id&product_key&allowance_key[&at]   AllowanceReadResult
//        sign, ats (the ATS allowance fallback)
//   POST /internal/commerce/allowances/{reserve|consume|release}                (R-9; idempotent on send_key)   sign
//   GET  /internal/commerce/allowances/stale?tenant_id&product_key&allowance_key[&at]   { send_keys }   sign
//        (resolveStale's callback stays in the caller: the client lists, asks, then consumes or releases)
//   POST /internal/commerce/capacity/{reserve|release}                          (R-9; idempotent on ref)   sign
//   GET  /internal/commerce/tenants/seat-limit?tenant_id&product_key[&at]     { seat_limit }      org (R-10)
//   POST /internal/commerce/legal-acceptances                                  (SIGNUP / CHECKOUT)  org, sign (D-4)
//   POST /internal/commerce/legal-acceptances/accepted                         (a read; keys in the body)   sign
//   POST /internal/commerce/legal-acceptances/in-app                           { result }          sign
//   POST /internal/commerce/legal-notices/in-service                           (SHOWN / ACKNOWLEDGED)   sign
//   POST /internal/commerce/legal-notices/acknowledged                         (a read; notices in the body)   sign
//   GET  /internal/commerce/billing-regions?country                            { region }          org
//
// Wire: JSON with every Date tagged as { "$date": "<ISO-8601>" } (encodeCommerceWire / decodeCommerceWire), so a
// view keeps its exact type on both sides. A POST body is bound to the signature by body_sha256 over the ENCODED
// body. Caller side: no cache, 1 s, never retried, fail closed (503 COMMERCE_SERVICE_UNAVAILABLE), as plan access.

export const COMMERCE_ACCOUNTS_PATH = '/internal/commerce/accounts';
export const COMMERCE_BILLING_EVENTS_PATH = '/internal/commerce/accounts/billing-events';
export const COMMERCE_TEMPLATE_PLAN_PATH = '/internal/commerce/sign/template-plan';
export const COMMERCE_FREE_PERSONAL_PATH = '/internal/commerce/personal/free-subscription';
export const COMMERCE_ALLOWANCE_STATUS_PATH = '/internal/commerce/allowances/status';
export const COMMERCE_ALLOWANCE_RESERVE_PATH = '/internal/commerce/allowances/reserve';
export const COMMERCE_ALLOWANCE_CONSUME_PATH = '/internal/commerce/allowances/consume';
export const COMMERCE_ALLOWANCE_RELEASE_PATH = '/internal/commerce/allowances/release';
export const COMMERCE_ALLOWANCE_STALE_PATH = '/internal/commerce/allowances/stale';
export const COMMERCE_CAPACITY_RESERVE_PATH = '/internal/commerce/capacity/reserve';
export const COMMERCE_CAPACITY_RELEASE_PATH = '/internal/commerce/capacity/release';
export const COMMERCE_SEAT_LIMIT_PATH = '/internal/commerce/tenants/seat-limit';
export const COMMERCE_LEGAL_ACCEPTANCES_PATH = '/internal/commerce/legal-acceptances';
export const COMMERCE_LEGAL_ACCEPTED_PATH = '/internal/commerce/legal-acceptances/accepted';
export const COMMERCE_LEGAL_IN_APP_PATH = '/internal/commerce/legal-acceptances/in-app';
export const COMMERCE_LEGAL_NOTICE_EVENT_PATH = '/internal/commerce/legal-notices/in-service';
export const COMMERCE_LEGAL_NOTICES_ACKNOWLEDGED_PATH = '/internal/commerce/legal-notices/acknowledged';
export const COMMERCE_BILLING_REGIONS_PATH = '/internal/commerce/billing-regions';

// ── the wire codec ──────────────────────────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/**
 * JSON-safe copy: every Date becomes { $date: ISO }; undefined object fields are dropped. S4c (the console contracts):
 * a bigint becomes { $bigint: "<decimal>" } and a byte buffer { $bytes: "<base64>" } (the CCP rows carry BigInt
 * amounts and the review screenshot carries its bytes).
 */
export function encodeCommerceWire(v: unknown): unknown {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new Error('commerce wire: invalid Date');
    return { $date: v.toISOString() };
  }
  if (typeof v === 'bigint') return { $bigint: v.toString() };
  if (v instanceof Uint8Array) return { $bytes: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') };
  if (Array.isArray(v)) return v.map((x) => encodeCommerceWire(x));
  if (isObj(v)) {
    const out: Obj = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = encodeCommerceWire(x);
    return out;
  }
  return v;
}

const BIGINT = /^-?[0-9]{1,40}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The inverse of encodeCommerceWire. A malformed { $date } / { $bigint } / { $bytes } throws (the caller fails closed). */
export function decodeCommerceWire(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => decodeCommerceWire(x));
  if (isObj(v)) {
    const keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === '$date') {
      const s = v['$date'];
      if (typeof s !== 'string' || !ISO.test(s) || Number.isNaN(Date.parse(s))) throw new Error('commerce wire: malformed $date');
      return new Date(s);
    }
    if (keys.length === 1 && keys[0] === '$bigint') {
      const s = v['$bigint'];
      if (typeof s !== 'string' || !BIGINT.test(s)) throw new Error('commerce wire: malformed $bigint');
      return BigInt(s);
    }
    if (keys.length === 1 && keys[0] === '$bytes') {
      const s = v['$bytes'];
      if (typeof s !== 'string' || s.length % 4 !== 0 || !BASE64.test(s)) throw new Error('commerce wire: malformed $bytes');
      return Buffer.from(s, 'base64');
    }
    const out: Obj = {};
    for (const [k, x] of Object.entries(v)) out[k] = decodeCommerceWire(x);
    return out;
  }
  return v;
}

// ── the ports (each the exact signature of the libs/subscription service it replaces) ─────────────

/** One billing-provider event as the operator's read-only account view shows it (newest first). */
export interface CommerceBillingEvent {
  event_type: string;
  outcome: string;
  detail: string | null;
  event_created_at: Date;
  received_at: Date;
}

export interface CommerceAccounts {
  account(tenant_id: string, product_key: BillableProductKey, allowance_key: string, at?: Date): Promise<AccountView>;
  recentBillingEvents(tenant_id: string, limit?: number): Promise<CommerceBillingEvent[]>;
}
export interface CommerceTemplatePlans {
  of(tenant_id: string, at?: Date): Promise<SignTemplateEntitlement>;
}
export interface CommerceFreePersonal {
  ensure(input: { tenant_id: string; product_key: BillableProductKey; tenant_kind: string; tenant_status: string; mode: PersonalSignupMode; at?: Date }): Promise<EnsureFreeResult>;
}
export interface CommerceAllowances {
  getStatus(tenant_id: string, product_key: BillableProductKey, allowance_key: string, at?: Date): Promise<AllowanceReadResult>;
  reserve(input: { tenant_id: string; product_key: BillableProductKey; allowance_key: string; send_key: string; at?: Date; ttl_ms?: number }): Promise<ReserveResult>;
  consume(input: { tenant_id: string; product_key: BillableProductKey; allowance_key: string; send_key: string; usage_event_type: string; at?: Date }): Promise<'CONSUMED' | 'ALREADY' | 'MISSING'>;
  release(input: { tenant_id: string; product_key: BillableProductKey; allowance_key: string; send_key: string; at?: Date }): Promise<boolean>;
  resolveStale(input: {
    tenant_id: string;
    product_key: BillableProductKey;
    allowance_key: string;
    usage_event_type: string;
    outcome: (send_key: string) => Promise<'ACCEPTED' | 'NOT_ACCEPTED' | 'UNKNOWN'>;
    at?: Date;
  }): Promise<{ consumed: number; released: number; unknown: number }>;
}
export interface CommerceCapacity {
  reserve(input: { tenant_id: string; product_key: BillableProductKey; capacity_key: string; ref: string; quantity: number; enforce?: boolean; at?: Date }): Promise<CapacityReserveResult>;
  release(input: { tenant_id: string; product_key: BillableProductKey; capacity_key: string; ref: string; at?: Date }): Promise<boolean>;
}
export interface CommerceSeatLimits {
  seatLimit(tenant_id: string, product_key: BillableProductKey, at?: Date): Promise<number | null>;
}
export interface CommerceLegalRecordInput {
  document: LegalDocumentVersion;
  context: 'SIGNUP' | 'CHECKOUT';
  context_ref: string;
  tenant_id: string | null;
  user_id: string | null;
  subject_email: string | null;
  accepted_at: Date;
  origin?: { ip: string | null; user_agent: string | null };
}
export interface CommerceLegalInAppInput {
  document: LegalDocumentVersion;
  tenant_id: string;
  user_id: string;
  subject_email: string | null;
  ip: string | null;
  user_agent: string | null;
  accepted_at: Date;
}
export interface CommerceLegalNoticeIdentity {
  document_key: string;
  version: string;
  /** YYYY-MM-DD */
  effective_date: string;
}
export interface CommerceLegalAcceptances {
  record(input: CommerceLegalRecordInput): Promise<void>;
  acceptedBy(input: { tenant_id: string; user_id: string; keys: readonly string[] }): Promise<{ document_key: string; version: string; sha256: string }[]>;
  recordInApp(input: CommerceLegalInAppInput): Promise<'RECORDED' | 'ALREADY'>;
}
export interface CommerceLegalNotices {
  recordInService(n: CommerceLegalNoticeIdentity & { user_id: string; tenant_id: string; event: 'SHOWN' | 'ACKNOWLEDGED' }, now: Date): Promise<void>;
  acknowledgedInService(user_id: string, notices: readonly { document_key: string; version: string }[]): Promise<Set<string>>;
}
export interface CommerceBillingRegions {
  get(country: string): Promise<BillingRegionView | null>;
}

export const COMMERCE_ACCOUNTS = Symbol.for('aramo.commerce.Accounts');
export const COMMERCE_TEMPLATE_PLANS = Symbol.for('aramo.commerce.TemplatePlans');
export const COMMERCE_FREE_PERSONAL = Symbol.for('aramo.commerce.FreePersonal');
export const COMMERCE_ALLOWANCES = Symbol.for('aramo.commerce.Allowances');
export const COMMERCE_CAPACITY = Symbol.for('aramo.commerce.Capacity');
export const COMMERCE_SEAT_LIMITS = Symbol.for('aramo.commerce.SeatLimits');
export const COMMERCE_LEGAL_ACCEPTANCES = Symbol.for('aramo.commerce.LegalAcceptances');
export const COMMERCE_LEGAL_NOTICES = Symbol.for('aramo.commerce.LegalNotices');
export const COMMERCE_BILLING_REGIONS = Symbol.for('aramo.commerce.BillingRegions');

// ── the caller ────────────────────────────────────────────────────────────────────────────────────

export interface CommerceSubscriptionsClientOptions {
  caller?: CommerceS2sCaller;
  fetchFn?: CommerceFetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onFailure?: (reason: string) => void;
}

const isoOf = (at: Date | undefined): string | null => (at === undefined ? null : at.toISOString());
type Query = Record<string, string | number | null | undefined>;

/** The signed transport every S3 client shares: no cache, 1 s, never retried, fail closed. */
export class CommerceTransport {
  private readonly fetchFn: CommerceFetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;

  constructor(private readonly options: CommerceSubscriptionsClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? COMMERCE_PLAN_ACCESS_TIMEOUT_MS;
  }

  /** A signed GET; the decoded body must be an object passing `ok`. */
  async read(path: string, query: Query, ok: (o: Obj) => boolean): Promise<Obj> {
    return this.shaped(await this.call((caller, secret, baseUrl, nowSec) => buildCommerceGet({ baseUrl, path, query, caller, secret, nowSec })), ok);
  }

  /** A signed POST of the encoded body (bound by body_sha256); the decoded answer must pass `ok`. */
  async command(path: string, body: unknown, ok: (o: Obj) => boolean): Promise<Obj> {
    const wire = encodeCommerceWire(body) as object;
    return this.shaped(await this.call((caller, secret, baseUrl, nowSec) => buildCommercePost({ baseUrl, path, body: wire, caller, secret, nowSec })), ok);
  }

  fail(reason: string): AramoError {
    this.options.onFailure?.(reason);
    return commerceUnavailable(reason);
  }

  private shaped(v: unknown, ok: (o: Obj) => boolean): Obj {
    if (!isObj(v) || !ok(v)) throw this.fail('commerce_malformed');
    return v;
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
      return decodeCommerceWire(await res.json());
    } catch {
      throw this.fail('commerce_malformed');
    }
  }
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((k) => typeof k === 'string');

export class CommerceAccountsClient implements CommerceAccounts {
  constructor(private readonly t: CommerceTransport) {}
  async account(tenant_id: string, product_key: BillableProductKey, allowance_key: string, at?: Date): Promise<AccountView> {
    const o = await this.t.read(COMMERCE_ACCOUNTS_PATH, { tenant_id, product_key, allowance_key, at: isoOf(at) }, (x) => 'subscription' in x && isObj(x['allowance']));
    return o as unknown as AccountView;
  }
  async recentBillingEvents(tenant_id: string, limit?: number): Promise<CommerceBillingEvent[]> {
    const o = await this.t.read(
      COMMERCE_BILLING_EVENTS_PATH,
      { tenant_id, limit: limit === undefined ? undefined : String(limit) },
      (x) => Array.isArray(x['events']) && (x['events'] as unknown[]).every((e) => isObj(e) && typeof e['event_type'] === 'string' && e['received_at'] instanceof Date),
    );
    return o['events'] as CommerceBillingEvent[];
  }
}

export class CommerceTemplatePlansClient implements CommerceTemplatePlans {
  constructor(private readonly t: CommerceTransport) {}
  async of(tenant_id: string, at?: Date): Promise<SignTemplateEntitlement> {
    const o = await this.t.read(COMMERCE_TEMPLATE_PLAN_PATH, { tenant_id, at: isoOf(at) }, (x) => x['kind'] === 'NOT_SUBSCRIBED' || x['kind'] === 'NONE' || x['kind'] === 'INCLUDED');
    return o as unknown as SignTemplateEntitlement;
  }
}

export class CommerceFreePersonalClient implements CommerceFreePersonal {
  constructor(private readonly t: CommerceTransport) {}
  async ensure(input: Parameters<CommerceFreePersonal['ensure']>[0]): Promise<EnsureFreeResult> {
    return (await this.t.command(COMMERCE_FREE_PERSONAL_PATH, input, (x) => typeof x['ok'] === 'boolean')) as unknown as EnsureFreeResult;
  }
}

export class CommerceAllowancesClient implements CommerceAllowances {
  constructor(private readonly t: CommerceTransport) {}

  async getStatus(tenant_id: string, product_key: BillableProductKey, allowance_key: string, at?: Date): Promise<AllowanceReadResult> {
    const o = await this.t.read(COMMERCE_ALLOWANCE_STATUS_PATH, { tenant_id, product_key, allowance_key, at: isoOf(at) }, (x) => typeof x['subscribed'] === 'boolean');
    return o as unknown as AllowanceReadResult;
  }

  async reserve(input: Parameters<CommerceAllowances['reserve']>[0]): Promise<ReserveResult> {
    return (await this.t.command(COMMERCE_ALLOWANCE_RESERVE_PATH, input, (x) => typeof x['ok'] === 'boolean' && isObj(x['status']))) as unknown as ReserveResult;
  }

  async consume(input: Parameters<CommerceAllowances['consume']>[0]): Promise<'CONSUMED' | 'ALREADY' | 'MISSING'> {
    const o = await this.t.command(COMMERCE_ALLOWANCE_CONSUME_PATH, input, (x) => x['result'] === 'CONSUMED' || x['result'] === 'ALREADY' || x['result'] === 'MISSING');
    return o['result'] as 'CONSUMED' | 'ALREADY' | 'MISSING';
  }

  async release(input: Parameters<CommerceAllowances['release']>[0]): Promise<boolean> {
    return (await this.t.command(COMMERCE_ALLOWANCE_RELEASE_PATH, input, (x) => typeof x['released'] === 'boolean'))['released'] as boolean;
  }

  /** The same loop as AllowanceService.resolveStale: commerce lists the stale keys, the caller decides each. */
  async resolveStale(input: Parameters<CommerceAllowances['resolveStale']>[0]): Promise<{ consumed: number; released: number; unknown: number }> {
    const o = await this.t.read(
      COMMERCE_ALLOWANCE_STALE_PATH,
      { tenant_id: input.tenant_id, product_key: input.product_key, allowance_key: input.allowance_key, at: isoOf(input.at) },
      (x) => isStrings(x['send_keys']),
    );
    const tally = { consumed: 0, released: 0, unknown: 0 };
    for (const send_key of o['send_keys'] as string[]) {
      const outcome = await input.outcome(send_key);
      const key = { tenant_id: input.tenant_id, product_key: input.product_key, allowance_key: input.allowance_key, send_key };
      if (outcome === 'ACCEPTED') {
        if ((await this.consume({ ...key, usage_event_type: input.usage_event_type })) === 'CONSUMED') tally.consumed += 1;
      } else if (outcome === 'NOT_ACCEPTED') {
        if (await this.release(key)) tally.released += 1;
      } else {
        tally.unknown += 1;
      }
    }
    return tally;
  }
}

export class CommerceCapacityClient implements CommerceCapacity {
  constructor(private readonly t: CommerceTransport) {}
  async reserve(input: Parameters<CommerceCapacity['reserve']>[0]): Promise<CapacityReserveResult> {
    return (await this.t.command(COMMERCE_CAPACITY_RESERVE_PATH, input, (x) => typeof x['ok'] === 'boolean')) as unknown as CapacityReserveResult;
  }
  async release(input: Parameters<CommerceCapacity['release']>[0]): Promise<boolean> {
    return (await this.t.command(COMMERCE_CAPACITY_RELEASE_PATH, input, (x) => typeof x['released'] === 'boolean'))['released'] as boolean;
  }
}

export class CommerceSeatLimitsClient implements CommerceSeatLimits {
  constructor(private readonly t: CommerceTransport) {}
  async seatLimit(tenant_id: string, product_key: BillableProductKey, at?: Date): Promise<number | null> {
    const o = await this.t.read(COMMERCE_SEAT_LIMIT_PATH, { tenant_id, product_key, at: isoOf(at) }, (x) => {
      const n = x['seat_limit'];
      return n === null || (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
    });
    return o['seat_limit'] as number | null;
  }
}

export class CommerceLegalAcceptancesClient implements CommerceLegalAcceptances {
  constructor(private readonly t: CommerceTransport) {}
  async record(input: CommerceLegalRecordInput): Promise<void> {
    await this.t.command(COMMERCE_LEGAL_ACCEPTANCES_PATH, input, (x) => x['recorded'] === true);
  }
  async acceptedBy(input: { tenant_id: string; user_id: string; keys: readonly string[] }): Promise<{ document_key: string; version: string; sha256: string }[]> {
    const o = await this.t.command(COMMERCE_LEGAL_ACCEPTED_PATH, { tenant_id: input.tenant_id, user_id: input.user_id, keys: [...input.keys] }, (x) =>
      Array.isArray(x['accepted']) && (x['accepted'] as unknown[]).every((a) => isObj(a) && typeof a['document_key'] === 'string' && typeof a['version'] === 'string' && typeof a['sha256'] === 'string'),
    );
    return o['accepted'] as { document_key: string; version: string; sha256: string }[];
  }
  async recordInApp(input: CommerceLegalInAppInput): Promise<'RECORDED' | 'ALREADY'> {
    return (await this.t.command(COMMERCE_LEGAL_IN_APP_PATH, input, (x) => x['result'] === 'RECORDED' || x['result'] === 'ALREADY'))['result'] as 'RECORDED' | 'ALREADY';
  }
}

export class CommerceLegalNoticesClient implements CommerceLegalNotices {
  constructor(private readonly t: CommerceTransport) {}
  async recordInService(n: CommerceLegalNoticeIdentity & { user_id: string; tenant_id: string; event: 'SHOWN' | 'ACKNOWLEDGED' }, now: Date): Promise<void> {
    await this.t.command(COMMERCE_LEGAL_NOTICE_EVENT_PATH, { notice: n, now }, (x) => x['recorded'] === true);
  }
  async acknowledgedInService(user_id: string, notices: readonly { document_key: string; version: string }[]): Promise<Set<string>> {
    const o = await this.t.command(
      COMMERCE_LEGAL_NOTICES_ACKNOWLEDGED_PATH,
      { user_id, notices: notices.map((x) => ({ document_key: x.document_key, version: x.version })) },
      (x) => isStrings(x['acknowledged']),
    );
    return new Set(o['acknowledged'] as string[]);
  }
}

export class CommerceBillingRegionsClient implements CommerceBillingRegions {
  constructor(private readonly t: CommerceTransport) {}
  async get(country: string): Promise<BillingRegionView | null> {
    const o = await this.t.read(COMMERCE_BILLING_REGIONS_PATH, { country }, (x) => x['region'] === null || isObj(x['region']));
    return o['region'] as BillingRegionView | null;
  }
}
