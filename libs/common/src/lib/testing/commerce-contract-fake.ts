import { Pool } from 'pg';

import { AramoError } from '../errors/aramo-error.js';

import type { FakeCommercePlanAccess, InMemoryOrgService } from './org-contract-fake.js';

// TEST SUPPORT ONLY — COMMERCE-OWNER-1 (LOCKED bddec0fe) R-14 (S7).
//
// The ONE shared commerce contract fake: an in-memory commerce-service. A spec of a service other than
// commerce-service binds the commerce ports it consumes to the facades of ONE InMemoryCommerceService and seeds
// plans, subscriptions and usage through its seed helpers, in place of seeded entitlement / subscription / metering
// rows (those schemas are commerce-service's alone, R-13). It answers:
//   - plan access (COMMERCE_PLAN_ACCESS): the capabilities. Built over an InMemoryOrgService (`new
//     InMemoryCommerceService(org)`), it serves the org fake's planAccess, so the authorization resolver's sign
//     capability and every plan read agree;
//   - the subscription ports (COMMERCE_ACCOUNTS … COMMERCE_BILLING_REGIONS): allowance status / reserve / consume /
//     release / stale resolution keyed by the send key (idempotent, as the owner), capacity keyed by the ref, the
//     seat limit, the template plan, the free Personal subscription, legal acceptances and in-service notices, the
//     billing regions;
//   - usage (COMMERCE_USAGE): ingest idempotent on (source, event id) and the retained-usage summary.
// A gated real-Postgres integration spec whose fixtures still grant capabilities as entitlement rows (the
// ENTITLEMENT_MIGRATIONS + seedTenantEntitlements helpers) builds the fake with `seededGrants()` as its capability
// source: the plan reads then answer from those rows exactly as commerce-service's EntitlementRepository does
// (unrevoked grants), so the fixtures stay one place (typed divergence DV-S7-1). Pact provider states seed the fake.
// libs/common takes no commerce edge: the ports are structural and the DI keys are the same Symbol.for keys
// @aramo/commerce-contracts exports. libs/commerce-contracts' commerce-contract-fake spec pins every facade
// against the real port types (drift fails typecheck). `unavailable` makes every call refuse 503
// COMMERCE_SERVICE_UNAVAILABLE (fail closed), as the real clients do when commerce-service is unreachable.
// commerce-service's own specs cover the real behaviour of every route; this fake keeps the contract shapes and
// the rules a consumer relies on. It never touches a database.

/** The DI keys of the commerce ports (the Symbol.for keys @aramo/commerce-contracts exports). */
export const COMMERCE_FAKE_TOKENS = {
  planAccess: Symbol.for('aramo.commerce.PlanAccess'),
  accounts: Symbol.for('aramo.commerce.Accounts'),
  templatePlans: Symbol.for('aramo.commerce.TemplatePlans'),
  freePersonal: Symbol.for('aramo.commerce.FreePersonal'),
  allowances: Symbol.for('aramo.commerce.Allowances'),
  capacity: Symbol.for('aramo.commerce.Capacity'),
  seatLimits: Symbol.for('aramo.commerce.SeatLimits'),
  legalAcceptances: Symbol.for('aramo.commerce.LegalAcceptances'),
  legalNotices: Symbol.for('aramo.commerce.LegalNotices'),
  billingRegions: Symbol.for('aramo.commerce.BillingRegions'),
  usage: Symbol.for('aramo.commerce.Usage'),
} as const;

export type CommerceFakePort = keyof typeof COMMERCE_FAKE_TOKENS;

/** A subscription as the fake models it: one per tenant × product. */
export interface FakeCommerceSubscription {
  tenant_id: string;
  product_key: string;
  plan_key: string;
  plan_name: string;
  source: string;
  /** ACTIVE sends; PAST_DUE / INCOMPLETE / CANCELED do not (the allowance reads unsubscribed with that state). */
  status: 'ACTIVE' | 'PAST_DUE' | 'INCOMPLETE' | 'CANCELED';
  /** allowance key → limit (null: unlimited). A key absent here reads limit 0. */
  allowances: Record<string, number | null>;
  /** capacity key → limit (null: unlimited). */
  capacities: Record<string, number | null>;
  seat_limit: number | null;
  template: 'INCLUDED' | 'NONE';
  period_start: Date;
  period_end: Date;
  started_at: Date;
}

export type FakeSubscriptionSeed = Partial<Omit<FakeCommerceSubscription, 'tenant_id' | 'product_key'>>;

interface AllowanceLedger {
  reserved: Set<string>;
  consumed: Set<string>;
}

export interface FakeLegalAcceptance {
  tenant_id: string;
  user_id: string;
  document_key: string;
  version: string;
  sha256: string;
  surface: string;
  ip: string | null;
  accepted_at: Date;
}

export interface FakeUsageEvent {
  source: string;
  event_id: string;
  kind: string;
  tenant_id: string;
  event_type: string;
  occurred_at: Date;
  payload: unknown;
}

/** Where the plan-access facade reads capabilities from (default: the fake's own set, or the org fake's). */
export interface CommerceCapabilitySource {
  capabilitiesOf(tenant_id: string): Promise<string[]>;
  tenantsWith(capability: string): Promise<string[]>;
}

const seededPools = new Map<string, Pool>();

/**
 * The capability source of a real-Postgres integration spec that seeds entitlement rows: the unrevoked grants of
 * entitlement."TenantEntitlement" in the spec's test database (`url`, default DATABASE_URL, read at call time so
 * a spec that starts its database in beforeAll is served). No URL, or a database without the entitlement schema,
 * reads as no seeded grants — the fake's own (or org fake's) capabilities still apply, so a spec that seeds the
 * fake directly is unaffected. Test support only: production services never read the commerce schemas (R-13).
 */
export function seededGrants(url: () => string | undefined = () => process.env['DATABASE_URL']): CommerceCapabilitySource {
  const read = async <R extends Record<string, string>>(sql: string, arg: string, col: keyof R): Promise<string[]> => {
    const u = url();
    if (u === undefined || u.length === 0) return [];
    let p = seededPools.get(u);
    if (p === undefined) {
      p = new Pool({ connectionString: u, max: 2, idleTimeoutMillis: 1000, allowExitOnIdle: true });
      // An idle client whose test container stops gets FATAL 57P01 (admin shutdown). Without a listener the pool
      // re-emits it as an unhandled error and the runner fails the file. The next query reconnects or reports for itself.
      p.on('error', () => undefined);
      seededPools.set(u, p);
    }
    try {
      return (await p.query<R>(sql, [arg])).rows.map((r) => r[col] as string);
    } catch (err) {
      // 42P01 undefined_table / 3F000 invalid_schema_name: this spec's database carries no entitlement schema.
      const code = (err as { code?: string }).code;
      if (code === '42P01' || code === '3F000') return [];
      throw err;
    }
  };
  return {
    capabilitiesOf: (tenant_id) =>
      read<{ c: string }>(`SELECT capability::text AS c FROM entitlement."TenantEntitlement" WHERE tenant_id::text = $1 AND revoked_at IS NULL ORDER BY 1`, tenant_id, 'c'),
    tenantsWith: (capability) =>
      read<{ t: string }>(`SELECT tenant_id::text AS t FROM entitlement."TenantEntitlement" WHERE capability::text = $1 AND revoked_at IS NULL ORDER BY 1`, capability, 't'),
  };
}

/** Closes the seeded-grants pools (an afterAll of a spec that wants a clean pool teardown). */
export async function endSeededGrants(): Promise<void> {
  const pools = [...seededPools.values()];
  seededPools.clear();
  for (const p of pools) await p.end();
}

export interface CommerceFakeCall {
  port: CommerceFakePort;
  method: string;
  args: unknown;
}

const PERSONAL_FREE_PLAN = 'aramo-sign-personal-free-v1';
const sorted = (xs: Iterable<string>): string[] => [...xs].sort();

function commerceFakeUnavailable(): AramoError {
  return new AramoError('COMMERCE_SERVICE_UNAVAILABLE', 'The plan could not be read; try again shortly.', 503, {
    requestId: 'commerce-contract-fake',
    details: { reason: 'commerce_unreachable' },
  });
}

export class InMemoryCommerceService {
  readonly calls: CommerceFakeCall[] = [];
  /** When set, every commerce call refuses 503 COMMERCE_SERVICE_UNAVAILABLE (commerce-service down). */
  unavailable = false;
  readonly subscriptions = new Map<string, FakeCommerceSubscription>();
  readonly acceptances: FakeLegalAcceptance[] = [];
  readonly noticeEvents: Array<{ user_id: string; tenant_id: string; document_key: string; version: string; event: string; at: Date }> = [];
  readonly regions = new Map<string, Record<string, unknown>>();
  readonly billingEvents = new Map<string, Array<{ event_type: string; outcome: string; detail: string | null; event_created_at: Date; received_at: Date }>>();
  readonly usageEvents = new Map<string, FakeUsageEvent>();
  private readonly ownCapabilities = new Map<string, Set<string>>();
  private readonly ledgers = new Map<string, AllowanceLedger>();
  private readonly capacityRefs = new Map<string, Map<string, number>>();

  constructor(
    private readonly org: Pick<InMemoryOrgService, 'planAccess' | 'grantCapability' | 'revokeCapability'> | null = null,
    private readonly now: () => Date = () => new Date(),
    private readonly source: CommerceCapabilitySource | null = null,
  ) {}

  // ── seed helpers ──────────────────────────────────────────────────────────────────────────────────

  /** Grants capabilities (on the org fake when built over one, so the authorization resolver agrees). */
  grantCapability(tenant_id: string, ...capabilities: string[]): this {
    if (this.org !== null) this.org.grantCapability(tenant_id, ...capabilities);
    else {
      const held = this.ownCapabilities.get(tenant_id) ?? new Set<string>();
      for (const c of capabilities) held.add(c);
      this.ownCapabilities.set(tenant_id, held);
    }
    return this;
  }

  /** Revokes a capability: the next plan read no longer carries it (AC-3). */
  revokeCapability(tenant_id: string, capability: string): this {
    if (this.org !== null) this.org.revokeCapability(tenant_id, capability);
    else this.ownCapabilities.get(tenant_id)?.delete(capability);
    return this;
  }

  /** Opens (or replaces) the tenant's subscription to `product_key`. */
  subscribe(tenant_id: string, product_key: string, seed: FakeSubscriptionSeed = {}): FakeCommerceSubscription {
    const at = this.now();
    const sub: FakeCommerceSubscription = {
      tenant_id,
      product_key,
      plan_key: seed.plan_key ?? `aramo-${product_key}-business-v1`,
      plan_name: seed.plan_name ?? `Aramo ${product_key} Business`,
      source: seed.source ?? 'STRIPE',
      status: seed.status ?? 'ACTIVE',
      allowances: seed.allowances ?? {},
      capacities: seed.capacities ?? {},
      seat_limit: seed.seat_limit ?? null,
      template: seed.template ?? 'INCLUDED',
      period_start: seed.period_start ?? new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)),
      period_end: seed.period_end ?? new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)),
      started_at: seed.started_at ?? at,
    };
    this.subscriptions.set(`${tenant_id}:${product_key}`, sub);
    return sub;
  }

  /** Ends the tenant's subscription to `product_key` (reads unsubscribed, state NONE). */
  unsubscribe(tenant_id: string, product_key: string): this {
    this.subscriptions.delete(`${tenant_id}:${product_key}`);
    return this;
  }

  /** Seeds a billing region (the selling entity defaults to the US one). */
  seedRegion(country: string, view: Record<string, unknown> = {}): this {
    this.regions.set(country.toUpperCase(), {
      country: country.toUpperCase(),
      gateway: 'STRIPE',
      currency: 'USD',
      enabled: true,
      personal_web_enabled: true,
      business_web_enabled: true,
      price_tax_mode: 'UNSET',
      selling_entity: { id: 'selling-entity-us', key: 'aramo-us', display_name: 'Aramo', legal_name: 'Aramo Inc.', country: 'US', active: true },
      ...view,
    });
    return this;
  }

  /** Every {provide, useValue} pair: bind them all, or pick the ports a spec consumes. */
  bindings(ports: readonly CommerceFakePort[] = Object.keys(COMMERCE_FAKE_TOKENS) as CommerceFakePort[]): Array<{ provide: symbol; useValue: unknown }> {
    return ports.map((p) => ({ provide: COMMERCE_FAKE_TOKENS[p], useValue: this[p] }));
  }

  /** The used count of an allowance (reserved + consumed send keys). */
  allowanceUsed(tenant_id: string, product_key: string, allowance_key: string): number {
    const l = this.ledgers.get(`${tenant_id}:${product_key}:${allowance_key}`);
    return l === undefined ? 0 : l.reserved.size + l.consumed.size;
  }

  // ── internals ─────────────────────────────────────────────────────────────────────────────────────

  private call(port: CommerceFakePort, method: string, args: unknown): void {
    this.calls.push({ port, method, args });
    if (this.unavailable) throw commerceFakeUnavailable();
  }

  private sub(tenant_id: string, product_key: string): FakeCommerceSubscription | undefined {
    return this.subscriptions.get(`${tenant_id}:${product_key}`);
  }

  private ledger(tenant_id: string, product_key: string, allowance_key: string): AllowanceLedger {
    const k = `${tenant_id}:${product_key}:${allowance_key}`;
    let l = this.ledgers.get(k);
    if (l === undefined) {
      l = { reserved: new Set(), consumed: new Set() };
      this.ledgers.set(k, l);
    }
    return l;
  }

  private status(tenant_id: string, product_key: string, allowance_key: string) {
    const s = this.sub(tenant_id, product_key);
    if (s === undefined) return { subscribed: false as const, allowance_key, state: 'NONE' as const };
    if (s.status !== 'ACTIVE') return { subscribed: false as const, allowance_key, state: s.status };
    const limit = s.allowances[allowance_key] === undefined ? 0 : (s.allowances[allowance_key] as number | null);
    const used = this.allowanceUsed(tenant_id, product_key, allowance_key);
    const remaining = limit === null ? null : Math.max(0, limit - used);
    const threshold = remaining === 0 ? ('EXHAUSTED' as const) : limit !== null && used >= limit * 0.8 ? ('WARNING' as const) : ('OK' as const);
    return {
      subscribed: true as const,
      plan_key: s.plan_key,
      allowance_key,
      limit,
      unlimited: limit === null,
      used,
      remaining,
      period_start: s.period_start,
      period_end: s.period_end,
      threshold,
    };
  }

  private capacityStatus(s: FakeCommerceSubscription, capacity_key: string) {
    const limit = s.capacities[capacity_key] === undefined ? null : (s.capacities[capacity_key] as number | null);
    let used = 0;
    for (const q of (this.capacityRefs.get(`${s.tenant_id}:${s.product_key}:${capacity_key}`) ?? new Map<string, number>()).values()) used += q;
    return { capacity_key, limit, unlimited: limit === null, used };
  }

  // ── the ports ─────────────────────────────────────────────────────────────────────────────────────

  /** COMMERCE_PLAN_ACCESS — the org fake's when built over one (shared capability sets). */
  get planAccess(): FakeCommercePlanAccess {
    if (this.source !== null) return this.sourcedPlanAccess;
    if (this.org !== null) return this.org.planAccess;
    return this.ownPlanAccess;
  }

  /** Seeded rows UNION the in-memory set (the org fake's when built over one): grants on the fake still apply. */
  private readonly sourcedPlanAccess: FakeCommercePlanAccess = {
    getCapabilities: async (tenant_id) => {
      this.call('planAccess', 'getCapabilities', { tenant_id });
      const inner = await (this.org !== null ? this.org.planAccess : this.ownPlanAccess).getCapabilities(tenant_id);
      const seeded = await (this.source as CommerceCapabilitySource).capabilitiesOf(tenant_id);
      return new Set([...inner, ...seeded]);
    },
    listTenantIdsWithCapability: async (capability) => {
      this.call('planAccess', 'listTenantIdsWithCapability', { capability });
      const inner = await (this.org !== null ? this.org.planAccess : this.ownPlanAccess).listTenantIdsWithCapability(capability);
      const seeded = await (this.source as CommerceCapabilitySource).tenantsWith(capability);
      return sorted([...new Set([...inner, ...seeded])]);
    },
    grantCapabilities: async (req) => (this.org !== null ? this.org.planAccess : this.ownPlanAccess).grantCapabilities(req),
  };

  private readonly ownPlanAccess: FakeCommercePlanAccess = {
    getCapabilities: async (tenant_id) => {
      this.call('planAccess', 'getCapabilities', { tenant_id });
      return new Set(this.ownCapabilities.get(tenant_id) ?? []);
    },
    listTenantIdsWithCapability: async (capability) => {
      this.call('planAccess', 'listTenantIdsWithCapability', { capability });
      return sorted([...this.ownCapabilities].filter(([, caps]) => caps.has(capability)).map(([t]) => t));
    },
    grantCapabilities: async (req) => {
      this.call('planAccess', 'grantCapabilities', req);
      const held = this.ownCapabilities.get(req.tenant_id) ?? new Set<string>();
      const granted = sorted(req.capabilities.filter((c) => !held.has(c)));
      const already_held = sorted(req.capabilities.filter((c) => held.has(c)));
      for (const c of granted) held.add(c);
      this.ownCapabilities.set(req.tenant_id, held);
      return { granted, already_held, withheld_revoked: [] };
    },
  };

  /** COMMERCE_ALLOWANCES — idempotent on the send key, as the owner. */
  readonly allowances = {
    getStatus: async (tenant_id: string, product_key: string, allowance_key: string, at?: Date) => {
      this.call('allowances', 'getStatus', { tenant_id, product_key, allowance_key, at });
      return this.status(tenant_id, product_key, allowance_key);
    },
    reserve: async (input: { tenant_id: string; product_key: string; allowance_key: string; send_key: string; at?: Date; ttl_ms?: number }) => {
      this.call('allowances', 'reserve', input);
      const before = this.status(input.tenant_id, input.product_key, input.allowance_key);
      if (!before.subscribed) return { ok: false as const, reason: 'NOT_SUBSCRIBED' as const, status: before };
      const l = this.ledger(input.tenant_id, input.product_key, input.allowance_key);
      if (l.reserved.has(input.send_key) || l.consumed.has(input.send_key)) return { ok: true as const, already: true, status: before };
      if (before.limit !== null && before.used >= before.limit) return { ok: false as const, reason: 'LIMIT_REACHED' as const, status: before };
      l.reserved.add(input.send_key);
      return { ok: true as const, already: false, status: this.status(input.tenant_id, input.product_key, input.allowance_key) as typeof before };
    },
    consume: async (input: { tenant_id: string; product_key: string; allowance_key: string; send_key: string; usage_event_type: string; at?: Date }) => {
      this.call('allowances', 'consume', input);
      const l = this.ledger(input.tenant_id, input.product_key, input.allowance_key);
      if (l.consumed.has(input.send_key)) return 'ALREADY' as const;
      if (!l.reserved.delete(input.send_key)) return 'MISSING' as const;
      l.consumed.add(input.send_key);
      return 'CONSUMED' as const;
    },
    release: async (input: { tenant_id: string; product_key: string; allowance_key: string; send_key: string; at?: Date }) => {
      this.call('allowances', 'release', input);
      return this.ledger(input.tenant_id, input.product_key, input.allowance_key).reserved.delete(input.send_key);
    },
    resolveStale: async (input: {
      tenant_id: string;
      product_key: string;
      allowance_key: string;
      usage_event_type: string;
      outcome: (send_key: string) => Promise<'ACCEPTED' | 'NOT_ACCEPTED' | 'UNKNOWN'>;
      at?: Date;
    }) => {
      this.call('allowances', 'resolveStale', { tenant_id: input.tenant_id, product_key: input.product_key, allowance_key: input.allowance_key });
      const l = this.ledger(input.tenant_id, input.product_key, input.allowance_key);
      let consumed = 0;
      let released = 0;
      let unknown = 0;
      for (const key of [...l.reserved]) {
        const o = await input.outcome(key);
        if (o === 'ACCEPTED') {
          l.reserved.delete(key);
          l.consumed.add(key);
          consumed += 1;
        } else if (o === 'NOT_ACCEPTED') {
          l.reserved.delete(key);
          released += 1;
        } else unknown += 1;
      }
      return { consumed, released, unknown };
    },
  };

  /** COMMERCE_CAPACITY — idempotent on the ref. */
  readonly capacity = {
    reserve: async (input: { tenant_id: string; product_key: string; capacity_key: string; ref: string; quantity: number; enforce?: boolean; at?: Date }) => {
      this.call('capacity', 'reserve', input);
      const s = this.sub(input.tenant_id, input.product_key);
      if (s === undefined || s.status !== 'ACTIVE') return { ok: false as const, reason: 'NOT_SUBSCRIBED' as const, status: null };
      const k = `${input.tenant_id}:${input.product_key}:${input.capacity_key}`;
      const refs = this.capacityRefs.get(k) ?? new Map<string, number>();
      this.capacityRefs.set(k, refs);
      if (refs.has(input.ref)) return { ok: true as const, already: true, status: this.capacityStatus(s, input.capacity_key) };
      const st = this.capacityStatus(s, input.capacity_key);
      if (input.enforce !== false && st.limit !== null && st.used + input.quantity > st.limit) return { ok: false as const, reason: 'CAPACITY_EXCEEDED' as const, status: st };
      refs.set(input.ref, input.quantity);
      return { ok: true as const, already: false, status: this.capacityStatus(s, input.capacity_key) };
    },
    release: async (input: { tenant_id: string; product_key: string; capacity_key: string; ref: string; at?: Date }) => {
      this.call('capacity', 'release', input);
      return this.capacityRefs.get(`${input.tenant_id}:${input.product_key}:${input.capacity_key}`)?.delete(input.ref) ?? false;
    },
  };

  /** COMMERCE_SEAT_LIMITS. */
  readonly seatLimits = {
    seatLimit: async (tenant_id: string, product_key: string, at?: Date) => {
      this.call('seatLimits', 'seatLimit', { tenant_id, product_key, at });
      const s = this.sub(tenant_id, product_key);
      return s === undefined || s.status !== 'ACTIVE' ? null : s.seat_limit;
    },
  };

  /** COMMERCE_TEMPLATE_PLANS. */
  readonly templatePlans = {
    of: async (tenant_id: string, at?: Date) => {
      this.call('templatePlans', 'of', { tenant_id, at });
      const s = this.sub(tenant_id, 'sign');
      if (s === undefined) return { kind: 'NOT_SUBSCRIBED' as const };
      if (s.status !== 'ACTIVE') return { kind: 'NONE' as const, plan_key: s.plan_key, reason: 'subscription_inactive' as const };
      if (s.template === 'NONE') return { kind: 'NONE' as const, plan_key: s.plan_key, reason: 'free_plan' as const };
      return { kind: 'INCLUDED' as const, plan_key: s.plan_key };
    },
  };

  /** COMMERCE_FREE_PERSONAL — opens the free Personal plan once. */
  readonly freePersonal = {
    ensure: async (input: { tenant_id: string; product_key: string; tenant_kind: string; tenant_status: string; mode: 'off' | 'invite' | 'open'; at?: Date }) => {
      this.call('freePersonal', 'ensure', input);
      if (input.mode === 'off') return { ok: false as const, reason: 'personal_mode_off' as const };
      if (input.tenant_kind !== 'PERSONAL') return { ok: false as const, reason: 'tenant_not_personal' as const };
      if (input.tenant_status !== 'ACTIVE') return { ok: false as const, reason: 'tenant_not_active' as const };
      const prior = this.sub(input.tenant_id, input.product_key);
      if (prior !== undefined) return { ok: true as const, opened: false, subscription_id: `sub:${input.tenant_id}:${input.product_key}`, source: prior.source };
      this.subscribe(input.tenant_id, input.product_key, { plan_key: PERSONAL_FREE_PLAN, plan_name: 'Aramo Sign Free', source: 'FREE', template: 'NONE', allowances: { 'sign.envelopes': 3 } });
      return { ok: true as const, opened: true, subscription_id: `sub:${input.tenant_id}:${input.product_key}`, source: 'FREE' };
    },
  };

  /** COMMERCE_ACCOUNTS — the composed account view and the recent billing events. */
  readonly accounts = {
    account: async (tenant_id: string, product_key: string, allowance_key: string, at?: Date) => {
      this.call('accounts', 'account', { tenant_id, product_key, allowance_key, at });
      const s = this.sub(tenant_id, product_key);
      return {
        subscription:
          s === undefined
            ? null
            : {
                plan_key: s.plan_key,
                plan_name: s.plan_name,
                source: s.source,
                status: s.status,
                sending: s.status === 'ACTIVE',
                started_at: s.started_at,
                ended_at: null,
                current_period_end: s.period_end,
                cancel_at_period_end: false,
                grace_until: null,
                billing_managed: s.source !== 'FREE',
                arranged: false,
                commitment_months: null,
                term: 'MONTHLY' as const,
                commitment_end: null,
                cancel_requested_within_commitment: false,
                eligibility_state: null,
                list_price: null,
                features: [],
                export_access_until: null,
              },
        allowance: this.status(tenant_id, product_key, allowance_key),
        storage: s === undefined ? null : this.capacityStatus(s, 'sign.storage_bytes'),
        billing_available: s !== undefined && s.source !== 'FREE',
        tax: { enabled: false as const, reason: 'STRIPE_TAX_NOT_REGISTERED' as const },
        price_unit: s === undefined ? null : ('ACCOUNT' as const),
      };
    },
    recentBillingEvents: async (tenant_id: string, limit?: number) => {
      this.call('accounts', 'recentBillingEvents', { tenant_id, limit });
      return (this.billingEvents.get(tenant_id) ?? []).slice(0, limit ?? 20);
    },
  };

  /** COMMERCE_LEGAL_ACCEPTANCES — append-only acceptance evidence. */
  readonly legalAcceptances = {
    record: async (input: { document: { key: string; version: string; sha256: string }; context: 'SIGNUP' | 'CHECKOUT'; context_ref: string; tenant_id: string | null; user_id: string | null; subject_email: string | null; accepted_at: Date; origin?: { ip: string | null; user_agent: string | null } }) => {
      this.call('legalAcceptances', 'record', input);
      this.acceptances.push({
        tenant_id: input.tenant_id ?? '',
        user_id: input.user_id ?? '',
        document_key: input.document.key,
        version: input.document.version,
        sha256: input.document.sha256,
        surface: input.context,
        ip: input.origin?.ip ?? null,
        accepted_at: input.accepted_at,
      });
    },
    acceptedBy: async (input: { tenant_id: string; user_id: string; keys: readonly string[] }) => {
      this.call('legalAcceptances', 'acceptedBy', input);
      return this.acceptances
        .filter((a) => a.tenant_id === input.tenant_id && a.user_id === input.user_id && input.keys.includes(a.document_key))
        .map((a) => ({ document_key: a.document_key, version: a.version, sha256: a.sha256 }));
    },
    recordInApp: async (input: { document: { key: string; version: string; sha256: string }; tenant_id: string; user_id: string; subject_email: string | null; ip: string | null; user_agent: string | null; accepted_at: Date }) => {
      this.call('legalAcceptances', 'recordInApp', input);
      const dup = this.acceptances.some((a) => a.tenant_id === input.tenant_id && a.user_id === input.user_id && a.document_key === input.document.key && a.version === input.document.version);
      if (dup) return 'ALREADY' as const;
      this.acceptances.push({ tenant_id: input.tenant_id, user_id: input.user_id, document_key: input.document.key, version: input.document.version, sha256: input.document.sha256, surface: 'IN_APP', ip: input.ip, accepted_at: input.accepted_at });
      return 'RECORDED' as const;
    },
  };

  /** COMMERCE_LEGAL_NOTICES — the in-service notice events. */
  readonly legalNotices = {
    recordInService: async (n: { document_key: string; version: string; effective_date: string; user_id: string; tenant_id: string; event: 'SHOWN' | 'ACKNOWLEDGED' }, now: Date) => {
      this.call('legalNotices', 'recordInService', n);
      this.noticeEvents.push({ user_id: n.user_id, tenant_id: n.tenant_id, document_key: n.document_key, version: n.version, event: n.event, at: now });
    },
    acknowledgedInService: async (user_id: string, notices: readonly { document_key: string; version: string }[]) => {
      this.call('legalNotices', 'acknowledgedInService', { user_id, notices });
      const out = new Set<string>();
      for (const n of notices) {
        if (this.noticeEvents.some((e) => e.user_id === user_id && e.event === 'ACKNOWLEDGED' && e.document_key === n.document_key && e.version === n.version)) out.add(`${n.document_key}@${n.version}`);
      }
      return out;
    },
  };

  /** COMMERCE_BILLING_REGIONS — null for an unseeded country. */
  readonly billingRegions = {
    get: async (country: string) => {
      this.call('billingRegions', 'get', { country });
      return (this.regions.get(country.toUpperCase()) ?? null) as never;
    },
  };

  /** COMMERCE_USAGE — ingest idempotent on (source, event id); the summary counts the tenant's metering events. */
  readonly usage = {
    ingest: async (events: readonly { event_id: string; kind: string; tenant_id: string; event_type: string; quantity: number; occurred_at: Date; idempotency_key: string | null; source_ref: string | null }[], source = 'ats') => {
      this.call('usage', 'ingest', { count: events.length });
      return {
        results: events.map((e) => {
          const key = `${source}:${e.event_id}`;
          if (this.usageEvents.has(key)) return { event_id: e.event_id, outcome: 'duplicate' as const, reason: null };
          this.usageEvents.set(key, { source, event_id: e.event_id, kind: e.kind, tenant_id: e.tenant_id, event_type: e.event_type, occurred_at: e.occurred_at, payload: e });
          return { event_id: e.event_id, outcome: 'recorded' as const, reason: null };
        }),
      };
    },
    summary: async (tenant_id: string, as_of: Date) => {
      this.call('usage', 'summary', { tenant_id, as_of });
      let retained_count = 0;
      for (const e of this.usageEvents.values()) if (e.kind === 'metering' && e.tenant_id === tenant_id && e.occurred_at.getTime() <= as_of.getTime()) retained_count += 1;
      return { tenant_id, as_of, retained_count };
    },
  };
}
