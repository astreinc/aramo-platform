import { type BillableProductKey } from '../../billing/billable-products.js';
import { type TaxAvailability } from '../../subscription/subscription-views.js';

import { type BillingProviderKey, type ProviderInvoiceState, type ProviderPortalConfigurationState } from './billing-provider.port.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of billing-status-read.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// CCP-C3 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.2 row C3; Charter §3 "Payments,
// invoices … | Stripe | Aramo SHALL mirror status only. Aramo SHALL NOT build a competing payment
// ledger"; Charter §4 L5) — READ-THROUGH invoice and payment status for a tenant's Stripe-owned
// (SELF_SERVICE) subscription, and the billing-portal configuration facts.
//
//   - Reads the provider through BILLING_PROVIDER_READ_PORT only (StripeBillingReadAdapter: GET
//     only). Nothing is written: no local table and no provider object. No figure is stored,
//     totalled or derived beyond a per-invoice payment state (no ledger).
//   - Product-scoped (MP-A2 N-11): every read names the product, and invoices are listed by the
//     product's subscription, never by billing account, so another product's invoices on the
//     same account are never read (N-12).
//   - Tenant isolation: the provider subscription must carry this tenant's id in its metadata
//     and the local billing account. Each invoice must belong to that account and subscription.
//     Any mismatch is refused as TENANT_MISMATCH, and no provider data is returned.
//   - Designed disabled states (PLATFORM-UX-1 R-13; PBD §5.2 "Stripe test mode with designed
//     disabled states"): an unconfigured provider, a live-mode key (held: Phase C runs in test
//     mode; the live-billing release authorization lifts it), no Stripe-owned subscription, and
//     a failed provider read are each an `availability` value, never a 5xx.
//   - Money (PLATFORM-UX-1 A1-4a): invoice amounts are returned only by tenantBillingStatus,
//     which serves a dedicated billing (Finance) screen. They never feed a dashboard or an
//     aggregate.

export const BILLING_STATUS_AVAILABILITY = ['AVAILABLE', 'BILLING_UNAVAILABLE', 'LIVE_MODE_HELD', 'NO_PROVIDER_SUBSCRIPTION', 'PROVIDER_UNAVAILABLE', 'TENANT_MISMATCH'] as const;

export type BillingStatusAvailability = (typeof BILLING_STATUS_AVAILABILITY)[number];

export const INVOICE_PAYMENT_STATES = ['DRAFT', 'DUE', 'OVERDUE', 'PAYMENT_FAILED', 'PAID', 'UNCOLLECTIBLE', 'VOID', 'UNKNOWN'] as const;

export type InvoicePaymentState = (typeof INVOICE_PAYMENT_STATES)[number];

export const PORTAL_CONFIGURATION_STATES = ['NOT_CONFIGURED', 'NOT_FOUND', 'INACTIVE', 'ACTIVE'] as const;

export type PortalConfigurationState = (typeof PORTAL_CONFIGURATION_STATES)[number];

export const BILLING_STATUS_DEFAULT_INVOICE_LIMIT = 12;

export const BILLING_STATUS_MAX_INVOICE_LIMIT = 50;

/**
 * The payment state of one invoice, from the provider's own status and dates only (mirror; no
 * arithmetic beyond "anything left to pay"). An open invoice with a failed collection attempt is
 * PAYMENT_FAILED. One past its due date is OVERDUE. Otherwise it is DUE.
 */
export function invoicePaymentState(inv: Pick<ProviderInvoiceState, 'provider_status' | 'amount_remaining_minor' | 'due_at' | 'attempt_count'>, now: Date): InvoicePaymentState {
  switch (inv.provider_status) {
    case 'draft':
      return 'DRAFT';
    case 'paid':
      return 'PAID';
    case 'uncollectible':
      return 'UNCOLLECTIBLE';
    case 'void':
      return 'VOID';
    case 'open':
      if (inv.amount_remaining_minor <= 0) return 'PAID';
      if (inv.due_at !== null && inv.due_at.getTime() < now.getTime()) return 'OVERDUE';
      if (inv.attempt_count > 0) return 'PAYMENT_FAILED';
      return 'DUE';
    default:
      return 'UNKNOWN';
  }
}

export interface BillingStatusInvoice extends ProviderInvoiceState {
  payment_state: InvoicePaymentState;
}

export interface TenantBillingStatus {
  tenant_id: string;
  product_key: BillableProductKey;
  availability: BillingStatusAvailability;
  provider: BillingProviderKey | null;
  mode: 'test' | 'live' | null;
  // The local Stripe-owned row the read went through (null when there is none).
  subscription: {
    id: string;
    source: string;
    status: string;
    open: boolean;
    account_ref: string;
    subscription_ref: string;
  } | null;
  // The provider's view (null unless availability is AVAILABLE).
  provider_subscription: {
    provider_status: string;
    current_period_start: Date;
    current_period_end: Date;
    cancel_at_period_end: boolean;
  } | null;
  invoices: BillingStatusInvoice[];
  // CCP-C5 — tax is a designed disabled state until Stripe Tax registration (PBD §10), on every
  // availability (no tax figure is read, derived or shown).
  tax: TaxAvailability;
  detail: string | null;
  read_at: Date;
}

export interface BillingPortalConfigurationStatus {
  provider: BillingProviderKey;
  availability: Exclude<BillingStatusAvailability, 'NO_PROVIDER_SUBSCRIPTION' | 'TENANT_MISMATCH'>;
  mode: 'test' | 'live' | null;
  // STRIPE_PORTAL_CONFIGURATION as set (null when unset).
  configuration_ref: string | null;
  // null when it could not be read (availability other than AVAILABLE, with a ref set).
  configuration_state: PortalConfigurationState | null;
  configuration: Omit<ProviderPortalConfigurationState, 'provider' | 'configuration_ref'> | null;
  detail: string | null;
  read_at: Date;
}

export class BillingStatusQueryError extends Error {
  constructor(
    public readonly code: 'UNKNOWN_PRODUCT' | 'INVALID_LIMIT',
    message: string,
  ) {
    super(message);
    this.name = 'BillingStatusQueryError';
  }
}
