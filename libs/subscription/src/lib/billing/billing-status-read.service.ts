import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  assertProductKey,
  type BillableProductKey,
  type TaxAvailability,
  BILLING_PROVIDER_READ_PORT,
  type BillingProviderKey,
  type BillingProviderReadPort,
  type ProviderInvoiceState,
  type ProviderPortalConfigurationState,
  taxAvailability,
  BILLING_STATUS_DEFAULT_INVOICE_LIMIT,
  BILLING_STATUS_MAX_INVOICE_LIMIT,
  invoicePaymentState,
  TenantBillingStatus,
  BillingPortalConfigurationStatus,
  BillingStatusQueryError,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';

import { liveStripeBillingHeld } from './live-billing-switch.js';

@Injectable()
export class BillingStatusReadService {
  private readonly log = new Logger(BillingStatusReadService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(BILLING_PROVIDER_READ_PORT) private readonly reader: BillingProviderReadPort,
  ) {}

  private gate(): { availability: 'BILLING_UNAVAILABLE' | 'LIVE_MODE_HELD'; mode: 'test' | 'live' | null; detail: string } | null {
    if (!this.reader.isConfigured()) return { availability: 'BILLING_UNAVAILABLE', mode: null, detail: 'the billing provider is not configured for this service' };
    // Stripe API Upgrade directive v1.0 §4 Q2 — a live-mode key is read only with the live switch on.
    if (liveStripeBillingHeld(this.reader.mode())) {
      return { availability: 'LIVE_MODE_HELD', mode: 'live', detail: 'provider reads run in test mode only until the live-billing release is authorized' };
    }
    return null;
  }

  async tenantBillingStatus(tenant_id: string, product_key: unknown, opts: { invoice_limit?: number; now?: Date } = {}): Promise<TenantBillingStatus> {
    let product: BillableProductKey;
    try {
      product = assertProductKey(product_key);
    } catch (err) {
      throw new BillingStatusQueryError('UNKNOWN_PRODUCT', (err as Error).message);
    }
    const limit = opts.invoice_limit ?? BILLING_STATUS_DEFAULT_INVOICE_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > BILLING_STATUS_MAX_INVOICE_LIMIT) {
      throw new BillingStatusQueryError('INVALID_LIMIT', `invoice_limit must be an integer 1..${BILLING_STATUS_MAX_INVOICE_LIMIT}`);
    }
    const now = opts.now ?? new Date();
    const base: TenantBillingStatus = {
      tenant_id,
      product_key: product,
      availability: 'AVAILABLE',
      provider: null,
      mode: null,
      subscription: null,
      provider_subscription: null,
      invoices: [],
      tax: taxAvailability(),
      detail: null,
      read_at: now,
    };

    const gated = this.gate();
    if (gated !== null) return { ...base, ...gated };
    base.provider = this.reader.provider;
    base.mode = this.reader.mode();

    // The tenant's Stripe-owned row for this product: the open one, else the most recent.
    const where = { tenant_id, product_key: product, source: 'SELF_SERVICE', billing_account_ref: { not: null }, billing_subscription_ref: { not: null } };
    const row =
      (await this.prisma.tenantSubscription.findFirst({ where: { ...where, ended_at: null }, orderBy: { started_at: 'desc' } })) ??
      (await this.prisma.tenantSubscription.findFirst({ where, orderBy: { started_at: 'desc' } }));
    if (row === null || row.billing_account_ref === null || row.billing_subscription_ref === null) {
      return { ...base, availability: 'NO_PROVIDER_SUBSCRIPTION', detail: 'no Stripe-owned subscription for this product (governed and contract subscriptions are not invoiced through the provider)' };
    }
    const subscription = {
      id: row.id,
      source: row.source,
      status: row.status,
      open: row.ended_at === null,
      account_ref: row.billing_account_ref,
      subscription_ref: row.billing_subscription_ref,
    };

    try {
      const ps = await this.reader.retrieveSubscription(subscription.subscription_ref);
      if (ps.tenant_id !== tenant_id || ps.account_ref !== subscription.account_ref || ps.subscription_ref !== subscription.subscription_ref) {
        this.log.warn(`CCP-C3 tenant mismatch on provider subscription ${subscription.subscription_ref} (tenant ${tenant_id})`);
        return { ...base, subscription, availability: 'TENANT_MISMATCH', detail: 'the provider subscription does not belong to this tenant and billing account' };
      }
      const invoices = await this.reader.listSubscriptionInvoices(subscription.subscription_ref, limit);
      if (invoices.some((i) => i.account_ref !== subscription.account_ref || i.subscription_ref !== subscription.subscription_ref)) {
        this.log.warn(`CCP-C3 tenant mismatch on an invoice of ${subscription.subscription_ref} (tenant ${tenant_id})`);
        return { ...base, subscription, availability: 'TENANT_MISMATCH', detail: 'a provider invoice does not belong to this tenant and billing account' };
      }
      return {
        ...base,
        subscription,
        provider_subscription: {
          provider_status: ps.provider_status,
          current_period_start: ps.current_period_start,
          current_period_end: ps.current_period_end,
          cancel_at_period_end: ps.cancel_at_period_end,
        },
        invoices: invoices.slice(0, limit).map((i) => ({ ...i, payment_state: invoicePaymentState(i, now) })),
      };
    } catch (err) {
      return { ...base, subscription, availability: 'PROVIDER_UNAVAILABLE', detail: (err as Error).message.slice(0, 300) };
    }
  }

  async portalConfigurationStatus(opts: { now?: Date } = {}): Promise<BillingPortalConfigurationStatus> {
    const now = opts.now ?? new Date();
    const configuration_ref = process.env['STRIPE_PORTAL_CONFIGURATION']?.trim() || null;
    const base: BillingPortalConfigurationStatus = {
      provider: this.reader.provider,
      availability: 'AVAILABLE',
      mode: null,
      configuration_ref,
      configuration_state: null,
      configuration: null,
      detail: null,
      read_at: now,
    };
    const gated = this.gate();
    if (gated !== null) return { ...base, ...gated, configuration_state: configuration_ref === null ? 'NOT_CONFIGURED' : null };
    base.mode = this.reader.mode();
    if (configuration_ref === null) {
      return { ...base, configuration_state: 'NOT_CONFIGURED', detail: 'STRIPE_PORTAL_CONFIGURATION is not set (commitment plans are refused the portal)' };
    }
    try {
      const c = await this.reader.retrievePortalConfiguration(configuration_ref);
      if (c === null) return { ...base, configuration_state: 'NOT_FOUND', detail: 'the provider has no portal configuration with this id' };
      const configuration = {
        active: c.active,
        is_default: c.is_default,
        live: c.live,
        invoice_history_enabled: c.invoice_history_enabled,
        payment_method_update_enabled: c.payment_method_update_enabled,
        subscription_cancel_enabled: c.subscription_cancel_enabled,
        subscription_cancel_mode: c.subscription_cancel_mode,
        subscription_update_enabled: c.subscription_update_enabled,
      };
      return { ...base, configuration_state: c.active ? 'ACTIVE' : 'INACTIVE', configuration };
    } catch (err) {
      return { ...base, availability: 'PROVIDER_UNAVAILABLE', detail: (err as Error).message.slice(0, 300) };
    }
  }
}
