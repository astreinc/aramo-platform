import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { BILLING_STATUS_MAX_INVOICE_LIMIT } from '@aramo/subscription';
import { BILLABLE_PRODUCT_KEYS, type BillableProductKey } from '@aramo/commerce-contracts';

// CCP-C3 — GET /platform/commercial/tenants/{tenant_id}/billing-status and
// GET /platform/commercial/billing-portal-configuration (platform:billing:read): READ-THROUGH
// invoice and payment status and the portal-configuration facts. READ-ONLY. The query DTO is the
// 400-shape gate. Invoice amounts are tenant-specific Finance figures (CCP-A1 Amendment A1): the
// invoice list needs platform:billing:amount:read in addition to platform:billing:read.

/**
 * CCP-C5 (PBD §5.2 row C5, §10) — tax is a designed disabled state until Stripe Tax registration.
 * Always `{ enabled: false, reason: 'STRIPE_TAX_NOT_REGISTERED' }`; no flag enables it.
 */
export interface TaxAvailabilityDto {
  enabled: false;
  reason: 'STRIPE_TAX_NOT_REGISTERED';
}

export class TenantBillingStatusQueryDto {
  @IsIn([...BILLABLE_PRODUCT_KEYS]) product_key!: BillableProductKey;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(BILLING_STATUS_MAX_INVOICE_LIMIT) invoice_limit?: number;
}

/** No parameters: the configuration id comes from STRIPE_PORTAL_CONFIGURATION only, never from the caller. */
export class BillingPortalConfigurationQueryDto {}

export interface BillingStatusInvoiceDto {
  provider: string;
  invoice_ref: string;
  number: string | null;
  subscription_ref: string | null;
  // Raw provider status (draft | open | paid | uncollectible | void).
  provider_status: string;
  // DRAFT | DUE | OVERDUE | PAYMENT_FAILED | PAID | UNCOLLECTIBLE | VOID | UNKNOWN
  payment_state: string;
  currency: string | null;
  total_minor: number;
  amount_due_minor: number;
  amount_paid_minor: number;
  amount_remaining_minor: number;
  created_at: string | null;
  due_at: string | null;
  period_start: string | null;
  period_end: string | null;
  attempt_count: number;
  next_attempt_at: string | null;
  hosted_url: string | null;
  document_url: string | null;
}

export interface TenantBillingStatusResponseDto {
  tenant_id: string;
  product_key: string;
  // AVAILABLE | BILLING_UNAVAILABLE | LIVE_MODE_HELD | NO_PROVIDER_SUBSCRIPTION | PROVIDER_UNAVAILABLE | TENANT_MISMATCH
  availability: string;
  provider: string | null;
  mode: string | null;
  subscription: { id: string; source: string; status: string; open: boolean; account_ref: string; subscription_ref: string } | null;
  provider_subscription: { provider_status: string; current_period_start: string; current_period_end: string; cancel_at_period_end: boolean } | null;
  // CCP-R3 (CCP-A1 Amendment A1, FA-4): derived for every platform:billing:read holder.
  payment_due: boolean;
  payment_overdue: boolean;
  // FA-1 / FA-5: present ONLY for a caller holding platform:billing:amount:read too.
  invoices?: BillingStatusInvoiceDto[];
  // Present (and `invoices` absent) for a caller without platform:billing:amount:read.
  amount_withheld?: 'FINANCE_SCOPE_REQUIRED';
  tax: TaxAvailabilityDto;
  detail: string | null;
  read_at: string;
}

export interface BillingPortalConfigurationResponseDto {
  provider: string;
  // AVAILABLE | BILLING_UNAVAILABLE | LIVE_MODE_HELD | PROVIDER_UNAVAILABLE
  availability: string;
  mode: string | null;
  configuration_ref: string | null;
  // NOT_CONFIGURED | NOT_FOUND | INACTIVE | ACTIVE (null when it could not be read)
  configuration_state: string | null;
  configuration: {
    active: boolean;
    is_default: boolean;
    live: boolean;
    invoice_history_enabled: boolean;
    payment_method_update_enabled: boolean;
    subscription_cancel_enabled: boolean;
    subscription_cancel_mode: string | null;
    subscription_update_enabled: boolean;
  } | null;
  detail: string | null;
  read_at: string;
}

// Aramo-CCP-Console-Refund-Request-Directive-v1_0-LOCKED §2 item 1 — the refundable payments of a
// tenant's open self-service subscription (Finance amount holders only).
export class RefundablePaymentsQueryDto {
  @IsIn([...BILLABLE_PRODUCT_KEYS]) product_key!: BillableProductKey;
}

export interface RefundablePaymentDto {
  invoice_ref: string;
  number: string | null;
  payment_ref: string | null;
  currency: string | null;
  amount_paid_minor: number;
  created_at: string | null;
  period_start: string | null;
  period_end: string | null;
  refunded_minor: number | null;
  reserved_minor: number | null;
  disputed_lost_minor: number | null;
  remainder_minor: number | null;
  refusal: string | null;
  live: boolean;
}

export interface RefundablePaymentsResponseDto {
  tenant_id: string;
  product_key: string;
  availability: string;
  mode: 'test' | 'live' | null;
  subscription_id: string | null;
  payments: RefundablePaymentDto[];
  detail: string | null;
  read_at: string;
}
