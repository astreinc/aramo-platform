import { type StoreBillingProviderKey, isWebBillingProvider } from '../billing-provider.port.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of store-billing.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// Aramo Sign Mobile M-A12 W1-G (LOCKED) with Amendment A1 — buying a Sign plan with only the native app.
//
//   intent    a purchase intent (subscription."CheckoutIntent", provider APP_STORE | GOOGLE_PLAY) for one
//             pinned store product of a plan of the caller's tenant kind. Its id is the appAccountToken
//             (iOS) / obfuscatedExternalAccountId (Android) the app passes to the store, so every store
//             transaction carries the tenant binding.
//   verify    server-side and authoritative: Apple — the signed transaction's x5c chain to Apple Root CA
//             G3, bundle, environment, appAccountToken; Google — subscriptionsv2.get for our package and
//             the obfuscated account id. The state applied is RE-FETCHED from the store and applied by the
//             existing lifecycle (one status machine, the activation guards, the subscribing-owner role).
//             Idempotent on the store reference. A purchase bound to another tenant → bound elsewhere.
//   restore   the same verification for the transactions / tokens the device holds.
//   notify    App Store Server Notifications v2 and Google RTDN → the existing webhook inbox; the inbox
//             re-fetches the store state (never the payload's).
// A1-2 — the purchaser must manage billing and be the tenant's ONLY active member; PERSONAL buys
// Personal plans only, BUSINESS Business self-service plans only (A5). W1-G item 5 — an open Stripe or
// governed subscription refuses a store purchase (billing_managed_elsewhere), and the lifecycle refuses
// a Stripe checkout while a store subscription is open. Dark unless SIGN_STORE_BILLING_ENABLED=1.
// Receipts, JWS, purchase tokens and keys are never logged.

export const TENANT_MEMBERSHIP_PORT = 'TENANT_MEMBERSHIP_PORT';

/** A1-2 — the tenant's active members (identity lives in the service layer). */
export interface TenantMembershipPort {
  activeMemberCount(tenant_id: string): Promise<number>;
}

export type StorePlatform = 'ios' | 'android';

export type StorePurchaseBlockReason = 'store_billing_disabled' | 'not_billing_manager' | 'store_purchase_seats_unsupported' | 'billing_managed_elsewhere';

export type StoreRefusalReason =
  | StorePurchaseBlockReason
  | 'store_purchase_bound_elsewhere'
  | 'store_purchase_invalid'
  | 'store_product_not_available'
  | 'domain_verification_required';

export const STATUS: Record<StoreRefusalReason, number> = {
  store_billing_disabled: 503,
  not_billing_manager: 403,
  store_purchase_seats_unsupported: 409,
  billing_managed_elsewhere: 409,
  store_purchase_bound_elsewhere: 409,
  store_purchase_invalid: 422,
  store_product_not_available: 409,
  domain_verification_required: 409,
};

export class StoreBillingRefusedError extends Error {
  readonly status: number;
  constructor(
    public readonly reason: StoreRefusalReason,
    public readonly detail?: string,
  ) {
    super(`store purchase refused: ${reason}${detail !== undefined ? ` (${detail})` : ''}`);
    this.name = 'StoreBillingRefusedError';
    this.status = STATUS[reason];
  }
}

export interface StoreCaller {
  tenant_id: string;
  user_id: string;
  tenant_kind: string;
  /** The caller holds billing management (sign:billing:manage). */
  can_manage: boolean;
  /** PERSONAL: Personal authoring is open for the tenant (a bound Personal tenant). */
  personal_open: boolean;
}

export interface StoreAccountView {
  // India Billing §4.8 — RAZORPAY is a web gateway, managed on the web like STRIPE.
  managed_by: 'STRIPE' | 'RAZORPAY' | 'APP_STORE' | 'GOOGLE_PLAY' | null;
  store_purchase_eligible: boolean;
  store_purchase_block_reason: StorePurchaseBlockReason | null;
  manage_url: string | null;
}

export interface StorePlanOffer {
  store_products: { platform: StorePlatform; product_id: string; interval: 'MONTH' | 'YEAR' }[];
  regional_prices: { country: string; currency: string; amount_minor: number; interval: 'MONTH' | 'YEAR' }[];
}

export function storeProviderOf(platform: StorePlatform): StoreBillingProviderKey {
  return platform === 'ios' ? 'APP_STORE' : 'GOOGLE_PLAY';
}

/** A1-2 / W1-G item 5 — the decision, pure (ordered: disabled, manager, managed elsewhere, seats). */
export function storePurchaseBlock(input: {
  enabled: boolean;
  can_manage: boolean;
  tenant_kind: string;
  personal_open: boolean;
  open: { source: string; billing_provider: string | null } | null;
  active_members: number | null;
}): StorePurchaseBlockReason | null {
  if (!input.enabled) return 'store_billing_disabled';
  if (!input.can_manage || (input.tenant_kind === 'PERSONAL' && !input.personal_open)) return 'not_billing_manager';
  if (input.open !== null) {
    // India Billing §4.8 — any web gateway (Stripe, Razorpay) manages the plan on the web.
    if (input.open.source === 'SELF_SERVICE' && isWebBillingProvider(input.open.billing_provider)) return 'billing_managed_elsewhere';
    // An open governed (MANUAL) subscription is managed by Aramo (the rows passed in are open).
    if (input.open.source === 'MANUAL') return 'billing_managed_elsewhere';
  }
  if (input.active_members !== 1) return 'store_purchase_seats_unsupported';
  return null;
}
