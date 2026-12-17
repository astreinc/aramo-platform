import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  PRODUCT_CAPABILITIES,
  assertProductKey,
  isProductKey,
  type BillableProductKey,
  type TaxAvailability,
  type UnlinkedReceipt,
  planVersionTerms,
  type PlanVersionContent,
  COMMERCIAL_ORG_DIRECTORY,
  commercialTenantNames,
  type CommercialOrgDirectory,
  BILLING_PROVIDER_PORT,
  type BillingProviderPort,
  entitlementGaps,
  type ResidualAuthorityKind,
  GOVERNED_SUBSCRIPTION_OPEN,
  taxAvailability,
  FINANCE_CURRENCY,
  RENEWAL_HORIZON_DEFAULT_DAYS,
  RENEWAL_HORIZON_MAX_DAYS,
  INVOICE_READ_NOT_DELIVERED,
  PriceFigure,
  RenewalKind,
  RenewalItem,
  RenewalsReport,
  OutstandingItem,
  OutstandingReport,
  DiscrepancyCode,
  ReconciledSubscription,
  EntitledWithoutSubscription,
  HeldActivation,
  OtherOpenFlag,
  FinanceFilter,
  DAY_MS,
  priceFigure,
  compPriceFigure,
  daysUntil,
  graceStateAt,
  ReconciliationReport,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';
import { unlinkedReceipts } from '../commercial/commercial-payment-record.js';
import { RESIDUAL_AUTHORITY_SQL } from '../commerce-sql.js';


interface SubscriptionRow {
  subscription_id: string;
  tenant_id: string;
  tenant_name: string | null;
  product_key: string;
  source: string;
  status: string;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  grace_until: Date | null;
  commitment_end: Date | null;
  cancel_requested_within_commitment: boolean;
  billing_subscription_ref: string | null;
  billing_provider: string | null;
  provider_state_at: Date | null;
  plan_key: string;
  plan_name: string;
  plan_version_id: string;
  version_number: number;
  version_status: string;
  content: unknown;
  content_checksum: string;
  provider_price_ref: string | null;
  arrangement: string | null;
}

type Tx = Pick<PrismaService, '$queryRawUnsafe' | '$executeRawUnsafe'>;

/** The verified terms of a version row, or null when the row fails its checksum or format. */
function verifiedTerms(row: { plan_version_id: string; content: unknown; content_checksum: string }): PlanVersionContent | null {
  try {
    return planVersionTerms({ id: row.plan_version_id, content: row.content, content_checksum: row.content_checksum });
  } catch {
    return null;
  }
}

/** CCP-PERSONAL-ARRANGED-1 P-3 — a COMP row is never a renewal or an outstanding-payment item. */
const NOT_COMP = ` AND ts.arrangement IS DISTINCT FROM 'COMP'`;

const count = <T>(xs: readonly T[], key: (x: T) => string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const x of xs) out[key(x)] = (out[key(x)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
};

@Injectable()
export class BillingFinanceReportService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(BILLING_PROVIDER_PORT) private readonly billing: BillingProviderPort,
    // D-7(b) — tenant names are org-service's (unbound ⇒ fail closed).
    @Optional() @Inject(COMMERCIAL_ORG_DIRECTORY) private readonly org?: CommercialOrgDirectory,
  ) {}

  /** D-7(b) — each row's tenant name from org-service (null when org-service does not know the tenant: the former LEFT JOIN). */
  private async withTenantNames<T extends { tenant_id: string; tenant_name: string | null }>(rows: T[]): Promise<T[]> {
    const names = await commercialTenantNames(this.org, rows.map((r) => r.tenant_id));
    return rows.map((r) => ({ ...r, tenant_name: names.get(r.tenant_id)?.name ?? null }));
  }

  private providerMode(): 'test' | 'live' | 'unconfigured' {
    return this.billing.isConfigured() ? this.billing.mode() : 'unconfigured';
  }

  /** One consistent, provably read-only snapshot. */
  private async readOnly<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        return fn(tx);
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  private async openSubscriptions(tx: Tx, filter: FinanceFilter, extra = ''): Promise<SubscriptionRow[]> {
    const params: unknown[] = [];
    let where = `ts.ended_at IS NULL AND ts.composition_role = 'BASE'`;
    if (filter.tenant_id !== undefined) {
      params.push(filter.tenant_id);
      where += ` AND ts.tenant_id = $${params.length}::uuid`;
    }
    if (filter.product_key !== undefined) {
      params.push(assertProductKey(filter.product_key));
      where += ` AND ts.product_key = $${params.length}`;
    }
    return this.withTenantNames(await tx.$queryRawUnsafe<SubscriptionRow[]>(
      `SELECT ts.id::text AS subscription_id, ts.tenant_id::text AS tenant_id, NULL::text AS tenant_name, ts.product_key, ts.source, ts.status,
              ts.current_period_end, ts.cancel_at_period_end, ts.grace_until, ts.commitment_end, ts.cancel_requested_within_commitment,
              ts.billing_subscription_ref, ts.billing_provider, ts.provider_state_at, ts.arrangement,
              p.key AS plan_key, p.name AS plan_name,
              v.id::text AS plan_version_id, v.version_number, v.status AS version_status, v.content, v.content_checksum,
              (SELECT pr.provider_price_ref FROM subscription."PlanVersionPrice" pr WHERE pr.plan_version_id = v.id AND pr.provider = 'STRIPE') AS provider_price_ref
         FROM subscription."TenantSubscription" ts
         JOIN subscription."Plan" p ON p.id = ts.plan_id
         JOIN subscription."PlanVersion" v ON v.id = ts.plan_version_id
        WHERE ${where}${extra}
        ORDER BY ts.tenant_id, ts.product_key, ts.id`,
      ...params,
    ));
  }

  /** The renewals queue: commitment ends and provider period ends inside the horizon (lapsed included). */
  async renewals(opts: FinanceFilter & { within_days?: number; as_of?: Date } = {}): Promise<RenewalsReport> {
    const as_of = opts.as_of ?? new Date();
    const within_days = opts.within_days ?? RENEWAL_HORIZON_DEFAULT_DAYS;
    if (!Number.isInteger(within_days) || within_days < 1 || within_days > RENEWAL_HORIZON_MAX_DAYS) throw new RangeError(`within_days must be 1..${RENEWAL_HORIZON_MAX_DAYS}`);
    const horizon = new Date(as_of.getTime() + within_days * DAY_MS);
    const rows = await this.readOnly((tx) => this.openSubscriptions(tx, opts, ` AND ts.source IN ('MANUAL', 'SELF_SERVICE')${NOT_COMP}`));
    const items: RenewalItem[] = [];
    for (const r of rows) {
      const terms = verifiedTerms(r);
      const price = priceFigure(terms, r.plan_version_id, 'PINNED_PLAN_VERSION');
      const base = {
        subscription_id: r.subscription_id,
        tenant_id: r.tenant_id,
        tenant_name: r.tenant_name,
        product_key: r.product_key,
        source: r.source,
        status: r.status,
        plan_key: r.plan_key,
        plan_name: r.plan_name,
        version_number: r.version_number,
        grandfathered: r.version_status === 'RETIRED',
        commitment_months: terms?.plan.commitment_months ?? null,
        cancel_at_period_end: r.cancel_at_period_end,
        cancel_requested_within_commitment: r.cancel_requested_within_commitment,
        ...price,
      };
      const due: Array<[RenewalKind, Date | null]> = [
        ['COMMITMENT_END', r.commitment_end],
        ['PERIOD_END', r.billing_subscription_ref === null ? null : r.current_period_end],
      ];
      for (const [renewal_kind, at] of due) {
        if (at === null || at.getTime() > horizon.getTime()) continue;
        items.push({ ...base, renewal_kind, renewal_at: at, days_until: daysUntil(as_of, at), lapsed: at.getTime() <= as_of.getTime() });
      }
    }
    items.sort((a, b) => a.renewal_at.getTime() - b.renewal_at.getTime() || (a.subscription_id < b.subscription_id ? -1 : a.subscription_id > b.subscription_id ? 1 : 0) || (a.renewal_kind < b.renewal_kind ? -1 : 1));
    return {
      as_of,
      within_days,
      currency: FINANCE_CURRENCY,
      billing_provider_mode: this.providerMode(),
      tax: taxAvailability(),
      items,
      counts: {
        items: items.length,
        lapsed: items.filter((i) => i.lapsed).length,
        commitment_end: items.filter((i) => i.renewal_kind === 'COMMITMENT_END').length,
        period_end: items.filter((i) => i.renewal_kind === 'PERIOD_END').length,
      },
    };
  }

  /** Outstanding payments: open commercial rows in PAST_DUE or INCOMPLETE, with their grace state. */
  async outstandingPayments(opts: FinanceFilter & { as_of?: Date } = {}): Promise<OutstandingReport> {
    const as_of = opts.as_of ?? new Date();
    const rows = await this.readOnly((tx) => this.openSubscriptions(tx, opts, ` AND ts.source IN ('MANUAL', 'SELF_SERVICE') AND ts.status IN ('PAST_DUE', 'INCOMPLETE')${NOT_COMP}`));
    const items: OutstandingItem[] = rows.map((r) => ({
      subscription_id: r.subscription_id,
      tenant_id: r.tenant_id,
      tenant_name: r.tenant_name,
      product_key: r.product_key,
      source: r.source,
      status: r.status,
      plan_key: r.plan_key,
      version_number: r.version_number,
      billing_subscription_ref: r.billing_subscription_ref,
      billing_provider: r.billing_provider,
      status_since: r.provider_state_at,
      grace_until: r.grace_until,
      grace_state: graceStateAt(r.grace_until, as_of),
      current_period_end: r.current_period_end,
      amount_due: null,
      amount_due_reason: INVOICE_READ_NOT_DELIVERED,
      ...priceFigure(verifiedTerms(r), r.plan_version_id, 'PINNED_PLAN_VERSION'),
    }));
    // Grace ending soonest first; no grace date last.
    const g = (i: OutstandingItem) => (i.grace_until === null ? Number.MAX_SAFE_INTEGER : i.grace_until.getTime());
    items.sort((a, b) => g(a) - g(b) || (a.subscription_id < b.subscription_id ? -1 : 1));
    return {
      as_of,
      currency: FINANCE_CURRENCY,
      billing_provider_mode: this.providerMode(),
      tax: taxAvailability(),
      items,
      counts: {
        items: items.length,
        past_due: items.filter((i) => i.status === 'PAST_DUE').length,
        incomplete: items.filter((i) => i.status === 'INCOMPLETE').length,
        in_grace: items.filter((i) => i.grace_state === 'IN_GRACE').length,
        grace_ended: items.filter((i) => i.grace_state === 'GRACE_ENDED').length,
        no_grace_date: items.filter((i) => i.grace_state === 'NO_GRACE_DATE').length,
      },
    };
  }

  /** The billing reconciliation report (commercial records vs effective entitlements; held activations). */
  async reconciliationReport(opts: FinanceFilter & { as_of?: Date } = {}): Promise<ReconciliationReport> {
    const as_of = opts.as_of ?? new Date();
    const data = await this.readOnly(async (tx) => {
      const subs = await this.openSubscriptions(tx, opts);
      const tenantParam: unknown[] = opts.tenant_id === undefined ? [] : [opts.tenant_id];
      const byTenant = (col: string) => (opts.tenant_id === undefined ? '' : ` AND ${col} = $1::uuid`);
      const hasRevoke = await tx.$queryRawUnsafe<Array<{ n: number }>>(
        `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'entitlement' AND table_name = 'TenantEntitlement' AND column_name = 'revoked_at'`,
      );
      const live = (hasRevoke[0]?.n ?? 0) > 0 ? 'e.revoked_at IS NULL' : 'TRUE';
      const entitlements = await this.withTenantNames(
        await tx.$queryRawUnsafe<Array<{ tenant_id: string; tenant_name: string | null; capability: string }>>(
          `SELECT e.tenant_id::text AS tenant_id, NULL::text AS tenant_name, e.capability::text AS capability
             FROM entitlement."TenantEntitlement" e
            WHERE ${live}${byTenant('e.tenant_id')} ORDER BY e.tenant_id, e.capability`,
          ...tenantParam,
        ),
      );
      const flags = await this.withTenantNames(await tx.$queryRawUnsafe<
        Array<{
          flag_id: string;
          tenant_id: string;
          tenant_name: string | null;
          provider: string;
          subscription_ref: string;
          reason: string;
          detected_at: Date;
          intent_id: string | null;
          intent_status: string | null;
          held_plan_key: string | null;
          held_product_key: string | null;
          held_version_id: string | null;
          held_content: unknown;
          held_checksum: string | null;
        }>
      >(
        `SELECT f.id::text AS flag_id, f.tenant_id::text AS tenant_id, NULL::text AS tenant_name, f.provider, f.subscription_ref, f.reason, f.detected_at,
                f.intent_id::text AS intent_id, ci.status AS intent_status, p.key AS held_plan_key, p.product_key AS held_product_key,
                v.id::text AS held_version_id, v.content AS held_content, v.content_checksum AS held_checksum
           FROM subscription."BillingReconciliationFlag" f
           LEFT JOIN subscription."CheckoutIntent" ci ON ci.id = f.intent_id
           LEFT JOIN subscription."Plan" p ON p.id = ci.plan_id
           LEFT JOIN subscription."PlanVersion" v ON v.plan_id = p.id AND v.status = 'PUBLISHED'
          WHERE f.resolved_at IS NULL${byTenant('f.tenant_id')}
          ORDER BY f.detected_at, f.id`,
        ...tenantParam,
      ));
      const commands = await tx.$queryRawUnsafe<Array<{ id: string; tenant_id: string; target_ref: string; command_kind: string; state: string; change_request_id: string | null }>>(
        `SELECT id::text AS id, tenant_id::text AS tenant_id, target_ref, command_kind, state, change_request_id::text AS change_request_id
           FROM subscription."BillingProviderCommand" WHERE state <> 'CONFIRMED'${byTenant('tenant_id')} ORDER BY created_at, id`,
        ...tenantParam,
      );
      // The inbox carries no tenant (the envelope names a provider subscription), so it is counted platform-wide.
      const inbox = await tx.$queryRawUnsafe<Array<{ failed: number; unprocessed: number }>>(
        `SELECT count(*) FILTER (WHERE status = 'FAILED')::int AS failed, count(*) FILTER (WHERE status IN ('RECEIVED', 'PROCESSING'))::int AS unprocessed FROM subscription."BillingWebhookInbox"`,
      );
      // CCP-R3 (TD-A7-5) — residual authority of a tenant × product with no open row (the D3 rule).
      const residual = await tx.$queryRawUnsafe<Array<{ tenant_id: string; product_key: string; kind: ResidualAuthorityKind; until: Date }>>(RESIDUAL_AUTHORITY_SQL, as_of);
      // CCP-C8-PR — the unlinked receipts (absent table on a partial chain: none).
      const unlinked = (await unlinkedReceipts(tx, { tenant_id: opts.tenant_id, product_key: opts.product_key })) ?? [];
      return { subs, entitlements, flags, commands, residual, unlinked, inbox: inbox[0] ?? { failed: 0, unprocessed: 0 } };
    });

    const capsOf = new Map<string, Set<string>>();
    const nameOf = new Map<string, string | null>();
    for (const e of data.entitlements) {
      const s = capsOf.get(e.tenant_id) ?? new Set<string>();
      s.add(e.capability);
      capsOf.set(e.tenant_id, s);
      nameOf.set(e.tenant_id, e.tenant_name);
    }
    const flagsOf = new Map<string, string[]>();
    for (const f of data.flags) flagsOf.set(f.tenant_id, [...(flagsOf.get(f.tenant_id) ?? []), f.reason]);

    const subscriptions: ReconciledSubscription[] = data.subs.map((r) => {
      const terms = verifiedTerms(r);
      // CCP-PERSONAL-ARRANGED-1 P-3 — a COMP row is shown as "Comp ($0)"; the integrity and currency checks still read the version.
      const listed = priceFigure(terms, r.plan_version_id, 'PINNED_PLAN_VERSION');
      const price = r.arrangement === 'COMP' && terms !== null ? compPriceFigure(terms, r.plan_version_id) : listed;
      const expected = isProductKey(r.product_key) ? [...PRODUCT_CAPABILITIES[r.product_key]].sort() : [];
      const have = capsOf.get(r.tenant_id) ?? new Set<string>();
      const present = expected.filter((c) => have.has(c));
      const missing = expected.filter((c) => !have.has(c));
      const discrepancies: DiscrepancyCode[] = [];
      if (missing.length > 0) discrepancies.push('ENTITLEMENT_MISSING');
      if (terms === null) discrepancies.push('PLAN_VERSION_INTEGRITY');
      if (r.version_status !== 'PUBLISHED' && r.version_status !== 'RETIRED') discrepancies.push('PLAN_VERSION_NOT_PINNABLE');
      if (listed.unpriced_reason === 'NON_USD_CURRENCY' && r.arrangement !== 'COMP') discrepancies.push('PRICE_NOT_USD');
      if (r.source === 'SELF_SERVICE' && r.billing_subscription_ref === null) discrepancies.push('SELF_SERVICE_WITHOUT_PROVIDER_LINK');
      if (r.source === 'MANUAL' && r.billing_subscription_ref !== null) discrepancies.push('MANUAL_PROVIDER_LINKED');
      return {
        subscription_id: r.subscription_id,
        tenant_id: r.tenant_id,
        tenant_name: r.tenant_name,
        product_key: r.product_key,
        source: r.source,
        status: r.status,
        plan_key: r.plan_key,
        version_number: r.version_number,
        version_status: r.version_status,
        grandfathered: r.version_status === 'RETIRED',
        billing_subscription_ref: r.billing_subscription_ref,
        billing_provider: r.billing_provider,
        provider_price_ref: r.provider_price_ref,
        entitlement: { expected, present, missing },
        open_flag_reasons: [...(flagsOf.get(r.tenant_id) ?? [])].sort(),
        unconfirmed_command_ids: data.commands.filter((c) => c.tenant_id === r.tenant_id).map((c) => c.id),
        discrepancies,
        arrangement: r.arrangement,
        ...price,
      };
    });

    // Product capabilities held with no open subscription of that product ('core' is shared, never
    // product-specific). CCP-R3: the shared rule (entitlementGaps), so this list and the D3
    // ENTITLEMENT_WITHOUT_ACTIVE_SUBSCRIPTION alert agree; each gap names its residual authority.
    const products = opts.product_key === undefined ? (Object.keys(PRODUCT_CAPABILITIES) as BillableProductKey[]) : [opts.product_key];
    const entitled_without_subscription: EntitledWithoutSubscription[] = entitlementGaps({
      entitlements: data.entitlements,
      open_base: subscriptions,
      residual: data.residual.map((r) => ({ ...r, until: new Date(r.until) })),
      products,
      at: as_of,
    }).map((g) => ({ tenant_id: g.tenant_id, tenant_name: nameOf.get(g.tenant_id) ?? null, product_key: g.product_key, capabilities: g.capabilities, residual_authority: g.residual_authority, residual_authority_until: g.residual_authority_until }));

    const held_activations: HeldActivation[] = [];
    const other_open_flags: OtherOpenFlag[] = [];
    for (const f of data.flags) {
      if (f.reason !== GOVERNED_SUBSCRIPTION_OPEN) {
        other_open_flags.push({ flag_id: f.flag_id, tenant_id: f.tenant_id, reason: f.reason, provider: f.provider, subscription_ref: f.subscription_ref, detected_at: f.detected_at });
        continue;
      }
      if (opts.product_key !== undefined && f.held_product_key !== null && f.held_product_key !== opts.product_key) continue;
      const governed = data.subs.find((s) => s.tenant_id === f.tenant_id && s.source === 'MANUAL' && (f.held_product_key === null || s.product_key === f.held_product_key));
      const heldTerms = f.held_version_id === null || f.held_checksum === null ? null : verifiedTerms({ plan_version_id: f.held_version_id, content: f.held_content, content_checksum: f.held_checksum });
      const unconfirmed = data.commands
        .filter((c) => c.tenant_id === f.tenant_id && c.target_ref === f.subscription_ref)
        .map((c) => ({ id: c.id, command_kind: c.command_kind, state: c.state, change_request_id: c.change_request_id }));
      held_activations.push({
        flag_id: f.flag_id,
        tenant_id: f.tenant_id,
        tenant_name: f.tenant_name,
        product_key: f.held_product_key,
        provider: f.provider,
        subscription_ref: f.subscription_ref,
        detected_at: f.detected_at,
        intent_id: f.intent_id,
        intent_status: f.intent_status,
        governed_subscription_id: governed?.subscription_id ?? null,
        governed_plan_key: governed?.plan_key ?? null,
        held_plan_key: f.held_plan_key,
        held_price: priceFigure(heldTerms, f.held_version_id, 'CURRENT_PUBLISHED_PLAN_VERSION'),
        unconfirmed_commands: unconfirmed,
        resolution: unconfirmed.some((c) => c.state === 'PENDING_PROVIDER') ? 'PENDING_PROVIDER' : 'UNRESOLVED',
      });
    }

    const withDiscrepancy = subscriptions.filter((s) => s.discrepancies.length > 0).length;
    const failed_commands = data.commands.filter((c) => c.state === 'FAILED').length;
    const exceptions = withDiscrepancy + entitled_without_subscription.length + held_activations.length + other_open_flags.length + failed_commands + data.inbox.failed + data.unlinked.length;
    return {
      as_of,
      currency: FINANCE_CURRENCY,
      billing_provider_mode: this.providerMode(),
      tax: taxAvailability(),
      status: exceptions === 0 ? 'RECONCILED' : 'EXCEPTIONS',
      subscriptions,
      entitled_without_subscription,
      held_activations,
      other_open_flags,
      unlinked_receipts: data.unlinked,
      counts: {
        open_subscriptions: subscriptions.length,
        by_source: count(subscriptions, (s) => s.source),
        by_status: count(subscriptions, (s) => s.status),
        subscriptions_with_discrepancy: withDiscrepancy,
        discrepancies: count(subscriptions.flatMap((s) => s.discrepancies), (d) => d),
        entitled_without_subscription: entitled_without_subscription.length,
        held_activations: held_activations.length,
        other_open_flags: other_open_flags.length,
        unlinked_receipts: data.unlinked.length,
        unconfirmed_commands: data.commands.length,
        failed_commands,
        failed_inbox_events: data.inbox.failed,
        unprocessed_inbox_events: data.inbox.unprocessed,
        exceptions,
      },
    };
  }
}
