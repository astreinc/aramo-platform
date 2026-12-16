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
