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
