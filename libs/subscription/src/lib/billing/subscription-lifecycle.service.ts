import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';

import { type AllowanceReadResult, AllowanceService, subscriptionSends } from '../allowance.service.js';
import { addMonthsClamped } from '../billing-period.js';
import { CapacityService, type CapacityStatus } from '../capacity.service.js';
import { CommercialBillingAdjustmentLedger } from '../commercial/commercial-billing-adjustment.ledger.js';
import { CommercialConversionLedger, type ConversionReleaseRow } from '../commercial/commercial-conversion.ledger.js';
import { releaseConsumable } from '../commercial/commercial-conversion.js';
import { isFeatureAvailable } from '../feature-availability.js';
import { advertisingHeld, featureLabel } from '../sign-roadmap.js';
import { LEGAL_DOCUMENTS, LEGAL_DOCUMENT_REGISTRY, approvedLegalDocument, effectiveLegalDocument, type LegalDocumentVersion } from '../legal/legal-documents.js';
import {
  type BillingTerm,
  billingTermOf,
  defaultBillingTerm,
  hasExplicitTerms,
  PIN_REASON_PROVIDER_PLAN_CHANGE,
  type PlanPriceUnit,
  type PlanVersionBillingTerm,
  type PlanVersionContent,
  planVersionTerms,
  priceUnitOf,
  versionTerms,
} from '../plan-version.js';
import { currentPublishedVersion } from '../plan-version.repository.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BASE_COMPOSITION, assertProductKey, openBaseSubscription, type ProductKey } from '../product-registry.js';

import {
  BILLING_PROVIDER_ADJUSTMENT_PORT,
  BILLING_PROVIDER_COMMAND_PORT,
  BILLING_PROVIDER_PORT,
  type BillingProviderAdjustmentPort,
  type BillingProviderCommandPort,
  type BillingProviderPort,
  type BillingProviderKey,
  BillingProviderUnavailableError,
  type ProviderSubscriptionState,
  type VerifiedBillingEvent,
  isStoreBillingProvider,
  isWebBillingProvider,
  type WebBillingProviderKey,
} from './billing-provider.port.js';
import { BILLING_GATEWAY_REGISTRY, type BillingGatewayRegistry } from './gateway-registry.js';
import { BILLING_COUNTRY_PORT, type BillingCountryPort } from './region/billing-country.port.js';
import { BillingRegionService } from './region/billing-region.service.js';
import type { BillingRegionView, BillingSegment, RegionSellRefusal } from './region/billing-region.view.js';
import { STORE_SUBSCRIPTION_READER, type StoreSubscriptionReader } from './store/store-billing.port.js';
import {
  BILLING_COMMAND_UNCONFIRMED_STATES,
  type BillingCommandConfirmation,
  C4_ADJUSTMENT_COMMAND_KINDS,
  REFETCH_CONFIRMATION,
  confirmSessionCommandsInTx,
  confirmSubscriptionCommandsInTx,
  adjustmentRequestOf,
  isAdjustmentCommandKind,
} from './billing-provider-command.js';
import { ORGANIZATION_BILLING_PROFILE_PORT, type OrganizationBillingProfile, type OrganizationBillingProfilePort } from './organization-billing-profile.port.js';
import { PLAN_ELIGIBILITY_PORT, type PlanEligibilityPort, type PlanEligibilityRule } from './plan-eligibility.port.js';
import { type PriceResolution, effectiveProviderPrice, parsePlanPrices, pinTermFor, resolvePriceToVersion, resolveStoreProductToVersion, storePinInterval } from './provider-price.js';
import { GOVERNED_SUBSCRIPTION_OPEN, isGovernedSubscription, takeBillingLock } from './governed-subscription.js';
import { taxAvailability, type TaxAvailability } from './tax-availability.js';

export { parsePlanPrices } from './provider-price.js';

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
// resolves or mutates a subscription (a required ProductKey, no defaulting overload):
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
const BILLING_COUNTRY_HELD = `${BILLING_COUNTRY_NOT_SUPPORTED}: held for reconciliation`;
const BILLING_COUNTRY_ALLOWED = 'US';

/** P3 §4 — the domain activation-guard reason (BillingReconciliationFlag.reason). */
export const DOMAIN_NOT_AUTHORITATIVE = 'domain_not_authoritative';
const DOMAIN_VERIFICATION_HELD = 'domain_verification_required: held for reconciliation';

/** CCP-A6 (Conversion Rule C-7(b)) — the governed-subscription hold reason. */
export { GOVERNED_SUBSCRIPTION_OPEN };
const GOVERNED_SUBSCRIPTION_HELD = `${GOVERNED_SUBSCRIPTION_OPEN}: held for reconciliation (an open governed subscription is never ended by a checkout)`;

type ActivationGuardReason = typeof BILLING_COUNTRY_NOT_SUPPORTED | typeof DOMAIN_NOT_AUTHORITATIVE | typeof GOVERNED_SUBSCRIPTION_OPEN;

/**
 * CCP-A6 — the checkout gate on the tenant's open BASE row of the product (C-1, C-5). Taken twice:
 * early (fail fast, before any provider side effect) and authoritatively under the billing lock (C-2).
 */
function assertCheckoutAllowed(open: { source: string; status: string; ended_at: Date | null; billing_provider?: string | null } | null): void {
  if (open === null) return;
  // M-A12 W1-G item 5 — a store-billed plan is managed in the store, never through a Stripe checkout.
  if (open.source === 'SELF_SERVICE' && isStoreBillingProvider(open.billing_provider)) throw new BillingRefusedError('BILLING_MANAGED_ELSEWHERE');
  // C-5 — a tenant already paying through the provider manages it in the portal.
  if (open.source === 'SELF_SERVICE' && open.status !== 'INCOMPLETE') throw new BillingRefusedError('ALREADY_SUBSCRIBED');
  // C-1 / C-4 — a governed subscription is converted only through a governed change request (C-11).
  if (isGovernedSubscription(open)) throw new BillingRefusedError('GOVERNED_SUBSCRIPTION_OPEN', GOVERNED_SUBSCRIPTION_OPEN);
}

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

function formatMinor(amount_minor: number, currency: string): string {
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
const OPERATOR_DISPLAY_ORDER_FLOOR = 900;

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
  // COMING-SOON-1 R-4 — `label` is the one display name (screens keep no names of their own).
  features: { feature_key: string; label: string; enabled: boolean; available: boolean }[];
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

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

const SENDING = new Set(['TRIALING', 'ACTIVE', 'PAST_DUE']);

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

function graceDays(): number {
  const n = Number(process.env['BILLING_PAST_DUE_GRACE_DAYS'] ?? PAST_DUE_GRACE_DAYS_DEFAULT);
  return Number.isFinite(n) && n >= 0 && n <= 30 ? n : PAST_DUE_GRACE_DAYS_DEFAULT;
}

@Injectable()
export class SubscriptionLifecycleService {
  private readonly log = new Logger(SubscriptionLifecycleService.name);

  private readonly legal: readonly LegalDocumentVersion[];

  constructor(
    private readonly prisma: PrismaService,
    private readonly allowance: AllowanceService,
    @Inject(BILLING_PROVIDER_PORT) private readonly billing: BillingProviderPort,
    private readonly capacity: CapacityService,
    @Optional() @Inject(PLAN_ELIGIBILITY_PORT) private readonly eligibility?: PlanEligibilityPort,
    @Optional() @Inject(LEGAL_DOCUMENT_REGISTRY) legal?: readonly LegalDocumentVersion[],
    @Optional() @Inject(ORGANIZATION_BILLING_PROFILE_PORT) private readonly orgProfile?: OrganizationBillingProfilePort,
    // CCP-C1 — the checkout-session read (checkout.session.expired events). Unbound: such an
    // event is IGNORED as before.
    @Optional() @Inject(BILLING_PROVIDER_COMMAND_PORT) private readonly providerCommands?: BillingProviderCommandPort,
    // CCP-C2 — the conversion ledger (releases, webhook-time conversion, confirmed-end completion).
    // Unbound: no release is honoured (every governed checkout is refused or held, as in A6).
    @Optional() @Inject(CommercialConversionLedger) private readonly conversions?: CommercialConversionLedger,
    // CCP-C4 — the billing-adjustment re-read and its in-transaction completion. Unbound: an
    // adjustment command is never confirmed here (fail-safe: it stays pending-provider, C-23).
    @Optional() @Inject(BILLING_PROVIDER_ADJUSTMENT_PORT) private readonly adjustments?: BillingProviderAdjustmentPort,
    @Optional() @Inject(CommercialBillingAdjustmentLedger) private readonly adjustmentLedger?: CommercialBillingAdjustmentLedger,
    // M-A12 W1-G — the store re-fetch (App Store Server API / Android Publisher). Unbound: a store
    // event or reconcile is IGNORED (nothing is applied from a payload).
    @Optional() @Inject(STORE_SUBSCRIPTION_READER) private readonly stores?: StoreSubscriptionReader,
    // India Billing (directive v1.0 §4.3) — the web gateways by key: a row of another web gateway than
    // the bound one (Razorpay) is re-fetched from its own gateway. Unbound: such a row is IGNORED.
    @Optional() @Inject(BILLING_GATEWAY_REGISTRY) private readonly gateways?: BillingGatewayRegistry,
    // India Billing (directive v1.0 §4.4, §4.9) — the account's routing country (bound by the composing
    // service; subscription never imports identity) and the billing region store. Unbound (either): the
    // legacy route — Stripe, with the US-only guards (Personal residence in the caller, the US
    // organization profile, the US account_country activation guard). A RAZORPAY state never activates
    // without both (fail closed).
    @Optional() @Inject(BILLING_COUNTRY_PORT) private readonly countries?: BillingCountryPort,
    @Optional() private readonly regions?: BillingRegionService,
  ) {
    this.legal = legal ?? LEGAL_DOCUMENTS;
  }

  /**
   * India Billing (directive v1.0 §4.4, ruling Q6) — the web gateway of a checkout for the tenant's
   * routing country and segment. Bound: the region decides (fail closed: no country, no region, region or
   * segment OFF, or its gateway not configured ⇒ refused). Unbound: the legacy Stripe route.
   */
  async checkoutRoute(tenant_id: string, segment: BillingSegment): Promise<CheckoutRoute> {
    if (this.countries === undefined || this.regions === undefined) return { ok: true, gateway: 'STRIPE', region: null, country: null };
    let country: string | null;
    try {
      country = (await this.countries.countryOf(tenant_id)).country;
    } catch (e) {
      this.log.warn(`billing country lookup failed for ${tenant_id}: ${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, reason: 'region_not_supported', country: null };
    }
    const sell = await this.regions.sellable(country, segment);
    return sell.ok ? { ok: true, gateway: sell.region.gateway, region: sell.region, country } : { ok: false, reason: sell.reason, country };
  }

  /** The billing port of a web gateway: STRIPE is the bound port (unchanged); another through the registry. */
  private gatewayPort(gateway: WebBillingProviderKey): BillingProviderPort {
    if (gateway === this.billing.provider) return this.billing;
    if (this.gateways === undefined) throw new BillingRefusedError('BILLING_UNAVAILABLE', `${gateway} billing is not bound`);
    return this.gateways.billing(gateway);
  }

  /**
   * India Billing ruling Q6 — a RAZORPAY activation: the tenant's routing country has a region selling the
   * segment, and that region's gateway is RAZORPAY. Fail closed (unbound, lookup failure ⇒ false).
   */
  private async razorpayRegionOk(tenant_id: string, segment: BillingSegment): Promise<boolean> {
    if (this.countries === undefined || this.regions === undefined) return false;
    try {
      const { country } = await this.countries.countryOf(tenant_id);
      const sell = await this.regions.sellable(country, segment);
      return sell.ok && sell.region.gateway === 'RAZORPAY';
    } catch (e) {
      this.log.warn(`razorpay activation region check failed for ${tenant_id}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  private async eligible(tenant_id: string | null, rule: string | null): Promise<boolean> {
    if (rule === null) return true;
    if (tenant_id === null || this.eligibility === undefined) return false;
    try {
      return await this.eligibility.isEligible(tenant_id, rule as PlanEligibilityRule);
    } catch (err) {
      this.log.warn(`eligibility check failed (${rule}): ${(err as Error).message}`);
      return false;
    }
  }

  private prices(): Map<string, string> {
    return parsePlanPrices(process.env['STRIPE_PLAN_PRICES']);
  }

  /** CCP-A5 — configured, and a provider price exists (an env entry or a version pin). */
  async billingAvailable(): Promise<boolean> {
    if (!this.billing.isConfigured()) return false;
    if (this.prices().size > 0) return true;
    return (await this.prisma.planVersionPrice.count({ where: { provider: 'STRIPE' } })) > 0;
  }

  /**
   * The public plan catalog (the pre-catalog operator plan is excluded).
   * With a tenant, eligibility and purchasability are evaluated for it.
   */
  async catalog(
    product_key: ProductKey,
    tenant_id: string | null = null,
    tenant_kind: string | null = null,
    // India Billing §4.4 — the web gateway the tenant's region routes to (price pin and configured-check).
    gateway: WebBillingProviderKey = 'STRIPE',
  ): Promise<CatalogPlanView[]> {
    const prices = this.prices();
    const port = gateway === this.billing.provider ? this.billing : this.gateways !== undefined && this.gateways.configured(gateway) ? this.gateways.billing(gateway) : null;
    const gatewayConfigured = port !== null && port.isConfigured();
    const plans = await this.prisma.plan.findMany({
      // Public catalog only: operator / legacy plans are never presented.
      where: { product_key: assertProductKey(product_key), display_order: { lt: OPERATOR_DISPLAY_ORDER_FLOOR }, sales_model: { not: 'OPERATOR' } },
      // CCP-A5 — the plan's current (PUBLISHED) version carries the terms shown.
      include: { versions: { where: { status: 'PUBLISHED' } } },
      orderBy: [{ display_order: 'asc' }, { key: 'asc' }],
    });
    const out: CatalogPlanView[] = [];
    for (const plan of plans) {
      const version = plan.versions[0];
      // A plan with no PUBLISHED version has nothing to present or sell.
      if (version === undefined) continue;
      // M-A12 R-2 (A5: Personal stays Personal) — with the tenant's kind, only that kind's plans (and
      // plans of no kind) are presented: a PERSONAL tenant never sees a BUSINESS plan, nor the reverse.
      if (tenant_kind !== null && plan.tenant_kind !== null && plan.tenant_kind !== tenant_kind) continue;
      const terms = planVersionTerms(version);
      const p = terms.plan;
      const eligible = await this.eligible(tenant_id, p.eligibility);
      const unit = priceUnitOf(terms);
      const def = defaultBillingTerm(terms);
      // The default term's pin (a version without explicit terms: its legacy pin, as before).
      const price = await effectiveProviderPrice(this.prisma, version.id, plan.key, prices, unit, gateway, def === null ? null : pinTermFor(terms, def.term));
      const sellable = plan.sellable && plan.status === 'ACTIVE' && gatewayConfigured && eligible && (tenant_kind === null || planMatchesTenantKind(plan.tenant_kind, tenant_kind));
      // Billing terms §3.5 — every term with its own pin; Razorpay (India) sells the default term only.
      const billing_terms: CatalogTermView[] = [];
      for (const t of versionTerms(terms)) {
        const isDefault = t.term === def?.term;
        const termPrice = isDefault ? price : gateway === 'STRIPE' ? await effectiveProviderPrice(this.prisma, version.id, plan.key, prices, unit, gateway, pinTermFor(terms, t.term)) : null;
        billing_terms.push({
          term: t.term,
          price: { amount_minor: t.list_price_minor, currency: p.currency ?? 'USD', interval: 'MONTH' },
          commitment_months: t.commitment_months,
          default: isDefault,
          purchasable: sellable && termPrice !== null && termPrice.ok,
          web_only: t.term === 'ANNUAL_COMMIT' && hasExplicitTerms(terms),
        });
      }
      out.push({
        key: plan.key,
        name: plan.name,
        description: plan.description,
        tenant_kind: plan.tenant_kind,
        sales_model: plan.sales_model,
        status: plan.status,
        price: p.list_price_minor !== null && p.currency !== null ? { amount_minor: p.list_price_minor, currency: p.currency, interval: p.billing_interval } : null,
        reference_price:
          p.reference_price_substantiated && p.reference_price_minor !== null && p.currency !== null ? { amount_minor: p.reference_price_minor, currency: p.currency } : null,
        commitment_months: p.commitment_months,
        eligibility: p.eligibility,
        eligible,
        support_tier: p.support_tier,
        activation_note: plan.activation_note,
        allowances: terms.allowances.map((a) => ({
          allowance_key: a.allowance_key,
          included_quantity: a.included_quantity,
          unlimited: a.unlimited,
          period: a.period,
          available: isFeatureAvailable(a.allowance_key),
        })),
        capacities: terms.capacities.map((c) => ({
          capacity_key: c.capacity_key,
          limit: c.limit_quantity,
          unlimited: c.unlimited,
          available: isFeatureAvailable(c.capacity_key),
        })),
        // COMING-SOON-1 R-4 — the server's name for each feature; the D-4 hold keeps AI off every plan card.
        features: terms.features.map((f) => ({
          feature_key: f.feature_key,
          label: featureLabel(f.feature_key),
          enabled: f.enabled,
          available: isFeatureAvailable(f.feature_key) && !advertisingHeld(f.feature_key),
        })),
        // Sign Catalog v2 §4.3 — with the tenant's kind, only a plan of that kind is purchasable.
        purchasable: sellable && price.ok,
        price_unit: unit,
        billing_terms,
      });
    }
    return out;
  }

  /** The tenant's open subscription of the product, else its most recent one (for display). */
  private async currentRow(tenant_id: string, product_key: ProductKey) {
    const include = { plan: true, plan_version: true } as const;
    const open = await this.prisma.tenantSubscription.findFirst({ where: openBaseSubscription(tenant_id, product_key), include });
    if (open !== null) return open;
    return this.prisma.tenantSubscription.findFirst({
      where: { tenant_id, product_key, composition_role: BASE_COMPOSITION },
      include,
      orderBy: { started_at: 'desc' },
    });
  }

  async account(tenant_id: string, product_key: ProductKey, allowance_key: string, at: Date = new Date()): Promise<AccountView> {
    const row = await this.currentRow(tenant_id, assertProductKey(product_key));
    const allowance = await this.allowance.getStatus(tenant_id, product_key, allowance_key, at);
    const storage = await this.capacity.status(tenant_id, product_key, STORAGE_CAPACITY_KEY);
    const exportDays = postTerminationExportDays();
    // CCP-A5 — the subscription's terms come from its PINNED version (grandfathering).
    const content = row === null ? null : planVersionTerms(row.plan_version);
    const terms = content === null ? null : content.plan;
    const features = content === null ? [] : content.features;
    // Billing terms — the row's term price (a legacy row: the version's list price, as before).
    const termPrice = row === null || content === null ? null : subscriptionTermPrice(row, content);
    // CCP-PERSONAL-ARRANGED-1 P-7 — an arranged row derives no price, commitment or term from its version.
    const arranged = row !== null && row.arrangement !== null;
    const derived = content !== null && !arranged ? content : null;
    return {
      subscription:
        row === null
          ? null
          : {
              plan_key: row.plan.key,
              plan_name: row.plan.name,
              source: row.source,
              status: row.ended_at !== null && row.status !== 'CANCELED' ? 'CANCELED' : row.status,
              sending: allowance.subscribed,
              started_at: row.started_at,
              ended_at: row.ended_at,
              current_period_end: row.current_period_end,
              cancel_at_period_end: row.cancel_at_period_end,
              grace_until: row.grace_until,
              billing_managed: row.billing_account_ref !== null || isStoreBillingProvider(row.billing_provider),
              arranged,
              // M-A12 A1-1 — a monthly store subscription carries no commitment. Billing terms — a row sold on
              // a term is held to that term's commitment.
              commitment_months: derived === null ? null : subscriptionCommitmentMonths(row, derived),
              term: derived === null ? null : subscriptionTerm(row, derived),
              commitment_end: row.commitment_end,
              cancel_requested_within_commitment: row.cancel_requested_within_commitment,
              eligibility_state: row.eligibility_state,
              list_price:
                !arranged && terms !== null && termPrice !== null && terms.currency !== null
                  ? { amount_minor: termPrice, currency: terms.currency, interval: terms.billing_interval }
                  : null,
              features: features.map((f) => ({ feature_key: f.feature_key, label: featureLabel(f.feature_key), enabled: f.enabled, available: isFeatureAvailable(f.feature_key) })),
              export_access_until: row.ended_at !== null && exportDays !== null ? new Date(row.ended_at.getTime() + exportDays * 86_400_000) : null,
            },
      allowance,
      storage: storage.subscribed ? { capacity_key: storage.capacity_key, limit: storage.limit, unlimited: storage.unlimited, used: storage.used } : null,
      billing_available: await this.billingAvailable(),
      tax: taxAvailability(),
      price_unit: row === null ? null : priceUnitOf(planVersionTerms(row.plan_version)),
    };
  }

  /**
   * CCP-PERSONAL-ARRANGED-1 PO ruling D-7 — the plan key an approved CONVERSION TO_SELF_SERVICE release of
   * the tenant's OPEN ARRANGED row lets the user buy (unconsumed and unexpired at `at`; not a held-activation
   * adoption), else null. While it is non-null the normal upgrade offer shows again; the checkout itself is
   * admitted by the same release (releaseForCheckout). Reads only.
   */
  async arrangedReleasePlanKey(tenant_id: string, product_key: ProductKey, at: Date = new Date()): Promise<string | null> {
    const key = assertProductKey(product_key);
    const open = await this.prisma.tenantSubscription.findFirst({
      where: openBaseSubscription(tenant_id, key),
      select: { id: true, source: true, ended_at: true, arrangement: true },
    });
    if (open === null || open.arrangement === null || !isGovernedSubscription(open)) return null;
    const release = await this.prisma.commercialConversionRelease.findFirst({
      where: { tenant_id, product_key: key, state: 'RELEASED', held_subscription_ref: null, governed_subscription_id: open.id },
      select: { plan_id: true, state: true, expires_at: true },
    });
    if (release === null || !releaseConsumable(release, at)) return null;
    const plan = await this.prisma.plan.findUnique({ where: { id: release.plan_id }, select: { key: true } });
    return plan?.key ?? null;
  }

  /**
   * CCP-A6-R (Conversion Rule C-8; Architect disposition TD-A6-12, 2026-10-25) — the TENANT-facing
   * state of a held self-service activation: a safe billing-support outcome only. It never reports
   * an activation, never exposes the reconciliation flag, its reason or any manual-contract detail,
   * and reads only (the MANUAL subscription is never touched). Operators keep the full detail.
   */
  async tenantActivationState(tenant_id: string, product_key: ProductKey): Promise<TenantActivationState | null> {
    const held = await this.prisma.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n
         FROM subscription."BillingReconciliationFlag" f
         JOIN subscription."CheckoutIntent" ci ON ci.id = f.intent_id
         JOIN subscription."Plan" p ON p.id = ci.plan_id
        WHERE f.tenant_id = $1::uuid AND f.reason = $2 AND f.resolved_at IS NULL AND p.product_key = $3`,
      tenant_id,
      GOVERNED_SUBSCRIPTION_OPEN,
      assertProductKey(product_key),
    );
    return (held[0]?.n ?? 0) > 0 ? { state: 'PENDING', message: TENANT_ACTIVATION_PENDING_MESSAGE } : null;
  }

  /** Operator support view — the tenant's most recent provider events (no payloads). */
  async recentBillingEvents(tenant_id: string, limit = 20): Promise<{ event_type: string; outcome: string; detail: string | null; event_created_at: Date; received_at: Date }[]> {
    return this.prisma.billingEvent.findMany({
      where: { tenant_id },
      orderBy: { received_at: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
      select: { event_type: true, outcome: true, detail: true, event_created_at: true, received_at: true },
    });
  }

  /** The subscribing owner of the tenant's open, sending SELF_SERVICE subscription of the product. */
  async sendingOwner(tenant_id: string, product_key: ProductKey, at: Date = new Date()): Promise<string | null> {
    const row = await this.prisma.tenantSubscription.findFirst({ where: { ...openBaseSubscription(tenant_id, product_key), source: 'SELF_SERVICE' } });
    if (row === null || row.activated_by === null) return null;
    return subscriptionSends(row, at) ? row.activated_by : null;
  }

  async startCheckout(input: {
    tenant_id: string;
    product_key: ProductKey;
    user_id: string;
    user_email: string;
    plan_key: string;
    success_url: string;
    cancel_url: string;
    accept_terms?: boolean;
    // Sign Catalog v2 §4.3 (P-4) — the tenant's kind (identity); BUSINESS when omitted.
    tenant_kind?: string;
    // Sign Business per-seat pricing (directive v1.0 §3.3.1) — the seats of a per-seat version (default 1);
    // refused (SEATS_NOT_APPLICABLE) for a version priced per account.
    seats?: number;
    // Sign Monthly and Annual-Commitment Pricing v1.0 §3.3 — the billing term (default: the version's MONTHLY
    // term, else its only term); a term the version does not sell on the routed gateway is refused
    // (TERM_NOT_AVAILABLE). Per seat: the term's price is per seat.
    term?: BillingTerm;
    at?: Date;
  }): Promise<{ url: string }> {
    const at = input.at ?? new Date();
    const tenant_kind = input.tenant_kind ?? 'BUSINESS';
    const personal = tenant_kind === 'PERSONAL';
    const product_key = assertProductKey(input.product_key);
    // India Billing (directive v1.0 §4.4, ruling Q6) — the tenant's routing country picks the region and
    // its gateway. A gateway that is not configured is the existing BILLING_UNAVAILABLE; any other region
    // refusal is taken below, before any side effect, at the point of the existing country refusals.
    const route = await this.checkoutRoute(input.tenant_id, billingSegmentOf(tenant_kind));
    if (!route.ok && route.reason === 'gateway_not_configured') throw new BillingRefusedError('BILLING_UNAVAILABLE');
    const gateway: WebBillingProviderKey = route.ok ? route.gateway : 'STRIPE';
    const port = this.gatewayPort(gateway);
    if (!port.isConfigured()) throw new BillingRefusedError('BILLING_UNAVAILABLE');
    const plan = await this.prisma.plan.findUnique({ where: { key: input.plan_key } });
    // CCP-A5 — what is sold is the plan's current (PUBLISHED) version.
    const version = plan === null ? null : await currentPublishedVersion(this.prisma, plan.id);
    // CCP-A4 — a plan of another product is never sold through this product's checkout.
    if (plan === null || version === null || plan.product_key !== product_key || !plan.sellable || plan.status !== 'ACTIVE' || plan.sales_model !== 'SELF_SERVICE') {
      throw new BillingRefusedError('PLAN_NOT_SELLABLE');
    }
    if (!planMatchesTenantKind(plan.tenant_kind, tenant_kind)) throw new BillingRefusedError('PLAN_TENANT_KIND_MISMATCH');
    if (!(await this.eligible(input.tenant_id, planVersionTerms(version).plan.eligibility))) throw new BillingRefusedError('PLAN_NOT_ELIGIBLE');
    // Sign Business per-seat pricing — a per-seat version sells `seats` (default 1); a per-account one never names seats.
    const perSeat = priceUnitOf(planVersionTerms(version)) === 'SEAT';
    if (input.seats !== undefined && (!perSeat || !validSeatCount(input.seats))) {
      throw new BillingRefusedError('SEATS_NOT_APPLICABLE', perSeat ? `seats must be an integer 1..${MAX_SEATS}` : 'this plan is priced per organization, not per seat');
    }
    const seat_quantity = perSeat ? (input.seats ?? 1) : null;
    // Billing terms §3.3 — the chosen term (default MONTHLY, else the version's only term). Razorpay (India)
    // sells the default term only (its MONTH-only behaviour is unchanged).
    const content = planVersionTerms(version);
    const defaultTerm = defaultBillingTerm(content);
    const chosen = input.term === undefined ? defaultTerm : billingTermOf(content, input.term);
    if (chosen === null || (gateway !== 'STRIPE' && chosen.term !== defaultTerm?.term)) {
      throw new BillingRefusedError('TERM_NOT_AVAILABLE', `the plan does not sell the ${input.term ?? 'default'} term${gateway !== 'STRIPE' ? ` on ${gateway}` : ''}`);
    }
    const explicit = hasExplicitTerms(content);
    // CCP-A5 (D3) — the version's pinned price, else the env (cutover); a pin/env disagreement fails closed.
    // Billing terms — the chosen term's pin (a version without explicit terms: its legacy pin).
    const effective = await effectiveProviderPrice(this.prisma, version.id, plan.key, this.prices(), perSeat ? 'SEAT' : 'ACCOUNT', gateway, pinTermFor(content, chosen.term));
    if (!effective.ok) {
      throw new BillingRefusedError('BILLING_UNAVAILABLE', effective.reason === 'PARITY_MISMATCH' ? 'provider price parity mismatch for the plan version' : 'no provider price configured for the plan');
    }
    const price = effective.ref;
    // A1 — terms evidence. No live charging without approved terms; an approved
    // version must be affirmatively accepted.
    // Sign Catalog v2 §4.3 — a PERSONAL tenant accepts the Personal Terms.
    const terms = approvedLegalDocument(checkoutTermsDocument(tenant_kind, this.legal), this.legal);
    if (terms === null && port.mode() === 'live') throw new BillingRefusedError('TERMS_NOT_APPROVED');
    if (terms !== null && input.accept_terms !== true) throw new BillingRefusedError('TERMS_NOT_ACCEPTED');
    // CCP-A6 — early read, outside the lock: fail fast before any provider side effect. The
    // authoritative decision is re-taken under the billing lock below (C-2). A DEVELOPMENT row may
    // still be replaced by a self-service one; a governed (MANUAL) row never is (C-1).
    // CCP-C2 (C-1 exception) — an approved conversion release of exactly this governed row, plan and
    // version admits the checkout; it is consumed under the lock below.
    const releaseFor = (open: { id: string; source: string; ended_at: Date | null } | null, client: Parameters<CommercialConversionLedger['releaseForCheckout']>[0]) =>
      open === null || !isGovernedSubscription(open) || this.conversions === undefined
        ? Promise.resolve(null)
        : this.conversions.releaseForCheckout(client, { tenant_id: input.tenant_id, product_key, governed_subscription_id: open.id, plan_id: plan.id, plan_version_id: version.id, at });
    const early = await this.prisma.tenantSubscription.findFirst({ where: openBaseSubscription(input.tenant_id, product_key) });
    if ((await releaseFor(early, this.prisma)) === null) assertCheckoutAllowed(early);
    // A1 §2.6 — an eligible (US) organization profile is required; unbound → refused.
    // P3 §4 — then an AUTHORITATIVE domain claim; both before any side effect.
    // Sign Catalog v2 §4.3 — a PERSONAL tenant has no organization profile or domain: its billing
    // address is collected in the provider checkout (the US activation guard still applies), and a
    // prior billing account of the tenant is reused.
    // India Billing §4.9 — a region refusal: a Personal tenant is not sold to (BILLING_REGION_NOT_SELLABLE);
    // a Business tenant gets the organization-profile refusal it gets today (a null country is an
    // incomplete profile, any other a country not supported).
    if (!route.ok) {
      if (personal) throw new BillingRefusedError('BILLING_REGION_NOT_SELLABLE', route.reason);
      throw new BillingRefusedError('ORGANIZATION_PROFILE_REQUIRED', route.country === null ? 'organization_profile_incomplete' : 'organization_country_not_supported');
    }
    const account_ref = personal
      ? await this.existingBillingAccount(input.tenant_id, product_key, port.provider)
      : await this.ensureBillingAccount(input.tenant_id, product_key, await this.lockedBillingProfile(input.tenant_id, route.country), port);
    const intent_id = uuidv7();
    await this.prisma.$transaction(async (tx) => {
      // CCP-A6 (C-2) — the C-1 / C-5 decision under the shared billing lock, in the transaction
      // that creates the CheckoutIntent: a governed apply or a webhook for this tenant serializes
      // with it. The checkout session itself is created after commit, outside it (C-3).
      await takeBillingLock(tx, input.tenant_id);
      const open = await tx.tenantSubscription.findFirst({ where: openBaseSubscription(input.tenant_id, product_key) });
      const release = await releaseFor(open, tx);
      if (release === null) assertCheckoutAllowed(open);
      await tx.checkoutIntent.create({
        data: {
          id: intent_id,
          tenant_id: input.tenant_id,
          user_id: input.user_id,
          plan_id: plan.id,
          provider: port.provider,
          terms_version: terms?.version ?? null,
          terms_sha256: terms?.sha256 ?? null,
          seat_quantity,
          term: chosen.term,
        },
      });
      if (terms !== null) {
        await tx.legalAcceptance.create({
          data: {
            id: uuidv7(),
            tenant_id: input.tenant_id,
            user_id: input.user_id,
            subject_email: input.user_email,
            document_key: terms.key,
            version: terms.version,
            sha256: terms.sha256,
            context: 'CHECKOUT',
            context_ref: intent_id,
            accepted_at: at,
          },
        });
      }
      // CCP-C2 (C-12) — consumed exactly once: bound to this checkout in this transaction.
      if (release !== null) await (this.conversions as CommercialConversionLedger).consumeForCheckoutInTx(tx, release, { id: intent_id, user_id: input.user_id }, at);
    });
    const session = await port.createCheckoutSession({
      intent_id,
      tenant_id: input.tenant_id,
      user_id: input.user_id,
      user_email: input.user_email,
      price_ref: price,
      account_ref,
      success_url: input.success_url,
      cancel_url: input.cancel_url,
      ...(seat_quantity !== null ? { quantity: seat_quantity } : {}),
      // Remaining-Work A1 — a Business checkout shows its renewal disclosure at submit too.
      // Billing terms — the disclosure states the CHOSEN term: its price and commitment (MONTHLY: none,
      // cancel anytime) and, for ANNUAL_COMMIT, the MONTHLY price it continues at (Q2).
      ...(personal
        ? { collect_address: true, disclosure: personalCheckoutDisclosure(checkoutDisclosureTerms(content, chosen, explicit)) ?? undefined }
        : { disclosure: businessCheckoutDisclosure(checkoutDisclosureTerms(content, chosen, explicit)) ?? undefined }),
    });
    await this.prisma.checkoutIntent.update({ where: { id: intent_id }, data: { provider_session_ref: session.session_ref } });
    return { url: session.url };
  }

  /**
   * The eligible organization billing profile; the tenant is then held to its region (§2.5). India
   * Billing §4.9 — the profile's country must be the routing country the region was chosen for (the
   * legacy route, `country` null, keeps the US-only profile rule of the bound port).
   */
  private async lockedBillingProfile(tenant_id: string, country: string | null = null): Promise<OrganizationBillingProfile> {
    if (this.orgProfile === undefined) throw new BillingRefusedError('ORGANIZATION_PROFILE_REQUIRED', 'organization_profile_incomplete');
    const r = await this.orgProfile.eligibleProfile(tenant_id);
    if ('refused' in r) throw new BillingRefusedError('ORGANIZATION_PROFILE_REQUIRED', r.refused);
    if (country !== null && r.profile.address.country.toUpperCase() !== country.toUpperCase()) throw new BillingRefusedError('ORGANIZATION_PROFILE_REQUIRED', 'organization_country_not_supported');
    if (!(await this.domainAuthoritative(tenant_id))) throw new BillingRefusedError('DOMAIN_VERIFICATION_REQUIRED');
    await this.orgProfile.lockRegion(tenant_id, r.profile.address.country.toUpperCase());
    return r.profile;
  }

  /** P3 §4 — fail closed: an unbound port or any lookup failure is not authoritative. */
  private async domainAuthoritative(tenant_id: string): Promise<boolean> {
    if (this.orgProfile === undefined) return false;
    try {
      return (await this.orgProfile.domainAuthoritative(tenant_id)) === true;
    } catch (e) {
      this.log.warn(`domain claim lookup failed for ${tenant_id}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /**
   * A1 §2.6 — the tenant's provider billing account, created from (or updated to)
   * the organization profile. Reuses the mapped account, else the latest
   * subscription's account; the mapping is persisted in TenantBillingAccount.
   */
  private async ensureBillingAccount(tenant_id: string, product_key: ProductKey, profile: OrganizationBillingProfile, port: BillingProviderPort = this.billing): Promise<string> {
    const provider = port.provider;
    const existing = await this.existingBillingAccount(tenant_id, product_key, provider);
    const account_ref = await port.upsertBillingAccount(existing, {
      tenant_id,
      legal_name: profile.legal_name,
      billing_email: profile.billing_email,
      address: profile.address,
    });
    // India Billing Q9 — one account per (tenant, provider): the routed web gateway's row only.
    await this.prisma.tenantBillingAccount.upsert({
      where: { tenant_id_provider: { tenant_id, provider } },
      create: { tenant_id, provider, account_ref },
      update: { provider, account_ref },
    });
    return account_ref;
  }

  /** The tenant's mapped provider billing account, else its latest subscription's (null: none yet). */
  private async existingBillingAccount(tenant_id: string, product_key: ProductKey, provider: BillingProviderKey = this.billing.provider): Promise<string | null> {
    const mapped = await this.prisma.tenantBillingAccount.findUnique({ where: { tenant_id_provider: { tenant_id, provider } } });
    if (mapped !== null && mapped.provider === provider) return mapped.account_ref;
    const prior = await this.prisma.tenantSubscription.findFirst({
      where: { tenant_id, product_key, billing_provider: provider, billing_account_ref: { not: null } },
      orderBy: { started_at: 'desc' },
    });
    return prior?.billing_account_ref ?? null;
  }

  async portal(tenant_id: string, product_key: ProductKey, return_url: string): Promise<{ url: string }> {
    if (!this.billing.isConfigured()) throw new BillingRefusedError('BILLING_UNAVAILABLE');
    const row = await this.prisma.tenantSubscription.findFirst({
      where: { tenant_id, product_key: assertProductKey(product_key), billing_provider: this.billing.provider, billing_account_ref: { not: null } },
      orderBy: { started_at: 'desc' },
    });
    if (row?.billing_account_ref == null) throw new BillingRefusedError('NO_BILLING_ACCOUNT');
    // A1 review — a commitment plan must not reach the provider's DEFAULT portal,
    // whose cancellation settings could contradict the (pending) annual terms.
    // It needs an explicit portal configuration set up to match the approved
    // contract (STRIPE_PORTAL_CONFIGURATION); until then the portal is refused.
    // CCP-A5 — the commitment term of the subscription's pinned version.
    const version = await this.prisma.planVersion.findUniqueOrThrow({ where: { id: row.plan_version_id } });
    const configuration = process.env['STRIPE_PORTAL_CONFIGURATION']?.trim() || undefined;
    // Billing terms — the commitment of the ROW's term (a MONTHLY row of a two-term version has none).
    if (subscriptionCommitmentMonths(row, planVersionTerms(version)) !== null && configuration === undefined) {
      throw new BillingRefusedError('PORTAL_NOT_CONFIGURED', 'the billing portal for commitment plans needs an approved portal configuration');
    }
    return this.billing.createPortalSession(row.billing_account_ref, return_url, configuration);
  }

  /** A verified provider event for the product's billing webhook. At most once per provider event id. */
  async handleEvent(evt: VerifiedBillingEvent, product_key: ProductKey, at: Date = new Date()): Promise<WebhookResult> {
    assertProductKey(product_key);
    // M-A12 — a store event names its store; every other event is the bound provider's (Stripe).
    const provider: BillingProviderKey = evt.provider ?? this.billing.provider;
    const seen = await this.prisma.billingEvent.findUnique({
      where: { provider_provider_event_id: { provider, provider_event_id: evt.id } },
    });
    if (seen !== null) return { outcome: 'DUPLICATE', tenant_id: null };

    const ref = evt.subscription_ref;
    const confirmation: BillingCommandConfirmation = { source: 'WEBHOOK', event_id: evt.id };
    const session = evt.checkout_session_ref ?? null;
    // A provider failure throws here: nothing is recorded, the redelivery retries.
    let result: ApplyResult =
      ref !== null
        ? await this.syncSubscription(ref, product_key, at, confirmation, provider)
        : evt.type === 'checkout.session.expired' && session !== null && this.providerCommands !== undefined
          ? await this.syncCheckoutSession(session, product_key, at, confirmation)
          : { outcome: 'IGNORED', detail: `event ${evt.type} carries no subscription`, tenant_id: null };
    // CCP-C4 — a verified event about a provider object of a pending billing adjustment (its own
    // object, or the subscription a discount acts on) re-reads that adjustment's effect and, when
    // the provider shows it, completes the request in the applying transaction (C-22, C-23).
    const adjusted = await this.syncAdjustmentsForEvent(evt, product_key, at, confirmation);
    if (adjusted.length > 0) {
      const applied = adjusted.filter((a) => a.outcome === 'APPLIED');
      const detail = `billing adjustment(s) ${adjusted.map((a) => a.detail).join(', ')}`;
      result =
        result.outcome === 'IGNORED' && applied.length > 0
          ? { outcome: 'APPLIED', detail, tenant_id: applied[0]?.tenant_id ?? result.tenant_id }
          : { ...result, detail: `${result.detail ?? ''}; ${detail}` };
    }

    await this.prisma.billingEvent.createMany({
      data: [
        {
          id: uuidv7(),
          provider,
          provider_event_id: evt.id,
          event_type: evt.type,
          event_created_at: evt.created,
          tenant_id: result.tenant_id,
          outcome: result.outcome,
          detail: result.detail?.slice(0, 500) ?? null,
        },
      ],
      skipDuplicates: true,
    });
    return result;
  }

  /** CCP-C4 — the pending adjustment commands a verified event concerns, each re-read and applied. */
  private async syncAdjustmentsForEvent(evt: VerifiedBillingEvent, product_key: ProductKey, at: Date, confirmation: BillingCommandConfirmation): Promise<ApplyResult[]> {
    if (this.adjustments === undefined || this.adjustmentLedger === undefined) return [];
    // M-A12 — store events never concern a Stripe billing adjustment.
    if (evt.provider !== undefined && evt.provider !== this.billing.provider) return [];
    const object_ref = evt.object_ref ?? null;
    const ors = [
      ...(object_ref !== null ? [{ provider_object_ref: object_ref }] : []),
      ...(evt.subscription_ref !== null ? [{ command_kind: { in: ['DISCOUNT_APPLY', 'DISCOUNT_REMOVE'] }, target_ref: evt.subscription_ref }] : []),
    ];
    if (ors.length === 0) return [];
    const cmds = await this.prisma.billingProviderCommand.findMany({
      where: { provider: this.billing.provider, product_key, command_kind: { in: [...C4_ADJUSTMENT_COMMAND_KINDS] }, state: { in: [...BILLING_COMMAND_UNCONFIRMED_STATES] }, OR: ors },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      take: 20,
    });
    const out: ApplyResult[] = [];
    for (const c of cmds) out.push(await this.syncAdjustmentCommand(c.id, product_key, at, confirmation));
    return out;
  }

  /**
   * CCP-C4 — re-read one billing adjustment's effect at the provider (outside any transaction) and,
   * when the provider shows it, CONFIRM the command, record the adjustment and apply the request in
   * ONE transaction under the billing lock (CommercialBillingAdjustmentLedger). Until then the
   * request stays APPLYING (pending-provider, C-23).
   */
  async syncAdjustmentCommand(command_id: string, product_key: ProductKey, at: Date = new Date(), confirmation: BillingCommandConfirmation = REFETCH_CONFIRMATION): Promise<ApplyResult> {
    assertProductKey(product_key);
    if (this.adjustments === undefined || this.adjustmentLedger === undefined) return { outcome: 'IGNORED', detail: 'billing adjustments are not configured', tenant_id: null };
    const cmd = await this.prisma.billingProviderCommand.findUnique({ where: { id: command_id } });
    if (cmd === null || !isAdjustmentCommandKind(cmd.command_kind) || cmd.product_key !== product_key) return { outcome: 'IGNORED', detail: 'not a billing adjustment of this product', tenant_id: null };
    if (!(BILLING_COMMAND_UNCONFIRMED_STATES as readonly string[]).includes(cmd.state)) return { outcome: 'IGNORED', detail: `${cmd.command_kind} ${cmd.state}`, tenant_id: cmd.tenant_id };
    // The provider read runs before (outside) the local transaction.
    const effect = await this.adjustments.readAdjustmentEffect(adjustmentRequestOf(cmd), cmd.provider_object_ref);
    if (effect.tenant_id !== null && effect.tenant_id !== cmd.tenant_id) {
      this.log.warn(`billing adjustment tenant mismatch for command ${cmd.id}`);
      return { outcome: 'IGNORED', detail: 'provider metadata tenant does not match the command', tenant_id: cmd.tenant_id };
    }
    if (!effect.present) return { outcome: 'IGNORED', detail: `${cmd.command_kind} not yet in effect at the provider`, tenant_id: cmd.tenant_id };
    const ledger = this.adjustmentLedger;
    const done = await this.prisma.$transaction(async (tx) => {
      await takeBillingLock(tx, cmd.tenant_id);
      return ledger.confirmInTx(tx, { command_id: cmd.id, effect, confirmation, at, correlation_id: `billing:${confirmation.source.toLowerCase()}:${confirmation.event_id ?? cmd.id}` });
    });
    return done.outcome === 'APPLIED'
      ? { outcome: 'APPLIED', detail: `${cmd.command_kind} confirmed; request ${done.change_request_id} APPLIED`, tenant_id: cmd.tenant_id }
      : { outcome: 'IGNORED', detail: done.detail, tenant_id: cmd.tenant_id };
  }

  /** Re-fetch one provider subscription and apply its current state. */
  async syncSubscription(
    subscription_ref: string,
    product_key: ProductKey,
    at: Date = new Date(),
    confirmation: BillingCommandConfirmation = REFETCH_CONFIRMATION,
    provider: BillingProviderKey = this.billing.provider,
  ): Promise<ApplyResult> {
    assertProductKey(product_key);
    // The provider read runs before (outside) the local transaction.
    // M-A12 W1-G item 4 — a store subscription is re-fetched from the store API, never from a payload.
    if (isStoreBillingProvider(provider)) {
      if (this.stores === undefined || !this.stores.isConfigured(provider)) return { outcome: 'IGNORED', detail: `${provider} billing is not configured`, tenant_id: null };
      return this.applyProviderState(await this.stores.retrieve(provider, subscription_ref), product_key, at, confirmation);
    }
    // India Billing §4.3 — a web row is re-fetched from ITS gateway; the bound provider (Stripe) is
    // exactly the bound port, as before.
    if (provider !== this.billing.provider) {
      const gateway = isWebBillingProvider(provider) && this.gateways !== undefined && this.gateways.configured(provider) ? this.gateways.billing(provider) : null;
      if (gateway === null) return { outcome: 'IGNORED', detail: `${provider} billing is not configured`, tenant_id: null };
      return this.applyProviderState(await gateway.retrieveSubscription(subscription_ref), product_key, at, confirmation);
    }
    const state = await this.billing.retrieveSubscription(subscription_ref);
    return this.applyProviderState(state, product_key, at, confirmation);
  }

  /**
   * CCP-C1 — re-fetch one checkout session and apply it: an EXPIRED session moves its CREATED
   * CheckoutIntent (same tenant, same product) to EXPIRED and confirms the expire commands on it,
   * in one transaction under the billing lock. Any other session status changes nothing here (a
   * completed session is applied through its subscription).
   */
  async syncCheckoutSession(
    session_ref: string,
    product_key: ProductKey,
    at: Date = new Date(),
    confirmation: BillingCommandConfirmation = REFETCH_CONFIRMATION,
    // India Billing §4.3 — a session of another web gateway (Razorpay) is read from its own command port.
    provider: BillingProviderKey = this.billing.provider,
  ): Promise<ApplyResult> {
    assertProductKey(product_key);
    const reader =
      provider === this.billing.provider
        ? this.providerCommands
        : isWebBillingProvider(provider) && this.gateways !== undefined && this.gateways.configured(provider)
          ? (this.gateways.commands(provider) ?? undefined)
          : undefined;
    if (reader === undefined) return { outcome: 'IGNORED', detail: 'checkout session reads are not configured', tenant_id: null };
    const session = await reader.retrieveCheckoutSession(session_ref);
    const intent = await this.prisma.checkoutIntent.findFirst({
      where: { provider: session.provider, provider_session_ref: session.session_ref },
      include: { plan: true },
    });
    if (intent === null) return { outcome: 'IGNORED', detail: 'checkout session is not linked to an Aramo checkout', tenant_id: null };
    const tenant_id = intent.tenant_id;
    if (intent.plan.product_key !== product_key) return { outcome: 'IGNORED', detail: `checkout session belongs to another product than ${product_key}`, tenant_id };
    if ((session.tenant_id !== null && session.tenant_id !== tenant_id) || (session.intent_id !== null && session.intent_id !== intent.id)) {
      this.log.warn(`checkout session metadata mismatch for ${session.session_ref}`);
      return { outcome: 'IGNORED', detail: 'provider session metadata does not match the Aramo record', tenant_id };
    }
    if (session.status !== 'expired') return { outcome: 'IGNORED', detail: `checkout session ${session.status}`, tenant_id };
    return this.prisma.$transaction(async (tx) => {
      await takeBillingLock(tx, tenant_id);
      const expired = await tx.checkoutIntent.updateMany({ where: { id: intent.id, status: 'CREATED' }, data: { status: 'EXPIRED' } });
      const confirmed = await confirmSessionCommandsInTx(tx, { tenant_id, product_key, session, confirmation, at });
      const detail = `checkout session expired${expired.count > 0 ? '; intent EXPIRED' : ''}${confirmed.length > 0 ? `; ${confirmed.length} command(s) confirmed` : ''}`;
      return { outcome: expired.count > 0 || confirmed.length > 0 ? 'APPLIED' : 'IGNORED', detail, tenant_id } as ApplyResult;
    });
  }

  async applyProviderState(
    state: ProviderSubscriptionState,
    product_key: ProductKey,
    at: Date = new Date(),
    confirmation: BillingCommandConfirmation = REFETCH_CONFIRMATION,
  ): Promise<ApplyResult> {
    assertProductKey(product_key);
    const existing = await this.prisma.tenantSubscription.findFirst({
      where: { billing_provider: state.provider, billing_subscription_ref: state.subscription_ref },
    });
    const intent =
      state.intent_id === null ? null : await this.prisma.checkoutIntent.findUnique({ where: { id: state.intent_id }, include: { plan: true } });
    const tenant_id = existing?.tenant_id ?? intent?.tenant_id ?? null;
    if (tenant_id === null) return { outcome: 'IGNORED', detail: 'subscription is not linked to an Aramo checkout', tenant_id: null };
    // CCP-A4 (MP-A2 N-12) — another product's subscription or checkout is never read,
    // ended or re-pointed through this product's webhook.
    if ((existing !== null && existing.product_key !== product_key) || (existing === null && intent !== null && intent.plan.product_key !== product_key)) {
      return { outcome: 'IGNORED', detail: `subscription belongs to another product than ${product_key}`, tenant_id };
    }
    // The provider metadata must agree with Aramo's own record: never let one
    // tenant's payment move another tenant's entitlement.
    if (state.tenant_id !== null && state.tenant_id !== tenant_id) {
      this.log.warn(`billing tenant mismatch for ${state.subscription_ref}`);
      return { outcome: 'IGNORED', detail: 'provider metadata tenant does not match the Aramo record', tenant_id };
    }
    if (intent !== null && intent.tenant_id !== tenant_id) {
      return { outcome: 'IGNORED', detail: 'checkout intent tenant does not match', tenant_id };
    }
    // P3 §4 — the domain claim lives in identity; read it before the billing transaction.
    // Sign Catalog v2 §4.3 — a PERSONAL plan's tenant has no organization domain: no domain hold.
    const planKind = existing !== null ? (await this.prisma.plan.findUnique({ where: { id: existing.plan_id }, select: { tenant_kind: true } }))?.tenant_kind : intent?.plan.tenant_kind;
    const domainOk = planKind === 'PERSONAL' || (await this.domainAuthoritative(tenant_id));
    // India Billing ruling Q6 — a RAZORPAY state carries no billing address: its country guard is the
    // tenant's routing region (read here, outside the billing transaction, like the domain claim).
    const razorpayOk = state.provider === 'RAZORPAY' ? await this.razorpayRegionOk(tenant_id, billingSegmentOf(planKind)) : null;

    return this.prisma.$transaction(async (tx) => {
      await takeBillingLock(tx, tenant_id);
      const mapped = mapProviderStatus(state.provider_status);
      const result = await this.applyLocked(tx, tenant_id, product_key, state, mapped, intent, domainOk, at, confirmation, razorpayOk);
      // CCP-C1 (C-22, C-23) — the state is applied: confirm the cancel commands it proves, in the
      // same transaction (never before the state is applied, never on a command's own commit).
      // Only a lifecycle wired with the command port confirms (SubscriptionModule always binds it;
      // commands are dispatched only through it). Unwired, nothing is confirmed: fail-safe, a
      // command stays pending-provider (C-23), never reported committed.
      if (this.providerCommands !== undefined) {
        const confirmed = await confirmSubscriptionCommandsInTx(tx, { tenant_id, product_key, state, ends: mapped.ends, confirmation, at });
        // CCP-C2 (C-13) — a self-service → governed conversion whose provider end is now confirmed
        // opens its governed row here, AFTER that end was applied, in this same transaction.
        if (confirmed.length > 0 && this.conversions !== undefined) {
          const done = await this.conversions.completeConfirmedInTx(tx, { command_ids: confirmed, at, correlation_id: `billing:${confirmation.source.toLowerCase()}:${confirmation.event_id ?? state.subscription_ref}` });
          if (done.length > 0) return { ...result, detail: `${result.detail ?? ''}; conversion ${done.map((d) => `${d.change_request_id} ${d.outcome}`).join(', ')}` };
        }
      }
      return result;
    });
  }

  /** The provider-state application under the billing lock (A1, P3 and A6 guards; unchanged). */
  private async applyLocked(
    tx: Tx,
    tenant_id: string,
    product_key: ProductKey,
    state: ProviderSubscriptionState,
    mapped: ReturnType<typeof mapProviderStatus>,
    intent: { id: string; tenant_id: string; user_id: string; plan_id: string; status: string; plan: { key: string; product_key: string } } | null,
    domainOk: boolean,
    at: Date,
    confirmation: BillingCommandConfirmation = REFETCH_CONFIRMATION,
    razorpayOk: boolean | null = null,
  ): Promise<ApplyResult> {
    const row = await tx.tenantSubscription.findFirst({
      where: { billing_provider: state.provider, billing_subscription_ref: state.subscription_ref, product_key },
    });
    // A1 §2.6 — activation guard (fail closed: a missing country is not US).
    // M-A12 A1-3 — Stripe stays US-only; a store is the merchant of record in its own countries.
    // India Billing ruling Q6 — Razorpay: the tenant's region must sell the segment through Razorpay.
    const countryOk = isStoreBillingProvider(state.provider) || webActivationCountryOk(state.provider, state.account_country, razorpayOk);
    // P3 §4 — and the domain guard (fail closed: not AUTHORITATIVE holds).
    const intent_id = intent?.id ?? null;
    await this.guardFlag(tx, tenant_id, state, intent_id, BILLING_COUNTRY_NOT_SUPPORTED, !countryOk, at);
    await this.guardFlag(tx, tenant_id, state, intent_id, DOMAIN_NOT_AUTHORITATIVE, !domainOk, at);
    const held = [...(countryOk ? [] : [BILLING_COUNTRY_HELD]), ...(domainOk ? [] : [DOMAIN_VERIFICATION_HELD])].join('; ');
    if (row !== null) return this.updateRow(tx, row, state, mapped, at, held);
    if (intent === null) return { outcome: 'IGNORED', detail: 'unknown subscription without a checkout intent', tenant_id } as ApplyResult;
    // CCP-A6 (C-6, C-7) — a NEW activation never ends an open governed subscription, in any
    // provider state and whenever its CheckoutIntent was created. Read under the billing lock.
    // A provider subscription that has ended no longer conflicts (C-9: a webhook-confirmed end
    // resolves the flag). Composed beside the country and domain holds (C-10).
    const governed = await tx.tenantSubscription.findFirst({ where: openBaseSubscription(tenant_id, product_key) });
    // CCP-C2 (C-12) — a valid conversion release that binds THIS activation lifts the hold; an
    // expired, consumed-elsewhere or non-matching one does not (the hold stands, C-6/C-7).
    let release: ConversionReleaseRow | null = null;
    let releaseNote = '';
    if (governed !== null && isGovernedSubscription(governed) && !mapped.ends && this.conversions !== undefined) {
      const target = await this.activationTarget(tx, intent, state, product_key);
      const verdict = await this.conversions.releaseForActivation(tx, {
        tenant_id,
        product_key,
        governed,
        intent,
        subscription_ref: state.subscription_ref,
        current_period_start: state.current_period_start,
        target: { plan_id: target.plan_id, plan_version_id: target.version?.id ?? null },
        at,
      });
      if (verdict.valid) release = verdict.release;
      else releaseNote = verdict.reason;
    }
    const governedConflict = governed !== null && isGovernedSubscription(governed) && !mapped.ends && release === null;
    await this.guardFlag(tx, tenant_id, state, intent_id, GOVERNED_SUBSCRIPTION_OPEN, governedConflict, at);
    const allHeld = [held, ...(governedConflict ? [releaseNote === '' ? GOVERNED_SUBSCRIPTION_HELD : `${GOVERNED_SUBSCRIPTION_HELD}; ${releaseNote}`] : [])].filter((h) => h !== '').join('; ');
    if (allHeld !== '') {
      // C-7(c)/(d) — IGNORED with the hold named; openRow is not reached, so no SELF_SERVICE row
      // opens, the governed row is untouched and the CheckoutIntent stays CREATED.
      this.log.warn(
        `${state.subscription_ref} held for reconciliation (country ${state.account_country ?? 'none'}${countryOk ? '' : ' not supported'}${domainOk ? '' : '; domain not authoritative'}${governedConflict ? '; governed subscription open' : ''})`,
      );
      return { outcome: 'IGNORED', detail: allHeld, tenant_id } as ApplyResult;
    }
    return this.openRow(tx, tenant_id, product_key, intent, state, mapped, at, release === null ? undefined : { release, confirmation });
  }

  /**
   * The plan and version an activation opens: the checkout plan, unless the provider price maps to
   * another sellable plan (a plan change made in the provider); the version is the price's PUBLISHED
   * version, else the plan's current one (CCP-A5).
   */
  private async activationTarget(
    tx: Tx,
    intent: { plan_id: string },
    state: ProviderSubscriptionState,
    product_key: ProductKey,
  ) {
    const resolved = await this.planForPrice(tx, state.price_ref, product_key, state.provider);
    const plan_id = resolved?.plan_id ?? intent.plan_id;
    const pinned = resolved !== null && resolved.version_status === 'PUBLISHED';
    const version = pinned ? await tx.planVersion.findUniqueOrThrow({ where: { id: resolved.plan_version_id } }) : await currentPublishedVersion(tx, plan_id);
    // Billing terms — the term the provider price sells (only when that price's version is the one opened).
    return { plan_id, version, term: pinned ? resolved.term : null };
  }

  /**
   * Raise (or keep) the open activation-guard flag for this provider
   * subscription and reason when the guard fails; resolve it when it passes.
   */
  private async guardFlag(
    tx: Tx,
    tenant_id: string,
    state: ProviderSubscriptionState,
    intent_id: string | null,
    reason: ActivationGuardReason,
    failing: boolean,
    at: Date,
  ): Promise<void> {
    if (!failing) {
      await tx.billingReconciliationFlag.updateMany({
        where: { provider: state.provider, subscription_ref: state.subscription_ref, reason, resolved_at: null },
        data: { resolved_at: at },
      });
      return;
    }
    // The partial unique index (provider, subscription_ref, reason) WHERE
    // resolved_at IS NULL makes a repeated sync a no-op.
    await tx.$executeRaw`
      INSERT INTO "subscription"."BillingReconciliationFlag"
        ("id", "tenant_id", "provider", "subscription_ref", "intent_id", "reason", "account_country")
      VALUES (${uuidv7()}::uuid, ${tenant_id}::uuid, ${state.provider}, ${state.subscription_ref},
              ${intent_id}::uuid, ${reason}, ${state.account_country})
      ON CONFLICT ("provider", "subscription_ref", "reason") WHERE "resolved_at" IS NULL DO NOTHING`;
  }

  private async updateRow(
    tx: Tx,
    row: {
      id: string;
      tenant_id: string;
      plan_id: string;
      plan_version_id: string;
      product_key: string;
      status: string;
      grace_until: Date | null;
      ended_at: Date | null;
      activated_by: string | null;
      commitment_end: Date | null;
      current_period_end: Date | null;
      seat_quantity: number | null;
      seat_pending_quantity: number | null;
      term?: string | null;
    },
    state: ProviderSubscriptionState,
    provider: ReturnType<typeof mapProviderStatus>,
    at: Date,
    heldDetail = '',
  ): Promise<ApplyResult> {
    if (row.ended_at !== null) {
      // An ended subscription is never reopened; a resubscription is a new checkout.
      return { outcome: 'IGNORED', detail: 'subscription already ended', tenant_id: row.tenant_id, subscription_id: row.id };
    }
    // A1 §2.6 / P3 §4 — a non-US billing country or a non-AUTHORITATIVE domain
    // never moves a non-sending subscription to a sending status (no activation /
    // reactivation). Every other change (cancellation, past-due, period, plan)
    // still applies.
    // "Sending" is the effective state (a PAST_DUE row past its grace does not send).
    const guarded = heldDetail !== '';
    const held = guarded && !subscriptionSends(row, at) && SENDING.has(provider.status);
    const mapped = held ? { status: row.status, grace: false, ends: false } : provider;
    const grace_until = held
      ? row.grace_until
      : mapped.grace
        ? // M-A12 — a store in its own grace period sets the grace end.
          (state.store?.grace_until ??
          (row.status === 'PAST_DUE' && row.grace_until !== null ? row.grace_until : new Date(at.getTime() + graceDays() * 86_400_000)))
        : null;
    // A plan change made in the provider (its price maps to another catalog plan or version).
    // CCP-A5 (N-17) — re-pin plan_version_id under a named reason; the DB trigger records it.
    const pin = await this.repinTarget(tx, row, state.price_ref, state.provider);
    if (pin !== null) {
      await tx.$executeRaw`SELECT set_config('aramo.subscription_pin_reason', ${PIN_REASON_PROVIDER_PLAN_CHANGE}, true), set_config('aramo.subscription_pin_price_ref', ${state.price_ref ?? ''}, true)`;
    }
    // A1 — a cancellation that would end the subscription before the commitment
    // term is flagged for the (pending) annual-commitment terms; it is never
    // silently treated as month-to-month and no fee is invented.
    // M-A12 A1-1 — a store product change inside the subscription (e.g. monthly → annual in the same
    // store group) moves the billed interval: MONTH clears the commitment, YEAR starts the plan's.
    const storeTerms = await this.storeIntervalUpdate(tx, row, state, pin?.plan_version_id ?? row.plan_version_id);
    // Billing terms — a provider price change between the terms of a version (e.g. the post-commitment move to
    // the MONTHLY price, or MONTHLY → ANNUAL_COMMIT) moves the row's term; ANNUAL_COMMIT starts its commitment.
    const termTerms = await this.termUpdate(tx, row, state, pin);
    const commitment_end =
      termTerms.commitment_end !== undefined
        ? termTerms.commitment_end
        : storeTerms !== null && 'commitment_end' in storeTerms
          ? (storeTerms.commitment_end ?? null)
          : row.commitment_end;
    const cancelWithin =
      state.cancel_at_period_end && commitment_end !== null && state.current_period_end.getTime() < commitment_end.getTime();
    // Sign Business per-seat pricing (directive v1.0 §3.3.2) — the purchased seats follow the provider item
    // quantity on a per-seat version (a decrease scheduled for period end keeps the paid seats until then).
    const seats = await this.seatColumns(tx, pin?.plan_version_id ?? row.plan_version_id, state, row);
    await tx.tenantSubscription.update({
      where: { id: row.id },
      data: {
        status: mapped.status,
        grace_until,
        current_period_end: state.current_period_end,
        cancel_at_period_end: state.cancel_at_period_end,
        cancel_requested_within_commitment: cancelWithin,
        // M-A12 — a store subscription has no provider billing account.
        billing_account_ref: isStoreBillingProvider(state.provider) ? null : state.account_ref,
        ...(state.store !== undefined ? { store_product_id: state.store.product_id, store_environment: state.store.environment } : {}),
        ...(storeTerms ?? {}),
        ...termTerms,
        provider_state_at: at,
        ended_at: mapped.ends ? at : null,
        ...(pin !== null ? { plan_id: pin.plan_id, plan_version_id: pin.plan_version_id } : {}),
        ...seats,
      },
    });
    const reactivated = !SENDING.has(row.status) && SENDING.has(mapped.status);
    if (guarded) {
      return {
        outcome: 'IGNORED',
        detail: `${heldDetail} (${row.status} -> ${mapped.status}${held ? `, ${provider.status} withheld` : ''})`,
        tenant_id: row.tenant_id,
        subscription_id: row.id,
      };
    }
    return {
      outcome: 'APPLIED',
      detail: `${row.status} -> ${mapped.status}`,
      tenant_id: row.tenant_id,
      subscription_id: row.id,
      ...(reactivated && row.activated_by !== null ? { activated_owner_user_id: row.activated_by } : {}),
    };
  }

  private async openRow(
    tx: Tx,
    tenant_id: string,
    product_key: ProductKey,
    intent: { id: string; user_id: string; plan_id: string; plan: { key: string }; seat_quantity?: number | null; term?: string | null },
    state: ProviderSubscriptionState,
    mapped: ReturnType<typeof mapProviderStatus>,
    at: Date,
    conversion?: { release: ConversionReleaseRow; confirmation: BillingCommandConfirmation },
  ): Promise<ApplyResult> {
    if (mapped.ends) return { outcome: 'IGNORED', detail: 'checkout subscription already ended', tenant_id };
    // The plan is the one the owner chose at checkout; a provider price that maps
    // to a different sellable plan wins (plan change made in the provider).
    // CCP-A5 — the price resolves to a VERSION; else the checkout plan's current version.
    const { plan_id, version, term: priceTerm } = await this.activationTarget(tx, intent, state, product_key);
    const plan = await tx.plan.findUniqueOrThrow({ where: { id: plan_id } });
    if (plan.product_key !== product_key) return { outcome: 'IGNORED', detail: `checkout plan belongs to another product than ${product_key}`, tenant_id };
    if (version === null) return { outcome: 'IGNORED', detail: `plan ${plan.key} has no published version`, tenant_id };
    const terms = planVersionTerms(version).plan;
    // Sign Business per-seat pricing (directive v1.0 §3.3.2) — the purchased seats of a per-seat version:
    // the provider item quantity, else the checkout's seats, else 1 (a store purchase is one seat, R-4).
    const seat_quantity =
      priceUnitOf(planVersionTerms(version)) === 'SEAT'
        ? (isStoreBillingProvider(state.provider) ? 1 : (state.quantity ?? intent.seat_quantity ?? 1))
        : null;
    const open = await tx.tenantSubscription.findFirst({ where: openBaseSubscription(tenant_id, product_key) });
    // CCP-A6 (C-6) — defence in depth: applyProviderState holds a governed conflict before this
    // point; openRow itself never ends a governed row either.
    // CCP-C2 (C-12) — except the one governed row a valid conversion release names for this activation.
    const converts = open !== null && conversion !== undefined && conversion.release.governed_subscription_id === open.id && isGovernedSubscription(open);
    if (open !== null && isGovernedSubscription(open) && !converts) {
      return { outcome: 'IGNORED', detail: GOVERNED_SUBSCRIPTION_HELD, tenant_id };
    }
    const sends = SENDING.has(mapped.status);
    if (open !== null && !sends) {
      // Never end a working subscription for a payment that has not gone through.
      return { outcome: 'IGNORED', detail: `checkout ${mapped.status}; the open subscription is kept`, tenant_id };
    }
    if (open !== null) {
      await tx.tenantSubscription.update({ where: { id: open.id }, data: { ended_at: at, status: open.status === 'ACTIVE' ? 'CANCELED' : open.status } });
    }
    const id = uuidv7();
    const anchor = state.current_period_start.getTime() > 0 ? state.current_period_start : at;
    // M-A12 A1-1 — a store subscription's interval comes from its pinned product: MONTH carries no
    // commitment (the user cancels any time in the store), YEAR the plan's commitment.
    const store_interval = isStoreBillingProvider(state.provider) ? await storePinInterval(tx, state.provider, state.price_ref) : null;
    if (isStoreBillingProvider(state.provider) && store_interval === null) return { outcome: 'IGNORED', detail: `${state.provider} product is not pinned to a plan`, tenant_id };
    // Sign Monthly and Annual-Commitment Pricing v1.0 §3.3 — on a version with explicit terms the row records
    // its term and the commitment comes from it: the provider price's term, else the checkout's, else the
    // default. A store purchase is MONTHLY (the stores sell the MONTHLY term only). A version without explicit
    // terms keeps the legacy rule (no term recorded; its plan commitment, none for a monthly store row).
    const content = planVersionTerms(version);
    const term: BillingTerm | null = !hasExplicitTerms(content)
      ? null
      : isStoreBillingProvider(state.provider)
        ? store_interval === 'MONTH'
          ? 'MONTHLY'
          : null
        : (priceTerm ?? (intent.term === 'MONTHLY' || intent.term === 'ANNUAL_COMMIT' ? intent.term : null) ?? defaultBillingTerm(content)?.term ?? null);
    const commitment_months = store_interval === 'MONTH' ? null : hasExplicitTerms(content) ? (term === null ? null : (billingTermOf(content, term)?.commitment_months ?? null)) : terms.commitment_months;
    await tx.tenantSubscription.create({
      data: {
        id,
        tenant_id,
        plan_id,
        plan_version_id: version.id,
        product_key,
        composition_role: BASE_COMPOSITION,
        commitment_start: commitment_months !== null ? anchor : null,
        commitment_end: commitment_months !== null ? addMonthsClamped(anchor, commitment_months) : null,
        eligibility_state: terms.eligibility !== null ? 'OK' : null,
        eligibility_checked_at: terms.eligibility !== null ? at : null,
        period_anchor: anchor,
        source: 'SELF_SERVICE',
        created_by: intent.user_id,
        activated_by: intent.user_id,
        status: mapped.status,
        grace_until: mapped.grace ? (state.store?.grace_until ?? new Date(at.getTime() + graceDays() * 86_400_000)) : null,
        billing_provider: state.provider,
        billing_account_ref: isStoreBillingProvider(state.provider) ? null : state.account_ref,
        billing_subscription_ref: state.subscription_ref,
        ...(state.store !== undefined && store_interval !== null
          ? { store_product_id: state.store.product_id, store_environment: state.store.environment, store_interval }
          : {}),
        current_period_end: state.current_period_end,
        cancel_at_period_end: state.cancel_at_period_end,
        provider_state_at: at,
        seat_quantity,
        term,
      },
    });
    await tx.checkoutIntent.update({ where: { id: intent.id }, data: { status: 'COMPLETED', completed_at: at } });
    if (converts && open !== null && conversion !== undefined) {
      // C-12 / C-14 — both rows and the request are linked through the release, and audited.
      await (this.conversions as CommercialConversionLedger).convertedInTx(tx, {
        release: conversion.release,
        governed: open,
        self_service_subscription_id: id,
        intent_id: intent.id,
        subscription_ref: state.subscription_ref,
        at,
        correlation_id: `billing:${conversion.confirmation.source.toLowerCase()}:${conversion.confirmation.event_id ?? state.subscription_ref}`,
      });
    }
    return {
      outcome: 'APPLIED',
      detail: `opened ${mapped.status}${open !== null ? ` (ended ${open.source}${converts ? `; conversion ${conversion?.release.change_request_id}` : ''})` : ''}`,
      tenant_id,
      subscription_id: id,
      ...(sends ? { activated_owner_user_id: intent.user_id } : {}),
    };
  }

  /**
   * Sign Business per-seat pricing — the seat columns of a row after a provider update. Not per seat: both
   * null. Per seat: the provider quantity (a store row is one seat), except while a decrease is scheduled
   * for period end: the paid seats are kept until the period rolls over (the provider period end moves past
   * the stored one), then the provider quantity applies and the schedule clears. A provider quantity other
   * than the scheduled one (a change made elsewhere) replaces both.
   */
  private async seatColumns(
    tx: Tx,
    plan_version_id: string,
    state: ProviderSubscriptionState,
    row: { current_period_end: Date | null; seat_quantity: number | null; seat_pending_quantity: number | null },
  ): Promise<{ seat_quantity: number | null; seat_pending_quantity: number | null }> {
    const version = await tx.planVersion.findUniqueOrThrow({ where: { id: plan_version_id } });
    if (priceUnitOf(planVersionTerms(version)) !== 'SEAT') return { seat_quantity: null, seat_pending_quantity: null };
    const quantity = isStoreBillingProvider(state.provider) ? 1 : (state.quantity ?? row.seat_quantity ?? 1);
    return seatColumnsAfterProviderState({ ...row, provider_quantity: quantity, provider_period_end: state.current_period_end });
  }

  /**
   * Billing terms — the term / commitment columns of a WEB row after a provider update ({}: unchanged). The
   * term the provider price sells on the row's (re-)pinned version; a version without explicit terms carries
   * no term. → ANNUAL_COMMIT starts a 12-month commitment at the provider period start; → MONTHLY keeps the
   * commitment columns as they stand (a commitment is never released by a price change).
   */
  private async termUpdate(
    tx: Tx,
    row: { term?: string | null; plan_version_id: string; product_key: string },
    state: ProviderSubscriptionState,
    pin: PriceResolution | null,
  ): Promise<{ term?: BillingTerm | null; commitment_start?: Date; commitment_end?: Date }> {
    if (!isWebBillingProvider(state.provider)) return {};
    const version_id = pin?.plan_version_id ?? row.plan_version_id;
    const content = planVersionTerms(await tx.planVersion.findUniqueOrThrow({ where: { id: version_id } }));
    if (!hasExplicitTerms(content)) return pin !== null && row.term != null ? { term: null } : {};
    const sold = pin ?? (await this.planForPrice(tx, state.price_ref, assertProductKey(row.product_key), state.provider));
    const next = sold !== null && sold.plan_version_id === version_id ? sold.term : null;
    if (next === null || next === row.term) return {};
    if (next === 'ANNUAL_COMMIT') {
      const months = billingTermOf(content, 'ANNUAL_COMMIT')?.commitment_months ?? null;
      const anchor = state.current_period_start.getTime() > 0 ? state.current_period_start : new Date();
      return months === null ? { term: next } : { term: next, commitment_start: anchor, commitment_end: addMonthsClamped(anchor, months) };
    }
    return { term: next };
  }

  /** M-A12 A1-1 — the interval / commitment columns of a store row after a provider update (null: unchanged). */
  private async storeIntervalUpdate(
    tx: Tx,
    row: { commitment_end: Date | null },
    state: ProviderSubscriptionState,
    plan_version_id: string,
  ): Promise<{ store_interval: 'MONTH' | 'YEAR'; commitment_start?: Date | null; commitment_end?: Date | null } | null> {
    if (!isStoreBillingProvider(state.provider)) return null;
    const interval = await storePinInterval(tx, state.provider, state.price_ref);
    if (interval === null) return null;
    if (interval === 'MONTH') return { store_interval: 'MONTH', commitment_start: null, commitment_end: null };
    if (row.commitment_end !== null) return { store_interval: 'YEAR' };
    const version = await tx.planVersion.findUniqueOrThrow({ where: { id: plan_version_id } });
    const months = planVersionTerms(version).plan.commitment_months;
    const anchor = state.current_period_start.getTime() > 0 ? state.current_period_start : new Date();
    return months === null ? { store_interval: 'YEAR' } : { store_interval: 'YEAR', commitment_start: anchor, commitment_end: addMonthsClamped(anchor, months) };
  }

  /**
   * A provider price → a VERSION of a sellable plan of the SAME product (CCP-A4, CCP-A5 N-17),
   * else null: a version pin first, else the STRIPE_PLAN_PRICES cutover fallback onto the
   * plan's current (unpinned) PUBLISHED version.
   */
  private async planForPrice(tx: Tx, price_ref: string | null, product_key: ProductKey, provider: BillingProviderKey = this.billing.provider): Promise<PriceResolution | null> {
    if (price_ref === null) return null;
    // M-A12 — a store product resolves through its store pins only (no env fallback).
    if (isStoreBillingProvider(provider)) return resolveStoreProductToVersion(tx, provider, price_ref, product_key);
    // India Billing §4.3 — a web price resolves through ITS gateway's pins (Razorpay: no env fallback).
    return resolvePriceToVersion(tx, price_ref, product_key, this.prices(), provider === 'RAZORPAY' ? 'RAZORPAY' : 'STRIPE');
  }

  /**
   * CCP-A5 — the version a provider update moves a subscription to, or null to keep its pin.
   * Kept: no resolution; the same version; an env-mapped price of the SAME plan (the env cannot
   * tell versions apart, so a grandfathered row stays on its version); a target that is not
   * PUBLISHED (a re-pin onto a RETIRED version is never made; the DB refuses it as well).
   */
  private async repinTarget(
    tx: Tx,
    row: { plan_id: string; plan_version_id: string; product_key: string },
    price_ref: string | null,
    provider: BillingProviderKey = this.billing.provider,
  ): Promise<PriceResolution | null> {
    const r = await this.planForPrice(tx, price_ref, assertProductKey(row.product_key), provider);
    if (r === null || r.plan_version_id === row.plan_version_id) return null;
    // M-A12 — a store product is stable across versions of its plan: the same plan keeps its pin
    // (grandfathering), as with an env-mapped price.
    if ((r.source === 'ENV' || r.source === 'STORE') && r.plan_id === row.plan_id) return null;
    if (r.version_status !== 'PUBLISHED') {
      this.log.warn(`provider price ${price_ref ?? ''} maps to a ${r.version_status} version; subscription pin kept`);
      return null;
    }
    return r;
  }

  /**
   * A1 — re-check eligibility-bound plans (Business Professional ⇐ ATS). A lapse
   * is RECORDED and surfaced to the tenant and the operator; sending and the
   * current commitment are kept (no automatic downgrade or price change — that
   * is a commercial decision). Recovery clears it.
   */
  async refreshEligibility(product_key: ProductKey, at: Date = new Date()): Promise<{ checked: number; lapsed: number; restored: number }> {
    // CCP-A5 — the eligibility rule is a term of the subscription's PINNED version.
    const open = await this.prisma.tenantSubscription.findMany({
      where: { product_key: assertProductKey(product_key), composition_role: BASE_COMPOSITION, ended_at: null },
      include: { plan: true, plan_version: true },
    });
    const rows = open.flatMap((r) => {
      const rule = planVersionTerms(r.plan_version).plan.eligibility;
      return rule === null ? [] : [{ ...r, rule }];
    });
    const tally = { checked: 0, lapsed: 0, restored: 0 };
    for (const r of rows) {
      tally.checked += 1;
      const ok = await this.eligible(r.tenant_id, r.rule);
      const next = ok ? 'OK' : 'LAPSED';
      if (next !== r.eligibility_state) {
        if (next === 'LAPSED') tally.lapsed += 1;
        else tally.restored += 1;
        this.log.warn(`plan eligibility ${r.eligibility_state ?? 'unknown'} -> ${next} for tenant ${r.tenant_id} (${r.plan.key})`);
      }
      await this.prisma.tenantSubscription.update({ where: { id: r.id }, data: { eligibility_state: next, eligibility_checked_at: at } });
    }
    return tally;
  }

  /** Re-fetch every open provider-linked subscription of the product (missed webhooks heal). */
  async reconcile(product_key: ProductKey, at: Date = new Date(), limit = 200): Promise<{ checked: number; applied: number; failed: number; results: ApplyResult[] }> {
    const rows = await this.prisma.tenantSubscription.findMany({
      where: { product_key: assertProductKey(product_key), ended_at: null, billing_subscription_ref: { not: null } },
      select: { billing_subscription_ref: true, billing_provider: true },
      orderBy: { provider_state_at: { sort: 'asc', nulls: 'first' } },
      take: limit,
    });
    const tally = { checked: 0, applied: 0, failed: 0, results: [] as ApplyResult[] };
    for (const r of rows) {
      tally.checked += 1;
      try {
        // M-A12 — each row is re-fetched from its own provider (a store row from the store API).
        const provider = (r.billing_provider ?? this.billing.provider) as BillingProviderKey;
        const res = await this.syncSubscription(r.billing_subscription_ref as string, product_key, at, REFETCH_CONFIRMATION, provider);
        if (res.outcome === 'APPLIED') tally.applied += 1;
        tally.results.push(res);
      } catch (err) {
        tally.failed += 1;
        if (!(err instanceof BillingProviderUnavailableError)) this.log.error(`reconcile failed: ${(err as Error).message}`);
      }
    }
    return tally;
  }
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
