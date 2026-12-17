import { LEGAL_DOCUMENTS, effectiveLegalDocument, type LegalDocumentVersion } from '../../legal/legal-documents.js';
import { type BillingRegionView, type BillingTerm, type PlanPriceUnit, type WebBillingProviderKey } from '../../subscription/subscription-views.js';
import { billingTermOf, defaultBillingTerm, hasExplicitTerms, type PlanVersionBillingTerm, type PlanVersionContent } from '../plan-version.js';

import { type BillingSegment, type RegionSellRefusal } from './region/billing-region.view.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free contract of subscription-lifecycle.service.ts (types, refusals, constants
// and pure helpers), split out so non-owner callers import it from @aramo/commerce-contracts.

// Aramo Sign launch — the subscription lifecycle (Final Implementation
// Authorization: commercial authority). Stripe is authoritative for payment
// events; Aramo is authoritative for the effective entitlement.
//
//   checkout  → a CheckoutIntent records WHO (tenant, user, plan) started it;
//               the browser never asserts payment.
//   webhook   → signature verified by the provider adapter; each event is
//               processed at most once (BillingEvent); the subscription is
//               RE-FETCHED from the provider under a per-tenant lock, so a late
//               or reordered event can never apply an older state.
//   activate  → the first sending state opens a SELF_SERVICE subscription and
//               ends an open DEVELOPMENT one in the same tx. It NEVER ends an open
//               governed (MANUAL) subscription: that activation is held (CCP-A6,
//               Conversion Rule C-6/C-7). The caller grants the subscribing-owner
//               role (identity lives in the service layer, not here).
//   reconcile → open provider-linked subscriptions are re-fetched periodically
//               (missed webhooks heal).
// In-flight signing is never gated by any of this: only NEW sends read the
// subscription (AllowanceService.reserve).
//
// Commercial Plans Amendment A1 — the four-plan catalog (Personal Free INACTIVE,
// Business Standard, Business Professional eligibility-bound to ATS, Enterprise
// contact-sales and unconfigured); the commitment term is tracked apart from the
// monthly invoice period (a cancellation inside it is flagged, never treated as
// month-to-month); eligibility lapses are surfaced, never auto-downgraded;
// checkout records accepted terms, and LIVE-mode checkout needs APPROVED terms.
//
// Sign Signup Amendment A1 (Organization Details, US only) §2.6 — checkout needs
// an ELIGIBLE organization profile (OrganizationBillingProfilePort; unbound →
// refused) and locks the tenant's profile to the US; Aramo creates / updates the
// provider billing account from that profile (TenantBillingAccount) and Checkout
// runs on it. Activation guard: every sync re-reads the provider's billing
// country; anything but US never opens or (re)activates a subscription — the
// event is kept as IGNORED evidence and a BillingReconciliationFlag is raised
// (resolved by a later US sync).
//
// Domain-Enforcement P3 §4 (sending gate, ruling 5) — a NEW self-service
// subscription needs the tenant's email-domain claim to be AUTHORITATIVE: checked
// at checkout start (DOMAIN_VERIFICATION_REQUIRED) and at activation, beside the
// A1 country guard (hold + a 'domain_not_authoritative' reconciliation flag,
// resolved by a later sync once authoritative). MANUAL subscriptions and the
// shared send path are not gated here.
//
// CCP-A4 (MP-A2 N-9, N-11, N-12) — product context is explicit on every operation that
// resolves or mutates a subscription (a required BillableProductKey, no defaulting overload):
// catalog, account, subscribing-owner lookup, checkout, portal, webhook application,
// eligibility refresh and reconciliation. Only the product's open BASE subscription is
// read, ended or replaced; a provider subscription or checkout of another product is
// IGNORED and left untouched; a provider price resolves only to a plan of the same
// product (the composite FK refuses a cross-product plan at the DB as well).
//
// CCP-A5 (MP-A2 N-17, N-18; Charter D3) — every subscription is pinned to a plan VERSION
// (plan_version_id). Terms (commitment, eligibility, list price, features) are read from the
// pinned version; the catalog and checkout read the plan's current PUBLISHED version. The
// provider price is pinned to the version (PlanVersionPrice) with STRIPE_PLAN_PRICES as the
// cutover fallback (provider-price.ts). planForPrice resolves a VERSION. A provider-side plan
// change re-pins plan_version_id under a named reason, and the DB trigger records it
// (SubscriptionVersionPinEvent); an env-mapped price of the SAME plan keeps the row's version
// (grandfathering: the env cannot tell versions apart).
//
// CCP-A6 (Aramo-CCP-Sign-Billing-Manual-Subscription-Conversion-Rule-v1_0-LOCKED, rulings D2/H5)
// — a self-service checkout never ends a governed (MANUAL) subscription, at both points:
//   checkout  C-1/C-2: refused (GOVERNED_SUBSCRIPTION_OPEN) while the tenant holds an open
//             governed row of the product. The decision is taken UNDER the shared billing lock in
//             the transaction that creates the CheckoutIntent (an early read only fails fast before
//             any provider side effect). The checkout session stays outside it (C-3). The
//             open self-service refusal (ALREADY_SUBSCRIBED) is preserved (C-5).
//   webhook   C-6/C-7: an activation that would end an open governed row is HELD — no
//             SELF_SERVICE row, the governed row unchanged, a 'governed_subscription_open'
//             reconciliation flag, the event recorded IGNORED, the CheckoutIntent kept CREATED —
//             also for a CheckoutIntent created before this rule. C-9: a later sync resolves the
//             flag only when the conflict is gone. C-10: the hold composes with the country and
//             domain holds; each reason keeps its own open flag.
//   No release exists until CCP-C2 (C-11/C-12): every such checkout is refused or held.
//
// CCP-C1 (PBD §5.2 row C1; Conversion Rule C-22, C-23) — the transaction that applies a provider
// state (webhook or re-fetch) also CONFIRMS the Stripe commands whose effect that state shows
// (billing-provider-command.ts), so a command is pending-provider until the confirming state is
// APPLIED, never on its own local commit. A checkout.session.expired event re-fetches the session:
// an expired session moves its CREATED CheckoutIntent to EXPIRED and confirms an expire command.
// The A6 hold above is unchanged (the confirmation runs after it, in the same transaction).
//
// CCP-C2 (PBD §5.2 row C2; Conversion Rule C-11…C-15) — the governed conversion, through an applied
// CONVERSION change request only (CommercialConversionLedger, bound by SubscriptionModule):
//   checkout  C-1 exception: an unconsumed, unexpired release of the governed row for exactly this
//             plan version admits ONE checkout; the release is consumed (bound to the CheckoutIntent)
//             in the locked transaction that creates the intent. Without one: refused as before.
//   webhook   C-12: a provider-confirmed SENDING activation bound by a valid release ends the
//             governed row and opens the SELF_SERVICE row in this ONE locked transaction (linked,
//             audited). An expired / non-matching release, or no release, falls back to the A6 hold.
//   end       C-13: the transaction that applies a provider-confirmed end and confirms the C1 cancel
//             command also opens the governed MANUAL row of the pending self-service → governed
//             conversion (or records APPLY_FAILED on a failed re-check).
// Unbound (no ledger): every path behaves exactly as in A6 / C1.

export const PAST_DUE_GRACE_DAYS_DEFAULT = 7;

export type BillingRefusal =
  | 'BILLING_UNAVAILABLE'
  | 'PLAN_NOT_SELLABLE'
  | 'PLAN_NOT_ELIGIBLE'
  | 'TERMS_NOT_ACCEPTED'
  | 'TERMS_NOT_APPROVED'
  | 'PORTAL_NOT_CONFIGURED'
  | 'ALREADY_SUBSCRIBED'
  | 'NO_BILLING_ACCOUNT'
  | 'ORGANIZATION_PROFILE_REQUIRED'
  | 'DOMAIN_VERIFICATION_REQUIRED'
  // CCP-A6 (Conversion Rule C-1, C-4) — the tenant holds an open governed (MANUAL) subscription
  // of the product; self-service checkout is refused (a conversion is a governed change request).
  | 'GOVERNED_SUBSCRIPTION_OPEN'
  // Sign Catalog v2 §4.3 (P-4) — a PERSONAL plan is sold only to a PERSONAL tenant, and a
  // BUSINESS plan never to one.
  | 'PLAN_TENANT_KIND_MISMATCH'
  // M-A12 W1-G item 5 — the tenant's plan is billed by another channel (a store subscription
  // refuses a Stripe checkout, and the reverse): `billing_managed_elsewhere`.
  | 'BILLING_MANAGED_ELSEWHERE'
  // Sign Business per-seat pricing (directive v1.0 §3.3) — `seats` given for a plan priced per account,
  // or out of range (422 seats_not_applicable).
  | 'SEATS_NOT_APPLICABLE'
  // India Billing Regions + Razorpay (directive v1.0 §4.4, §4.9) — the account's country has no billing
  // region selling this segment (region unknown, OFF, or its segment switch OFF). The detail is the
  // RegionSellRefusal. A Business tenant is refused as ORGANIZATION_PROFILE_REQUIRED instead (the
  // existing organization_country_not_supported / organization_profile_incomplete UX).
  | 'BILLING_REGION_NOT_SELLABLE'
  // Sign Monthly and Annual-Commitment Pricing v1.0 §3.3 — the checkout named a billing term the plan's
  // published version does not sell on this channel (e.g. ANNUAL_COMMIT on a single-term version, or on
  // Razorpay, which sells the default term only): 422 term_not_available.
  | 'TERM_NOT_AVAILABLE';

/**
 * India Billing (directive v1.0 §4.4, ruling Q6) — the web gateway a checkout routes to. `region` is null
 * on the legacy route (no country port or region store bound: Stripe, with the US-only guards).
 */
export type CheckoutRoute =
  | { ok: true; gateway: WebBillingProviderKey; region: BillingRegionView | null; country: string | null }
  | { ok: false; reason: RegionSellRefusal; country: string | null };

/** Sign Business per-seat pricing — the seats a checkout or a seat change may name. */
export const MAX_SEATS = 1000;

export function validSeatCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= MAX_SEATS;
}

/** A1 §2.6 — the activation-guard reason (BillingReconciliationFlag.reason). */
export const BILLING_COUNTRY_NOT_SUPPORTED = 'billing_country_not_supported';

export const BILLING_COUNTRY_ALLOWED = 'US';

/** P3 §4 — the domain activation-guard reason (BillingReconciliationFlag.reason). */
export const DOMAIN_NOT_AUTHORITATIVE = 'domain_not_authoritative';

/**
 * Sign Catalog v2 §4.3 (P-4) — the tenant kind a plan is sold to. Fail closed: a PERSONAL tenant
 * buys only a plan marked PERSONAL; a BUSINESS tenant never buys one.
 */
export function planMatchesTenantKind(plan_tenant_kind: string | null, tenant_kind: string): boolean {
  return tenant_kind === 'PERSONAL' ? plan_tenant_kind === 'PERSONAL' : plan_tenant_kind !== 'PERSONAL';
}

/**
 * Sign Catalog v2 §4.3 — the terms a checkout accepts: the Personal Terms for a PERSONAL tenant.
 * ToS v2.0 — once `sign.terms_of_service` has an effective version (the combined Business +
 * Personal terms), a PERSONAL tenant accepts it instead (the Personal Terms are retired).
 */
export function checkoutTermsDocument(
  tenant_kind: string,
  registry: readonly LegalDocumentVersion[] = LEGAL_DOCUMENTS,
  now: Date = new Date(),
): 'sign.terms_of_service' | 'sign.personal_terms_of_service' {
  if (tenant_kind !== 'PERSONAL') return 'sign.terms_of_service';
  return effectiveLegalDocument('sign.terms_of_service', registry, now) !== null ? 'sign.terms_of_service' : 'sign.personal_terms_of_service';
}

export function formatMinor(amount_minor: number, currency: string): string {
  return currency.toUpperCase() === 'USD' ? `$${(amount_minor / 100).toFixed(2)}` : `${(amount_minor / 100).toFixed(2)} ${currency.toUpperCase()}`;
}

/**
 * Sign Catalog v2 §4.3 — the automatic-renewal disclosure shown at the provider checkout's submit
 * button for a Personal plan: the price, the commitment, renewal and how cancellation works. It
 * states the self-service rules as built (DR-C2-1: no early cancellation inside the commitment;
 * an at-period-end cancel from the last commitment month; month to month afterwards).
 */
export function personalCheckoutDisclosure(terms: {
  list_price_minor: number | null;
  currency: string | null;
  billing_interval: string | null;
  commitment_months: number | null;
  // Billing terms (Q2) — the MONTHLY price an ANNUAL_COMMIT term continues at after its commitment (explicit terms only).
  after_commitment_price_minor?: number | null;
}): string | null {
  if (terms.list_price_minor === null || terms.currency === null) return null;
  const interval = (terms.billing_interval ?? 'MONTH').toUpperCase() === 'YEAR' ? 'year' : 'month';
  const price = `${formatMinor(terms.list_price_minor, terms.currency)} per ${interval}, charged each ${interval} until you cancel.`;
  const after =
    terms.after_commitment_price_minor !== undefined && terms.after_commitment_price_minor !== null
      ? ` After the commitment it continues month to month at ${formatMinor(terms.after_commitment_price_minor, terms.currency)} per month; you can cancel any time and it ends at the end of the current month.`
      : ` After the commitment, you can cancel any time and it ends at the end of the current ${interval}.`;
  const commitment =
    terms.commitment_months !== null
      ? ` This plan has a ${terms.commitment_months}-month commitment: it renews automatically each ${interval}, and you can cancel online from the last month of the commitment so it ends at the end of that month.${after}`
      : ` It renews automatically each ${interval}; you can cancel online any time and it ends at the end of the current ${interval}.`;
  return `${price}${commitment} No refunds for partial periods. When it ends, your account returns to the Free plan.`;
}

/** Stripe Checkout's limit on `custom_text[submit][message]` (characters). */
export const CHECKOUT_SUBMIT_MESSAGE_MAX = 1200;

/**
 * Remaining-Work Consolidated Directive (32e5e3e1) A1 — the renewal disclosure shown at the provider
 * checkout's submit button for a Business plan. It states the model in force (ToS v2.0 B5.1, Lead
 * Q4 ruling): a commitment billed monthly, then month to month until cancelled in the billing
 * settings, a cancellation taking effect at the end of the current monthly period. Only a monthly
 * plan has approved wording; any other interval shows none (null).
 */
export function businessCheckoutDisclosure(terms: {
  billing_interval: string | null;
  commitment_months: number | null;
  currency?: string | null;
  // Billing terms (Q2) — the MONTHLY price an ANNUAL_COMMIT term continues at after its commitment (explicit terms only).
  after_commitment_price_minor?: number | null;
}): string | null {
  if ((terms.billing_interval ?? 'MONTH').toUpperCase() !== 'MONTH') return null;
  const at =
    terms.after_commitment_price_minor !== undefined && terms.after_commitment_price_minor !== null && terms.currency !== undefined && terms.currency !== null
      ? ` at the monthly price (${formatMinor(terms.after_commitment_price_minor, terms.currency)})`
      : '';
  const start =
    terms.commitment_months !== null
      ? `Your plan starts with a ${terms.commitment_months}-month commitment, billed monthly. After that it continues${at}`
      : 'Your plan is billed monthly and continues';
  return `${start} month to month until you cancel in your billing settings; a cancellation takes effect at the end of the current monthly period.`;
}

/**
 * Sign Monthly and Annual-Commitment Pricing v1.0 §3.5 — the disclosure facts of the CHOSEN term. A version
 * without explicit terms discloses its plan fields exactly as before.
 */
export function checkoutDisclosureTerms(content: Pick<PlanVersionContent, 'plan' | 'terms'>, chosen: PlanVersionBillingTerm, explicit: boolean) {
  const p = content.plan;
  if (!explicit) return { list_price_minor: p.list_price_minor, currency: p.currency, billing_interval: p.billing_interval, commitment_months: p.commitment_months };
  return {
    list_price_minor: chosen.list_price_minor,
    currency: p.currency,
    billing_interval: 'MONTH',
    commitment_months: chosen.commitment_months,
    after_commitment_price_minor: chosen.term === 'ANNUAL_COMMIT' ? (billingTermOf(content, 'MONTHLY')?.list_price_minor ?? null) : null,
  };
}

/**
 * Sign Monthly and Annual-Commitment Pricing v1.0 — the commitment (months) a subscription row is held to:
 * a monthly store row none (M-A12 A1-1); a row sold on a term its term's commitment; a legacy row (no term)
 * its pinned version's plan commitment, as before.
 */
export function subscriptionCommitmentMonths(row: { term?: string | null; store_interval?: string | null }, content: Pick<PlanVersionContent, 'plan' | 'terms'>): number | null {
  if (row.store_interval === 'MONTH') return null;
  if (row.term === 'MONTHLY' || row.term === 'ANNUAL_COMMIT') return billingTermOf(content, row.term)?.commitment_months ?? null;
  return content.plan.commitment_months;
}

/** The billing term a subscription row is on: its own, else (legacy) its version's derived default term. */
export function subscriptionTerm(row: { term?: string | null; store_interval?: string | null }, content: Pick<PlanVersionContent, 'plan' | 'terms'>): BillingTerm | null {
  if (row.term === 'MONTHLY' || row.term === 'ANNUAL_COMMIT') return row.term;
  if (row.store_interval === 'MONTH') return 'MONTHLY';
  return defaultBillingTerm(content)?.term ?? null;
}

/** The monthly price a term is billed at: its own price (a per-seat version: per seat). */
export function subscriptionTermPrice(row: { term?: string | null; store_interval?: string | null }, content: Pick<PlanVersionContent, 'plan' | 'terms'>): number | null {
  const term = subscriptionTerm(row, content);
  if (row.term == null) return content.plan.list_price_minor;
  return term === null ? null : (billingTermOf(content, term)?.list_price_minor ?? null);
}

/**
 * Q4 (PO 2026-11-15) — the switching rule between terms: MONTHLY → ANNUAL_COMMIT anytime; ANNUAL_COMMIT →
 * MONTHLY only once the current period reaches the commitment end. Null = allowed, else the refusal.
 */
export type TermSwitchRefusal = 'term_unchanged' | 'term_not_available' | 'commitment_in_force' | 'term_switch_not_supported';

export function termSwitchRefusal(
  row: { term: string | null; source: string; billing_provider: string | null; commitment_end: Date | null; current_period_end: Date | null },
  content: Pick<PlanVersionContent, 'plan' | 'terms'>,
  target: BillingTerm,
): TermSwitchRefusal | null {
  // Only a Stripe-billed self-service row sold on a version with explicit terms has a term to switch
  // (a store row is MONTHLY only; Razorpay sells the default term only).
  if (row.source !== 'SELF_SERVICE' || row.billing_provider !== 'STRIPE' || !hasExplicitTerms(content) || (row.term !== 'MONTHLY' && row.term !== 'ANNUAL_COMMIT')) {
    return 'term_switch_not_supported';
  }
  if (row.term === target) return 'term_unchanged';
  if (billingTermOf(content, target) === null) return 'term_not_available';
  if (row.term === 'ANNUAL_COMMIT' && row.commitment_end !== null && (row.current_period_end === null || row.current_period_end.getTime() < row.commitment_end.getTime())) {
    return 'commitment_in_force';
  }
  return null;
}

/** Fail closed: only an explicit US billing country may activate. */
export function billingCountrySupported(account_country: string | null): boolean {
  return account_country?.trim().toUpperCase() === BILLING_COUNTRY_ALLOWED;
}

/**
 * India Billing (directive v1.0 ruling Q6) — the activation country guard of a web provider state.
 * STRIPE keeps the US `account_country` rule exactly. RAZORPAY supplies no billing address: it activates
 * only when the subscription's tenant country has a region selling its segment whose gateway is RAZORPAY
 * (`razorpayRegionOk`, resolved before the transaction; anything else, including no answer, holds).
 */
export function webActivationCountryOk(provider: string, account_country: string | null, razorpayRegionOk: boolean | null): boolean {
  if (provider === 'RAZORPAY') return razorpayRegionOk === true;
  return billingCountrySupported(account_country);
}

/** India Billing — the billing segment of a tenant (or plan) kind: PERSONAL, else BUSINESS. */
export function billingSegmentOf(kind: string | null | undefined): BillingSegment {
  return kind === 'PERSONAL' ? 'PERSONAL' : 'BUSINESS';
}

export const STORAGE_CAPACITY_KEY = 'sign.storage_bytes';

export class BillingRefusedError extends Error {
  constructor(public readonly reason: BillingRefusal, detail?: string) {
    super(detail ?? reason);
    this.name = 'BillingRefusedError';
  }
}

export interface CatalogPlanView {
  key: string;
  name: string;
  description: string | null;
  tenant_kind: string | null;
  sales_model: string;
  status: string;
  // The list price (display); the charge itself is the provider price.
  price: { amount_minor: number; currency: string; interval: string | null } | null;
  // Present only when the comparison price is substantiated (A1: no
  // unsubstantiated discount claims).
  reference_price: { amount_minor: number; currency: string } | null;
  commitment_months: number | null;
  eligibility: string | null;
  // For a tenant-scoped catalog: whether this tenant meets the eligibility rule.
  eligible: boolean;
  support_tier: string | null;
  activation_note: string | null;
  // `available` = the capability is built and operational (A1 review: an
  // entitlement that is not available is never advertised as delivered).
  allowances: { allowance_key: string; included_quantity: number | null; unlimited: boolean; period: string; available: boolean }[];
  capacities: { capacity_key: string; limit: number | null; unlimited: boolean; available: boolean }[];
  // COMING-SOON-1 R-4 — `label` is the one display name (screens keep no names of their own).
  features: { feature_key: string; label: string; enabled: boolean; available: boolean }[];
  purchasable: boolean;
  // Sign Business per-seat pricing (directive v1.0 §3.3.4) — the PUBLISHED version's price unit.
  price_unit: PlanPriceUnit;
  // Sign Monthly and Annual-Commitment Pricing v1.0 §3.5 — every billing term the published version sells
  // (MONTHLY first): its own monthly price, its commitment and whether it can be bought now. A version
  // without explicit terms shows its one derived term (the plan's price and commitment, as before). The
  // plan-level price / commitment_months / purchasable stay the DEFAULT term (MONTHLY when sold).
  billing_terms: CatalogTermView[];
}

export interface CatalogTermView {
  term: BillingTerm;
  price: { amount_minor: number; currency: string; interval: 'MONTH' };
  commitment_months: number | null;
  /** The term a checkout without `term` buys. */
  default: boolean;
  purchasable: boolean;
  /** ANNUAL_COMMIT is sold on the web only; MONTHLY also in the apps. */
  web_only: boolean;
}

export interface ApplyResult {
  outcome: 'APPLIED' | 'IGNORED';
  detail?: string;
  tenant_id: string | null;
  subscription_id?: string;
  // Set when this application opened the tenant's sending subscription: the
  // caller grants the subscribing-owner role to this user.
  activated_owner_user_id?: string;
}

export type WebhookResult = ApplyResult | { outcome: 'DUPLICATE'; tenant_id: null };

/** CCP-A6-R (C-8, TD-A6-12) — the only tenant-facing copy of a held activation. */
export const TENANT_ACTIVATION_PENDING_MESSAGE = 'Subscription activation pending — contact support';

export interface TenantActivationState {
  state: 'PENDING';
  message: typeof TENANT_ACTIVATION_PENDING_MESSAGE;
}

/** Provider status → Aramo lifecycle status. */
export function mapProviderStatus(provider_status: string): { status: string; grace: boolean; ends: boolean } {
  switch (provider_status) {
    case 'trialing':
      return { status: 'TRIALING', grace: false, ends: false };
    case 'active':
      return { status: 'ACTIVE', grace: false, ends: false };
    case 'past_due':
      return { status: 'PAST_DUE', grace: true, ends: false };
    // Collection gave up, or the subscription is paused: not sending, not ended.
    case 'unpaid':
    case 'paused':
      return { status: 'PAST_DUE', grace: false, ends: false };
    case 'canceled':
    case 'incomplete_expired':
      return { status: 'CANCELED', grace: false, ends: true };
    default:
      return { status: 'INCOMPLETE', grace: false, ends: false };
  }
}

/** SIGN_POST_TERMINATION_EXPORT_DAYS — unset until the retention policy is approved. */
export function postTerminationExportDays(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env['SIGN_POST_TERMINATION_EXPORT_DAYS']?.trim();
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 3650 ? n : null;
}

/**
 * Sign Business per-seat pricing (directive v1.0 §3.3, O-2) — the seat columns after a provider state, for
 * a per-seat version (pure; see SubscriptionLifecycleService.seatColumns).
 */
export function seatColumnsAfterProviderState(r: {
  current_period_end: Date | null;
  seat_quantity: number | null;
  seat_pending_quantity: number | null;
  provider_quantity: number;
  provider_period_end: Date;
}): { seat_quantity: number; seat_pending_quantity: number | null } {
  if (r.seat_pending_quantity === null || r.seat_quantity === null) return { seat_quantity: r.provider_quantity, seat_pending_quantity: null };
  const rolled = r.current_period_end !== null && r.provider_period_end.getTime() > r.current_period_end.getTime();
  if (rolled || r.provider_quantity !== r.seat_pending_quantity) return { seat_quantity: r.provider_quantity, seat_pending_quantity: null };
  return { seat_quantity: r.seat_quantity, seat_pending_quantity: r.seat_pending_quantity };
}
