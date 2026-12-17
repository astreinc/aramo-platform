// @aramo/commerce-contracts — COMMERCE-OWNER-1 R-12 (LOCKED bddec0fe): the database-free commerce
// surface every service may import (scope:shared). No Prisma, no repository, no SQL lives here: plan
// access is answered through the TENANT_CAPABILITIES_READER port, bound by each host service.

// Plan access (F-1): the decorator, the guard and the port it reads through.
export { RequireCapability } from './lib/plan-access/require-capability.decorator.js';
export { REQUIRED_CAPABILITIES_KEY } from './lib/plan-access/entitlement.metadata.js';
export { EntitlementGuard } from './lib/plan-access/entitlement.guard.js';
export {
  TENANT_CAPABILITIES_READER,
  type TenantCapabilitiesReader,
} from './lib/plan-access/tenant-capabilities-reader.js';
export {
  CAPABILITY_VALUES,
  DEFAULT_TENANT_CAPABILITIES,
  isCapability,
  type Capability,
} from './lib/plan-access/capability.js';

// Billable products (F-6: BILLABLE_PRODUCT_KEYS, not the App Home tile list).
export {
  BILLABLE_PRODUCT_KEYS,
  type BillableProductKey,
  SIGN_PRODUCT_KEY,
  BASE_COMPOSITION,
  type CompositionRole,
  ProductContextError,
  isProductKey,
  assertProductKey,
  productOfMeteredKey,
  assertMeteredKeyOf,
  openBaseSubscription,
  PRODUCT_CAPABILITIES,
} from './lib/billing/billable-products.js';

// Feature availability and the Sign roadmap (COMING-SOON-1).
export {
  FEATURE_AVAILABILITY,
  FEATURE_PREVIEW,
  isFeatureAvailable,
  type FeatureAvailability,
} from './lib/billing/feature-availability.js';
export {
  type RoadmapTenantKind,
  type SignRoadmapEntry,
  SIGN_ROADMAP,
  type ComingSoonItem,
  signComingSoon,
  SIGN_FEATURE_LABELS,
  featureLabel,
  advertisingHeld,
} from './lib/billing/sign-roadmap.js';

// The legal documents registry.
export {
  type LegalDocumentKey,
  type LegalDocumentVersion,
  LEGAL_DOCUMENTS,
  PERSONAL_LEGAL_DOCUMENT_KEYS,
  BUSINESS_LEGAL_DOCUMENT_KEYS,
  PERSONAL_LEGAL_PREDECESSORS,
  LEGAL_DOCUMENT_TITLES,
  LEGAL_DOCUMENT_REGISTRY,
  type LegalVersionState,
  type LegalVersionStatus,
  type LegalClock,
  LEGAL_CLOCK,
  systemLegalClock,
  legalEffectiveFrom,
  effectiveLegalDocument,
  approvedLegalDocument,
  effectivePersonalLegalDocument,
  legalVersionStatus,
  legalRef,
} from './lib/legal/legal-documents.js';

// The commerce service-to-service scheme aramo-commerce-s2s-v1 (R-2) and its per-route callers.
export {
  COMMERCE_S2S_SCHEME,
  COMMERCE_S2S_CALLER_HEADER,
  COMMERCE_S2S_TIMESTAMP_HEADER,
  COMMERCE_S2S_SIGNATURE_HEADER,
  COMMERCE_S2S_TIMESTAMP_TOLERANCE_SEC,
  COMMERCE_S2S_CALLERS,
  COMMERCE_S2S_KEY_ENV,
  COMMERCE_S2S_SERVICE_KEYS,
  type CommerceS2sCaller,
  type CommerceS2sKeyHolder,
  type CommerceS2sVerifyReason,
  type CommerceS2sVerifyResult,
  isCommerceS2sCaller,
  commerceS2sKey,
  missingCommerceS2sKeys,
  assertCommerceS2sKeys,
  commerceS2sRefusalStatus,
  normalizeCommerceS2sQuery,
  signCommerceServiceRequest,
  verifyCommerceServiceRequest,
} from './lib/s2s/commerce-s2s.js';
export { COMMERCE_S2S_ROUTE_CALLERS, commerceS2sRouteCallers } from './lib/s2s/commerce-s2s-routes.js';

// Plan-access contracts (S2): the routes, shapes, signing helpers, the client and the host wiring.
export {
  COMMERCE_TENANT_CAPABILITIES_PATH,
  COMMERCE_CAPABILITY_TENANTS_PATH,
  COMMERCE_GRANTS_PATH,
  COMMERCE_PLAN_ACCESS_TIMEOUT_MS,
  COMMERCE_SERVICE_URL_ENV,
  DEFAULT_COMMERCE_SERVICE_URL,
  COMMERCE_S2S_BODY_DIGEST_PARAM,
  COMMERCE_CAPABILITY_TENANTS_DEFAULT_LIMIT,
  COMMERCE_CAPABILITY_TENANTS_MAX_LIMIT,
  COMMERCE_GRANT_SOURCES,
  COMMERCE_UUID_RE,
  COMMERCE_PLAN_ACCESS,
  type CommerceGrantSource,
  type CommerceTenantCapabilitiesV1,
  type CommerceCapabilityTenantsPageV1,
  type CommerceGrantRequestV1,
  type CommerceGrantOutcomeV1,
  type CommercePlanAccess,
  type CommerceSignedRequest,
  type CommerceFetch,
  type CommercePlanAccessClientOptions,
  isCommerceTenantCapabilitiesV1,
  isCommerceCapabilityTenantsPageV1,
  isCommerceGrantOutcomeV1,
  commerceGrantRequestProblem,
  commerceS2sBodyDigest,
  buildCommerceGet,
  buildCommercePost,
  commerceUnavailable,
  CommercePlanAccessHttpClient,
} from './lib/plan-access/plan-access-contract.js';
export { COMMERCE_S2S_CALLER, CommerceCallerModule, CommercePlanAccessModule } from './lib/plan-access/commerce-plan-access.module.js';
// COMMERCE-OWNER-1 (LOCKED) R-12 / S3 — the subscription read views (moved from libs/subscription).
export {
  WEB_BILLING_PROVIDERS,
  type WebBillingProviderKey,
  BILLING_TERMS,
  type BillingTerm,
  type PlanPriceUnit,
  TAX_NOT_ENABLED_REASON,
  type TaxAvailability,
  type AllowanceUnavailableReason,
  type AllowanceWindowStatus,
  type AllowanceThreshold,
  type AllowanceStatus,
  type UnsubscribedState,
  type AllowanceReadResult,
  type ReserveResult,
  type CapacityRefusal,
  type CapacityStatus,
  type CapacityReserveResult,
  type SignTemplateEntitlement,
  type PersonalSignupMode,
  type FreeSubscriptionRefusal,
  type EnsureFreeResult,
  PRICE_TAX_MODES,
  type PriceTaxMode,
  type SellingEntityView,
  type BillingRegionView,
  type SubscriptionView,
  type AccountView,
} from './lib/subscription/subscription-views.js';
// COMMERCE-OWNER-1 (LOCKED) S3 — the subscription read contracts (R-9, R-10, D-4) and their clients.
export {
  COMMERCE_ACCOUNTS_PATH,
  COMMERCE_BILLING_EVENTS_PATH,
  type CommerceBillingEvent,
  COMMERCE_TEMPLATE_PLAN_PATH,
  COMMERCE_FREE_PERSONAL_PATH,
  COMMERCE_ALLOWANCE_STATUS_PATH,
  COMMERCE_ALLOWANCE_RESERVE_PATH,
  COMMERCE_ALLOWANCE_CONSUME_PATH,
  COMMERCE_ALLOWANCE_RELEASE_PATH,
  COMMERCE_ALLOWANCE_STALE_PATH,
  COMMERCE_CAPACITY_RESERVE_PATH,
  COMMERCE_CAPACITY_RELEASE_PATH,
  COMMERCE_SEAT_LIMIT_PATH,
  COMMERCE_LEGAL_ACCEPTANCES_PATH,
  COMMERCE_LEGAL_ACCEPTED_PATH,
  COMMERCE_LEGAL_IN_APP_PATH,
  COMMERCE_LEGAL_NOTICE_EVENT_PATH,
  COMMERCE_LEGAL_NOTICES_ACKNOWLEDGED_PATH,
  COMMERCE_BILLING_REGIONS_PATH,
  encodeCommerceWire,
  decodeCommerceWire,
  type CommerceAccounts,
  type CommerceTemplatePlans,
  type CommerceFreePersonal,
  type CommerceAllowances,
  type CommerceCapacity,
  type CommerceSeatLimits,
  type CommerceLegalRecordInput,
  type CommerceLegalInAppInput,
  type CommerceLegalNoticeIdentity,
  type CommerceLegalAcceptances,
  type CommerceLegalNotices,
  type CommerceBillingRegions,
  COMMERCE_ACCOUNTS,
  COMMERCE_TEMPLATE_PLANS,
  COMMERCE_FREE_PERSONAL,
  COMMERCE_ALLOWANCES,
  COMMERCE_CAPACITY,
  COMMERCE_SEAT_LIMITS,
  COMMERCE_LEGAL_ACCEPTANCES,
  COMMERCE_LEGAL_NOTICES,
  COMMERCE_BILLING_REGIONS,
  type CommerceSubscriptionsClientOptions,
  CommerceTransport,
  CommerceAccountsClient,
  CommerceTemplatePlansClient,
  CommerceFreePersonalClient,
  CommerceAllowancesClient,
  CommerceCapacityClient,
  CommerceSeatLimitsClient,
  CommerceLegalAcceptancesClient,
  CommerceLegalNoticesClient,
  CommerceBillingRegionsClient,
} from './lib/subscription/subscription-contract.js';
export { COMMERCE_TRANSPORT, CommerceSubscriptionsModule } from './lib/subscription/commerce-subscriptions.module.js';
// COMMERCE-OWNER-1 (LOCKED) S5 / R-8 — the usage ingest from the product outboxes and the tenant-reset usage summary.
export {
  COMMERCE_USAGE_EVENTS_PATH,
  COMMERCE_USAGE_SUMMARY_PATH,
  COMMERCE_USAGE_TIMEOUT_MS,
  COMMERCE_USAGE_MAX_EVENTS,
  USAGE_EVENT_KINDS,
  type UsageEventKind,
  type UsageIngestEventV1,
  type UsageIngestRequestV1,
  type UsageIngestOutcome,
  type UsageIngestResultV1,
  type UsageSummaryV1,
  usageIngestEventProblem,
  isUsageIngestResultV1,
  isUsageSummaryV1,
  type CommerceUsage,
  COMMERCE_USAGE,
  CommerceUsageClient,
} from './lib/usage/usage-contract.js';
// COMMERCE-OWNER-1 (LOCKED) S4c / RQ-2 — the platform console contracts (one signed route per CCP controller family).
export {
  COMMERCE_CCP_PATH_PREFIX,
  COMMERCE_CCP_TIMEOUT_MS,
  COMMERCE_CCP_CATALOG_MAX_BODY,
  COMMERCE_CCP_FAMILIES,
  COMMERCE_CCP_FAMILY_KEYS,
  COMMERCE_CCP_PATHS,
  type CommerceCcpFamily,
  commerceCcpPath,
  commerceCcpOps,
  encodeCommerceCcpCall,
  decodeCommerceCcpCall,
  type CommerceCcpErrorClass,
  type CommerceCcpErrorRegistry,
  type CommerceCcpWireError,
  encodeCommerceCcpError,
  decodeCommerceCcpError,
  commerceCcpFamilyClient,
} from './lib/console/ccp-contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-12 (S6) — the database-free commerce model (types, refusals, constants,
// pure rules) moved from libs/subscription, so non-owner callers never import a commerce-owned library.
export * from './lib/commerce-model/allowance.service.contract.js';
export * from './lib/commerce-model/billing-period.js';
export * from './lib/commerce-model/billing/billing-command.service.contract.js';
export * from './lib/commerce-model/billing/billing-finance-report.service.contract.js';
export * from './lib/commerce-model/billing/billing-provider-command.js';
export * from './lib/commerce-model/billing/billing-provider.port.js';
export * from './lib/commerce-model/billing/billing-revenue-report.service.contract.js';
export * from './lib/commerce-model/billing/billing-status-read.service.contract.js';
export * from './lib/commerce-model/billing/billing-webhook-inbox.service.contract.js';
export * from './lib/commerce-model/billing/entitlement-subscription-gap.js';
export * from './lib/commerce-model/billing/finance-amount-withholding.js';
export * from './lib/commerce-model/billing/governed-subscription.contract.js';
export * from './lib/commerce-model/billing/organization-billing-profile.port.js';
export * from './lib/commerce-model/billing/provider-price.contract.js';
export * from './lib/commerce-model/billing/region/billing-region.service.contract.js';
export * from './lib/commerce-model/billing/region/billing-region.view.js';
export * from './lib/commerce-model/billing/region/region-guard.js';
export * from './lib/commerce-model/billing/renewal-notice.contract.js';
export * from './lib/commerce-model/billing/seat-billing.service.contract.js';
export * from './lib/commerce-model/billing/self-service-billing.service.contract.js';
export * from './lib/commerce-model/billing/store/store-billing.service.contract.js';
export * from './lib/commerce-model/billing/store/store-price-reconciliation.js';
export * from './lib/commerce-model/billing/subscription-lifecycle.service.contract.js';
export * from './lib/commerce-model/billing/sync/billing-product.js';
export * from './lib/commerce-model/billing/sync/billing-products.service.contract.js';
export * from './lib/commerce-model/billing/tax-availability.js';
export * from './lib/commerce-model/billing/term-rollover.service.contract.js';
export * from './lib/commerce-model/commercial/ccp-wire-errors.js';
export * from './lib/commerce-model/commercial/commercial-apply-records.contract.js';
export * from './lib/commerce-model/commercial/commercial-apply.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-approval-eligibility.js';
export * from './lib/commerce-model/commercial/commercial-audit-export.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-audit.repository.contract.js';
export * from './lib/commerce-model/commercial/commercial-billing-adjustment.ledger.contract.js';
export * from './lib/commerce-model/commercial/commercial-billing-adjustment.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-billing-adjustment.js';
export * from './lib/commerce-model/commercial/commercial-billing-region-apply.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-catalog-apply.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-catalog.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-catalog.js';
export * from './lib/commerce-model/commercial/commercial-change-request.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-change-request.js';
export * from './lib/commerce-model/commercial/commercial-contract.repository.contract.js';
export * from './lib/commerce-model/commercial/commercial-contract.js';
export * from './lib/commerce-model/commercial/commercial-conversion.ledger.contract.js';
export * from './lib/commerce-model/commercial/commercial-conversion.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-conversion.js';
export * from './lib/commerce-model/commercial/commercial-operator-roster.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-operator.repository.contract.js';
export * from './lib/commerce-model/commercial/commercial-org-directory.port.js';
export * from './lib/commerce-model/commercial/commercial-payment-record.contract.js';
export * from './lib/commerce-model/commercial/commercial-payment-terms.js';
export * from './lib/commerce-model/commercial/commercial-plan-create.js';
export * from './lib/commerce-model/commercial/commercial-platform-owner-bootstrap.contract.js';
export * from './lib/commerce-model/commercial/commercial-platform-role-sync.port.js';
export * from './lib/commerce-model/commercial/commercial-policy-activation.contract.js';
export * from './lib/commerce-model/commercial/commercial-policy-apply.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-policy-boundaries.js';
export * from './lib/commerce-model/commercial/commercial-policy-governance.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-policy.repository.contract.js';
export * from './lib/commerce-model/commercial/commercial-policy.js';
export * from './lib/commerce-model/commercial/commercial-refund-report.service.contract.js';
export * from './lib/commerce-model/commercial/commercial-role-change.contract.js';
export * from './lib/commerce-model/commercial/commercial-subscription-read.service.contract.js';
export * from './lib/commerce-model/commercial/free-version-adoption.contract.js';
export * from './lib/commerce-model/commercial/refund-execution-gate.contract.js';
export * from './lib/commerce-model/commercial/refund-remainder.gate.contract.js';
export * from './lib/commerce-model/commercial/refund-remainder.js';
export * from './lib/commerce-model/commercial/refundable-payments.service.contract.js';
export * from './lib/commerce-model/commercial/support-extension.service.contract.js';
export * from './lib/commerce-model/commercial/support-extension.js';
export * from './lib/commerce-model/development-subscription.contract.js';
export * from './lib/commerce-model/free-personal-subscription.contract.js';
export * from './lib/commerce-model/legal/legal-acceptance.service.contract.js';
export * from './lib/commerce-model/legal/legal-change-notice.repository.contract.js';
export * from './lib/commerce-model/legal/legal-change-notice.template.js';
export * from './lib/commerce-model/legal/upcoming-legal-changes.js';
export * from './lib/commerce-model/observability/commercial-alert.service.contract.js';
export * from './lib/commerce-model/observability/commercial-alert.js';
export * from './lib/commerce-model/plan-version.repository.contract.js';
export * from './lib/commerce-model/plan-version.js';
export * from './lib/commerce-model/usage/metered-units.js';
export * from './lib/commerce-model/usage/metered-usage.service.contract.js';
export * from './lib/commerce-model/usage/usage-ingest.service.contract.js';
export * from './lib/commerce-model/usage/usage-period-reconciliation.service.contract.js';
export * from './lib/commerce-model/usage/usage-provider-report.service.contract.js';
export * from './lib/commerce-model/usage/usage-reconciliation.js';
export * from './lib/commerce-model/usage/usage-recorder.port.js';
export * from './lib/commerce-model/usage/usage-rollup.service.contract.js';
export * from './lib/commerce-model/billing/sync/billing-sync.port.js';
export * from './lib/console/ccp-ports.js';
export * from './lib/commerce-model/allowance-keys.js';
