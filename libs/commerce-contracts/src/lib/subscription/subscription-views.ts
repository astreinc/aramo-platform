// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 / S3 — the subscription read views, database-free: the shapes the
// S3 subscription read contracts carry (account, allowance, capacity, template plan, free Personal ensure,
// billing region). Moved verbatim from libs/subscription (no re-export there), so commerce-service and every
// contract caller share one definition.

// moved from libs/commerce-contracts/src/lib/commerce-model/billing/billing-provider.port.ts
export const WEB_BILLING_PROVIDERS = ['STRIPE', 'RAZORPAY'] as const;

export type WebBillingProviderKey = (typeof WEB_BILLING_PROVIDERS)[number];

// moved from libs/commerce-contracts/src/lib/commerce-model/plan-version.ts
export const BILLING_TERMS = ['MONTHLY', 'ANNUAL_COMMIT'] as const;

export type BillingTerm = (typeof BILLING_TERMS)[number];

/** Per-seat pricing — the price unit of a version as the APIs present it. */
export type PlanPriceUnit = 'ACCOUNT' | 'SEAT';

// moved from libs/commerce-contracts/src/lib/commerce-model/billing/tax-availability.ts
export const TAX_NOT_ENABLED_REASON = 'STRIPE_TAX_NOT_REGISTERED' as const;

export interface TaxAvailability {
  readonly enabled: false;
  readonly reason: typeof TAX_NOT_ENABLED_REASON;
}

// moved from libs/subscription/src/lib/allowance.service.ts
// Personal Free v1.1 §4 — DAILY_LIMIT_REACHED: the plan's day-window cap (a plan
// without a window row never returns it).
export type AllowanceUnavailableReason = 'NOT_SUBSCRIBED' | 'LIMIT_REACHED' | 'DAILY_LIMIT_REACHED';

export interface AllowanceWindowStatus {
  readonly window: 'DAY';
  readonly limit: number;
  readonly used: number;
  readonly remaining: number;
  // When the oldest counted send leaves the window (null while under the cap).
  readonly next_available_at: Date | null;
}

export type AllowanceThreshold = 'OK' | 'WARNING' | 'EXHAUSTED';

export interface AllowanceStatus {
  readonly subscribed: true;
  readonly plan_key: string;
  readonly allowance_key: string;
  // A1 — null when the plan is unlimited (no numeric ceiling; usage still metered).
  readonly limit: number | null;
  readonly unlimited: boolean;
  readonly used: number;
  readonly remaining: number | null;
  readonly period_start: Date;
  readonly period_end: Date;
  readonly threshold: AllowanceThreshold;
  // Personal Free v1.1 §4 — present only when the plan has a day-window cap.
  readonly daily?: AllowanceWindowStatus;
}

// Aramo Sign launch — why a tenant cannot send: no open subscription, or the open
// one is not in a sending state (payment past due beyond grace, incomplete, ended).
export type UnsubscribedState = 'NONE' | 'PAST_DUE' | 'INCOMPLETE' | 'CANCELED';

export type AllowanceReadResult =
  | AllowanceStatus
  | { readonly subscribed: false; readonly allowance_key: string; readonly state?: UnsubscribedState };

export type ReserveResult =
  | { readonly ok: true; readonly already: boolean; readonly status: AllowanceStatus }
  | { readonly ok: false; readonly reason: AllowanceUnavailableReason; readonly status: AllowanceReadResult };

// moved from libs/subscription/src/lib/capacity.service.ts
export type CapacityRefusal = 'NOT_SUBSCRIBED' | 'CAPACITY_EXCEEDED';

export interface CapacityStatus {
  capacity_key: string;
  limit: number | null;
  unlimited: boolean;
  used: number;
}

export type CapacityReserveResult =
  | { ok: true; already: boolean; status: CapacityStatus }
  | { ok: false; reason: CapacityRefusal; status: CapacityStatus | null };

// moved from libs/subscription/src/lib/sign-template-entitlement.service.ts
export type SignTemplateEntitlement =
  | { kind: 'NOT_SUBSCRIBED' }
  | { kind: 'NONE'; plan_key: string; reason: 'free_plan' | 'subscription_inactive' }
  | { kind: 'INCLUDED'; plan_key: string };

// moved from libs/subscription/src/lib/free-personal-subscription.ts
export type PersonalSignupMode = 'off' | 'invite' | 'open';

export type FreeSubscriptionRefusal = 'personal_mode_off' | 'tenant_not_personal' | 'tenant_not_active' | 'plan_missing';

export type EnsureFreeResult =
  | { readonly ok: true; readonly opened: boolean; readonly subscription_id: string; readonly source: string }
  | { readonly ok: false; readonly reason: FreeSubscriptionRefusal };

// moved from libs/commerce-contracts/src/lib/commerce-model/billing/region/billing-region.view.ts
export const PRICE_TAX_MODES = ['UNSET', 'INCLUSIVE', 'EXCLUSIVE'] as const;

/** Whether a configured price already includes tax. Recorded only; nothing computes tax (CCP-C5). */
export type PriceTaxMode = (typeof PRICE_TAX_MODES)[number];

export interface SellingEntityView {
  id: string;
  key: string;
  display_name: string;
  legal_name: string;
  country: string;
  active: boolean;
}

export interface BillingRegionView {
  country: string;
  gateway: WebBillingProviderKey;
  currency: string;
  enabled: boolean;
  personal_web_enabled: boolean;
  business_web_enabled: boolean;
  price_tax_mode: PriceTaxMode;
  selling_entity: SellingEntityView;
}

// moved from libs/subscription/src/lib/billing/subscription-lifecycle.service.ts
export interface SubscriptionView {
  plan_key: string;
  plan_name: string;
  source: string;
  status: string;
  sending: boolean;
  started_at: Date;
  ended_at: Date | null;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  grace_until: Date | null;
  billing_managed: boolean;
  // CCP-PERSONAL-ARRANGED-1 P-7 — the plan is arranged with Aramo (a governed row with an arrangement, COMP or
  // AGREED): no price, commitment or term is derived from the plan version for it (those fields are null).
  arranged: boolean;
  // A1 — the commitment term and its cancellation flag (separate from the
  // monthly invoice period), and the plan-eligibility state.
  commitment_months: number | null;
  // Sign Monthly and Annual-Commitment Pricing v1.0 — the billing term (a legacy row: its version's derived term).
  term: BillingTerm | null;
  commitment_end: Date | null;
  cancel_requested_within_commitment: boolean;
  eligibility_state: string | null;
  list_price: { amount_minor: number; currency: string; interval: string | null } | null;
  features: { feature_key: string; enabled: boolean; available: boolean }[];
  // Post-termination export access, only when the (legal-pending) window is configured.
  export_access_until: Date | null;
}

export interface AccountView {
  subscription: SubscriptionView | null;
  allowance: AllowanceReadResult;
  storage: CapacityStatus | null;
  billing_available: boolean;
  // CCP-C5 — tax is a designed disabled state until Stripe Tax registration (PBD §10).
  tax: TaxAvailability;
  // Sign Business per-seat pricing (directive v1.0 §3.3.4) — the shown subscription's pinned price unit (null: none).
  price_unit: PlanPriceUnit | null;
}
