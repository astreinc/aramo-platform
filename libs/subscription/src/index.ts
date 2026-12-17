export { SubscriptionModule } from './lib/subscription.module.js';
// D-7(b) (LOCKED) R-6 + R-7 — the organization facts the commercial services read through the hosting app's binding.
// CCP-A4 (MP-A2 N-6, N-10, N-11) — the closed product registry and the explicit product context.
export { AllowanceService } from './lib/allowance.service.js';
// Aramo Sign launch — subscription lifecycle + billing provider.
export { StripeBillingProvider } from './lib/billing/stripe-billing.provider.js';
// Stripe API Upgrade directive v1.0 §4 Q2 — the explicit live-billing switch.
export { SIGN_STRIPE_LIVE_BILLING_FLAG, liveStripeBillingEnabled, liveStripeBillingHeld } from './lib/billing/live-billing-switch.js';
// CCP-C3 — the read-only provider port, its GET-only Stripe adapter and the read-through status service.
export { StripeBillingReadAdapter } from './lib/billing/stripe-billing-read.adapter.js';
export { BillingStatusReadService } from './lib/billing/billing-status-read.service.js';
// CCP-R3 (CCP-A1 Amendment A1, LOCKED) — field authorization of tenant-specific monetary figures.
// CCP-R3 (TD-A7-5) — the one entitlement-without-subscription rule (C6 report and D3 alert).
// CCP-C5 — tax is a designed disabled state until Stripe Tax registration (no flag enables it).
// CCP-C1 — the Stripe command outbox and the webhook inbox.
export { BillingCommandService } from './lib/billing/billing-command.service.js';
// CCP-C7 — tenant self-service visibility and the owner's cancel / upgrade (gated by APPROVED terms).
export { SelfServiceBillingService } from './lib/billing/self-service-billing.service.js';
export { BillingWebhookInboxService } from './lib/billing/billing-webhook-inbox.service.js';
// CCP-B3 — the read-only Subscriptions workbench and tenant Commercial tab reads (no money).
export { CommercialSubscriptionReadService } from './lib/commercial/commercial-subscription-read.service.js';
// CCP-C6 — the read-only Finance reports (renewals, outstanding payments, reconciliation).
export { BillingFinanceReportService } from './lib/billing/billing-finance-report.service.js';
// CCP-D2 — revenue reporting (MRR / ARR / renewal pipeline) derived from commercial records; no ledger.
export { BillingRevenueReportService } from './lib/billing/billing-revenue-report.service.js';
export { SubscriptionLifecycleService } from './lib/billing/subscription-lifecycle.service.js';
export { openDevelopmentSubscription } from './lib/development-subscription.js';
export { PrismaService as SubscriptionPrismaService } from './lib/prisma/prisma.service.js';

/** The Aramo Sign envelope allowance and the usage-stream event it writes. */
export const ESIGN_ENVELOPE_ALLOWANCE = 'sign.envelopes';
export const ESIGN_ENVELOPE_SENT_EVENT = 'sign.envelope.sent';
// Commercial Plans Amendment A1 — capacity (storage), eligibility, legal registry.
export { CapacityService } from './lib/capacity.service.js';
export { PLAN_ELIGIBILITY_PORT, type PlanEligibilityPort, type PlanEligibilityRule } from './lib/billing/plan-eligibility.port.js';
export { LegalAcceptanceService } from './lib/legal/legal-acceptance.service.js';
// Privacy Notice 1.1 remediation E-6 — account-holder change notice and delivery evidence.
export { LegalChangeNoticeRepository } from './lib/legal/legal-change-notice.repository.js';
export {
  LegalChangeNoticeService,
  sendErrorCode,
  type AccountHolder,
  type AccountHolderSource,
  type LegalChangeNoticeDeps,
  type LegalChangeNoticeRunOptions,
  type LegalChangeNoticeRunResult,
  type LegalNoticeMailer,
} from './lib/legal/legal-change-notice.service.js';
// COMING-SOON-1 (LOCKED d81df592) — the one "coming soon" list and the one set of feature names.
// Sign Signup Amendment A1 (Organization Details, US only) §2.6 — the organization billing profile port.
// Aramo-Sign-Personal-Free-Launch-Directive-v1_1-LOCKED §4 — the FREE subscription.
export { FreePersonalSubscriptionService, openFreePersonalInTx } from './lib/free-personal-subscription.js';
// CCP-A2 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.1 row A2) — the commercial audit
// stream, the versioned commercial policy (fail-closed parser) and its pure boundary checks.
export { CommercialPolicyRepository } from './lib/commercial/commercial-policy.repository.js';
export { CommercialAuditRepository } from './lib/commercial/commercial-audit.repository.js';
// CCP-A3 (PBD §5.1 row A3) — change request, approval, eligibility; the D9 attestation store.
export { CommercialOperatorRepository } from './lib/commercial/commercial-operator.repository.js';
export { CommercialChangeRequestService } from './lib/commercial/commercial-change-request.service.js';
// CCP-A6 (PBD §5.1 row A6; Conversion Rule C-21…C-24) — the transactional apply and the shared
// billing lock / governed-subscription predicate.
export { CommercialApplyService } from './lib/commercial/commercial-apply.service.js';
// CCP-A6-R — the shared apply refusal / failure records (stable codes + operator explanations).
// CCP-B2-backend — the governed catalog publish / retire apply.
export { CommercialCatalogApplyService } from './lib/commercial/commercial-catalog-apply.service.js';
// CCP-B5-R (TD-B5-1) — the governed POLICY_ACTIVATE apply (requester-only; APPROVED → APPLYING → APPLIED).
export { CommercialPolicyApplyService } from './lib/commercial/commercial-policy-apply.service.js';
// India Billing Regions + Razorpay (ruling Q3, §4.10) — the governed BILLING_REGION_CHANGE apply and the
// console reads behind Commercial › Billing regions.
export { CommercialBillingRegionApplyService, CommercialBillingRegionReadService } from './lib/commercial/commercial-billing-region-apply.service.js';
// CCP-B4 (PBD §5.3 row B4; MP-A2 N-3) — enterprise contract records (written only by the A6
// apply; state, plan and commitment read through TenantSubscription) and their read model.
export { ContractRepository } from './lib/commercial/commercial-contract.repository.js';
// CCP-C8-PR (Aramo-CCP-Program-Build-Directive-Amendment-A2-Payment-Record-v1_0-LOCKED) — PAYMENT_RECORD:
// contract payment terms (PR-1), the receipt attestation and its PREPAID activation gate (PR-7, §4.3), and
// the derived payment status (PR-10).
export { ContractPaymentReadService, unlinkedReceipts } from './lib/commercial/commercial-payment-record.js';
export { takeBillingLock } from './lib/billing/governed-subscription.js';
// CCP-C2 (PBD §5.2 row C2; Conversion Rule C-11…C-15, C-29) — governed manual ↔ self-service conversion.
export { CommercialConversionLedger } from './lib/commercial/commercial-conversion.ledger.js';
export { CommercialConversionService } from './lib/commercial/commercial-conversion.service.js';
// CCP-C4 — credits, discounts and refunds (Stripe test mode; NOT DELIVERED until the refund policy).
export { CommercialBillingAdjustmentLedger } from './lib/commercial/commercial-billing-adjustment.ledger.js';
// CCP-DG — the refund dual gate (Charter Amendment A2 RX-5…RX-9).
export { evaluateRefundExecution } from './lib/commercial/refund-execution-gate.js';
// CCP-C4-P — the refundable remainder (Amendment A1 RF-3…RF-5) and the refund report.
export { RefundablePaymentsService } from './lib/commercial/refundable-payments.service.js';
export { RefundRemainderGate, refundReservations } from './lib/commercial/refund-remainder.gate.js';
export { CommercialRefundReportService } from './lib/commercial/commercial-refund-report.service.js';
export { CommercialBillingAdjustmentService } from './lib/commercial/commercial-billing-adjustment.service.js';
// CCP-A8 (PBD §5.1 row A8; DDR v1.2 §3.2(5)) — the support exception overlay.
export { SupportExtensionService } from './lib/commercial/support-extension.service.js';
export { C16_QUERY_A, checkoutCutoverReport, formatCheckoutCutoverReport, type CheckoutCutoverReport } from './lib/billing/checkout-cutover-check.js';
// CCP-B5 (PBD §5.3 row B5; TD-A9-16) — the POLICY_ACTIVATE apply (NC-5 snapshot re-check),
// policy drafts, the read-only audit export and the operator roster with chain state.
export { activatePolicyVersionInTx } from './lib/commercial/commercial-policy-activation.js';
export { CommercialPolicyGovernanceService } from './lib/commercial/commercial-policy-governance.service.js';
export { CommercialAuditExportService } from './lib/commercial/commercial-audit-export.service.js';
export { CommercialOperatorRosterService } from './lib/commercial/commercial-operator-roster.service.js';
// CCP-A5 (PBD §5.1 row A5; MP-A2 N-15…N-19; Charter D3) — plan versions, the provider price
// pinned to the version, and the read-only cutover parity check. Publishing and retiring are
// repository methods applied by CCP-A6 from approved change requests.
export { PlanVersionRepository, currentPublishedVersion } from './lib/plan-version.repository.js';
// CCP-B2 (PBD §5.3 row B2) — the product and plan catalog read, and the DRAFT-only catalog writes
// (publish and retire are change requests applied by CCP-A6).
export { CommercialCatalogService } from './lib/commercial/commercial-catalog.service.js';
// CCP PLAN_CREATE (catalog row 17) — the pure plan-creation model.
export { checkProviderPriceParity, effectiveProviderPrice, resolvePriceToVersion } from './lib/billing/provider-price.js';
// CCP-A9 (PBD §5.1 row A9) — governed role change (identity writes), the last-owner marker
// and the one-time D7 platform-owner bootstrap command.
export { effectivePlatformOwners, readPlatformSubject } from './lib/commercial/commercial-role-change.js';
export { runPlatformOwnerBootstrap } from './lib/commercial/commercial-platform-owner-bootstrap.js';
// COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + RQ-1 (S4d) — the identity side of the governed role change: org-service's
// roles/replace (governed platform mode), the role-sync states and the retry backoff.
// CCP-D1 (PBD §5.4 row D1) — the usage metric registry, the watermark roll-up worker, the
// reconciliation check and the read side (read-only until reconciled; no pricing).
export {
  USAGE_METRICS,
  USAGE_METRIC_SOURCES,
  usageMetricOf,
  usageMetricsOf,
  type UsageMetricDefinition,
  type UsageMetricSource,
} from './lib/usage/usage-metrics.js';
export { UsageRollupService } from './lib/usage/usage-rollup.service.js';
// CCP-D3 — observability: the operational alert register (exception management), the alert
// scanner and the billing / approval counts-and-states metrics.
export { CommercialAlertService } from './lib/observability/commercial-alert.service.js';

// Sign usage / metered billing (Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §3 item 2,
// §5 D-2; Amendment A1 §A1.1) — the metered-unit registry, the UsageRecorder port every metered
// feature calls (bound to MeteredUsageService under USAGE_RECORDER), the period aggregation and the
// provider reporting outbox (Stripe Billing Meter Events) behind SIGN_USAGE_BILLING_ENABLED.
// COMMERCE-OWNER-1 (LOCKED) S5 / R-8 — the usage ingest from the product outboxes and the F-2 tenant-reset summary.
export { UsageIngestService } from './lib/usage/usage-ingest.service.js';
export { MeteredUsageService, planVersionEffectiveAt } from './lib/usage/metered-usage.service.js';
export { UsageProviderReportService } from './lib/usage/usage-provider-report.service.js';
export { USAGE_METER_REPORT_PORT, type MeterEventReport, type UsageMeterReportPort } from './lib/billing/usage-meter.port.js';
// Amendment A3 — the idempotent billing-period reconciliation (ledger totals against the provider invoice).
export { UsagePeriodReconciliationService } from './lib/usage/usage-period-reconciliation.service.js';
// Aramo Sign Feature-Parity 1.1 — whether the Sign plan includes templates (P-6: Free never).
export {
  SignTemplateEntitlementService,
} from './lib/sign-template-entitlement.service.js';
// Remaining-Work Consolidated Directive (32e5e3e1) A3 — the Aramo renewal notice (dark unless
// SIGN_RENEWAL_NOTICES_ENABLED=1; the sign-service worker runs it).
export { RenewalNoticeRepository, RenewalNoticeService } from './lib/billing/renewal-notice.js';

// Aramo Sign Mobile M-A12 W1-G with Amendment A1 — in-app store billing (App Store, Google Play),
// regional list prices (A1-3) and the store price reconciliation.
// India Billing Regions + Razorpay Directive v1.0 (LOCKED) §4.2 — the web billing providers (Stripe, Razorpay).
export { StoreBillingService } from './lib/billing/store/store-billing.service.js';
export {
  APPLE_APP_STORE_PORT,
  GOOGLE_PLAY_PORT,
  STORE_SUBSCRIPTION_READER,
  StoreSubscriptionRegistry,
  StoreVerificationError,
  type StoreFetch,
  type StoreSubscriptionPort,
  type StoreSubscriptionReader,
} from './lib/billing/store/store-billing.port.js';
export { AppleAppStoreAdapter, APPLE_SERVER_API_BASE, type AppleVerifiedTransaction } from './lib/billing/store/apple-app-store.adapter.js';
export { AppleJwsError, AppleJwsVerifier, type AppleJwsFailure } from './lib/billing/store/apple-jws.verifier.js';
export { APPLE_ROOT_CA_G3_PEM, APPLE_ROOT_CA_G3_SHA256 } from './lib/billing/store/apple-root-ca.js';
export { GooglePlayAdapter, googleMoneyMinor, type PlayStoreRegionalPrice } from './lib/billing/store/google-play.adapter.js';
export {
  APPLE_MANAGE_SUBSCRIPTIONS_URL,
  appleStoreConfig,
  googlePlayConfig,
  googlePlayManageUrl,
  storeBillingEnabled,
  type AppleStoreConfig,
  type GooglePlayConfig,
} from './lib/billing/store/store-billing.config.js';
export { appleSubscriptionState, playSubscriptionState, type PlaySubscriptionPurchaseV2 } from './lib/billing/store/store-state.js';
export { resolveStoreProductToVersion, storePinInterval, storeProductsOfVersion } from './lib/billing/provider-price.js';

// Aramo Sign Business Per-Seat Pricing (Implementation Directive v1.0 LOCKED, Amendment A1) — the version
// price unit, the seat limit and seat changes.
export { SeatBillingService } from './lib/billing/seat-billing.service.js';
// CCP Billing Products, One Catalog Across Web and Apps, Directive v1.0 (LOCKED) — the console-managed
// billing products (Stripe / App Store / Google Play) and their post-apply sync.
export { BillingProductsService } from './lib/billing/sync/billing-products.service.js';
export { REVIEW_SCREENSHOT_SIZES } from './lib/billing/sync/review-screenshot.js';
// India Billing Regions + Razorpay (§4.6) — the Razorpay catalog writer (one plan per published version).
export { BillingNotSellableError, RazorpayCatalogWriter, RAZORPAY_COUNTRY, RAZORPAY_CURRENCY, razorpayTargetPrice } from './lib/billing/sync/razorpay-catalog.writer.js';

// Aramo India Billing Regions + Razorpay Directive v1.0 (LOCKED) §4.1, §4.4, §5, §6 — the billing region
// model (regions, selling entities, the fail-closed sell decision, the G-3 guard) and the country port.
export { BILLING_COUNTRY_PORT, type BillingCountryPort } from './lib/billing/region/billing-country.port.js';
export { BillingRegionService } from './lib/billing/region/billing-region.service.js';
// India Billing Regions + Razorpay (directive v1.0 LOCKED §4.3, §4.5, WS-B) — the web gateways, the
// gateway registry and the Razorpay adapter (dark until its credentials are set).
export {
  BILLING_GATEWAY_REGISTRY,
  StaticBillingGatewayRegistry,
  UnboundBillingGatewayError,
  type BillingGatewayBinding,
  type BillingGatewayRegistry,
} from './lib/billing/gateway-registry.js';
export { RazorpayBillingProvider } from './lib/billing/razorpay-billing.provider.js';

// Aramo Sign Monthly and Annual-Commitment Pricing Directive v1.0 (LOCKED 2026-11-15) — the billing terms of a
// plan version (MONTHLY, ANNUAL_COMMIT), the term a subscription is on, the switching rule (Q4) and the
// post-commitment move to the MONTHLY price (Q2).
export { findWebPin } from './lib/billing/provider-price.js';
export { BillingTermRolloverService } from './lib/billing/term-rollover.service.js';
// COMMERCE-OWNER-1 S4d — TEST SUPPORT ONLY: COMMERCIAL_PLATFORM_ROLE_SYNC answered in-process for the gated DB specs
// (one database for both sides; production binds the signed org-service client). Interim; S7 replaces it.
export { changeRequestsWithInProcessRoleChange, inProcessPlatformRoleSync } from './lib/commercial/in-process-role-change.testing.js';
// COMMERCE-OWNER-1 (LOCKED) S4c / RQ-2 — the typed refusals the platform console contracts carry.
