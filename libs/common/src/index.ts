export { CommonModule } from './lib/common.module.js';
export { RequestIdMiddleware } from './lib/middleware/request-id.middleware.js';
export { RequestId } from './lib/decorators/request-id.decorator.js';
export { hashCanonicalizedBody } from './lib/util/canonicalize.js';
// Canonical civil-day (app-timezone) date math — the ONE home for timezone-aware
// calendar-day comparison and whole-day aging. Business semantics (My Desk
// urgency/aging, client waiting age, interview-today) derive from these; they
// never re-implement the math (and never absolute-ms division — the §38 trap).
export {
  civilDayUtcMs,
  isoDateInTimeZone,
  agingDaysInTimeZone,
  DEFAULT_APP_TIME_ZONE,
  resolveAppTimeZone,
} from './lib/util/civil-day.js';
// Step 4a (ADR-0016) — tenant-side email fingerprint primitive for the
// cross-tenant identity privacy wall (I14). The raw email stays tenant-side;
// only the opaque fingerprint crosses into the PII-free identity_index.
export {
  computeEmailFingerprint,
  normalizeEmail,
  loadIdentityPepper,
} from './lib/util/identity-fingerprint.js';
// TR-2a-1 — deterministic within-tenant phone normalizer (digit-strip, no LLM).
export { normalizePhone } from './lib/util/normalize-phone.js';
// COMM-B5 — dedicated dialable-destination E.164 normalizer (separate contract;
// fail-closed, refuses non-normalizable input). NOT the digit-strip match key.
export { normalizeToE164, E164NormalizationError } from './lib/util/e164.js';
export type { E164NormalizeOptions, E164NormalizationReason } from './lib/util/e164.js';
// TR-2b B1 (Ruling D15; DDR R1) — the platform-global identity-index admission
// policy switch (PORTABLE_ONLY | ALL_ARRIVALS), sibling to the pepper. Gates the
// aperture-1 fingerprint mint in the canonicalization path; fail-loud like the
// pepper.
export {
  IDENTITY_ADMISSION_POLICIES,
  loadIdentityAdmissionPolicy,
} from './lib/util/identity-admission-policy.js';
export type { IdentityAdmissionPolicy } from './lib/util/identity-admission-policy.js';
// GLH-2-A (GLH-2 Release Integrity, R9) — the running-release identity primitive:
// reads the build-stamped source revision (ARAMO_RELEASE_REVISION), validates it,
// fail-closed in a governed runtime.
export {
  ReleaseIdentityService,
  resolveReleaseRevision,
  isGovernedRuntime,
  RELEASE_REVISION_ENV_VAR,
  LOCAL_REVISION_SENTINEL,
  REVISION_REGEX,
} from './lib/util/release-identity.js';
export { AramoError, AramoExceptionFilter, ERROR_CODES } from './lib/errors/index.js';
export {
  LOCKED_TX_OPTIONS,
  LOCK_TIMEOUT_SQL,
  isRetryableTransactionConflict,
  rethrowTransactionConflict,
} from './lib/errors/index.js';
export type { AramoErrorContext, ErrorCode } from './lib/errors/index.js';
export { CONTACT_CHANNELS } from './lib/types/contact-channel.js';
export type { ContactChannel } from './lib/types/contact-channel.js';
export { CONSENT_SCOPE_STATUSES } from './lib/types/consent-scope-status.js';
export type { ConsentScopeStatus } from './lib/types/consent-scope-status.js';
// Track 5 Amendment A2 — canonical shared backend value objects for commercial
// terms (ISO-4217 currency + RatePeriod). Single backend home so libs/requisition
// and libs/placement consume them without a placement->requisition edge.
export { isIso4217Currency } from './lib/types/iso-4217-currency.js';
export { RATE_PERIOD_VALUES, isRatePeriod } from './lib/types/rate-period.js';
export type { RatePeriod } from './lib/types/rate-period.js';
// AUTHZ-D4b — structural VisibilityContext shape + Request augmentation
// (see file header). Allows entity libs to consume the resolved context
// without importing @aramo/visibility — the Gate-5 cycle-avoidance.
// The side-effect import installs the express-serve-static-core augmentation.
import './lib/types/visibility-context.js';
export type { VisibilityContextShape } from './lib/types/visibility-context.js';
export {
  createAramoLogger,
  makeMockLogger,
  type AramoLogPayload,
  type AramoLogger,
} from './lib/logging/index.js';
export {
  RedisConnectionConfig,
  type RedisConnectionOptions,
} from './lib/redis/redis-connection.config.js';
// M5 PR-11 Gate 5-redux: cross-schema-consistency moved from CommonModule
// to dedicated CrossSchemaConsistencyModule (PL-88 ratification). The
// processor + repository + queue constants still live in libs/common/src/lib/
// but are now wired exclusively via the dedicated module. AppModule
// imports CrossSchemaConsistencyModule directly; CommonModule no longer
// surfaces BullMQ Workers.
export { CrossSchemaConsistencyModule } from './lib/cross-schema-consistency/cross-schema-consistency.module.js';
export { CrossSchemaConsistencyProcessor } from './lib/cross-schema-consistency.processor.js';
export type { CrossSchemaConsistencyScanInput } from './lib/cross-schema-consistency.processor.js';
export { CrossSchemaConsistencyRepository } from './lib/cross-schema-consistency.repository.js';
export type {
  CrossSchemaPairResult,
  OrphanedReferenceSample,
} from './lib/cross-schema-consistency.repository.js';
export { CROSS_SCHEMA_CONSISTENCY_QUEUE_NAME } from './lib/cross-schema-consistency.queue.constants.js';
// A8-3b — no-LLM-boundary assertion helper, lifted from the A8-2 spec.
// ADR-0015 Decision 10 enforces "AI isolated to ai-draft" via structural
// specs in each consumer lib (libs/import A8-2; libs/resume-parse A8-3b).
// The helper is the single source of truth so the two specs cannot drift.
export {
  findNoLlmBoundaryViolations,
  assertModuleHasNoLlmImports,
  type NoLlmBoundaryViolation,
} from './lib/testing/no-llm-boundary-assertion.js';

// Platform-Console Inc-2 PR-1.5 Workstream C — the shared identity
// migration-registration helper (single ordered source of truth so the next
// identity migration is a one-line edit, not a 23-site sweep).
export {
  IDENTITY_MIGRATIONS,
  resolveIdentityMigrations,
  AUTH_STORAGE_MIGRATIONS,
  AUTH_STORAGE_SIGN_IN_LINKS_MIGRATION,
  resolveAuthStorageMigrations,
} from './lib/testing/identity-migrations.js';
// CCP-A7 — the shared entitlement migration-registration helper (single ordered source).
export {
  ENTITLEMENT_MIGRATIONS,
  ENTITLEMENT_PROVENANCE_MIGRATION,
  FIXTURE_GRANTED_SOURCES,
  resolveEntitlementMigrations,
  seedTenantEntitlements,
  tenantEntitlementFixtureSql,
} from './lib/testing/entitlement-migrations.js';
export type { FixtureGrantedSource } from './lib/testing/entitlement-migrations.js';
export { TALENT_EVIDENCE_LATE_COLUMN_MIGRATIONS } from './lib/testing/talent-evidence-migrations.js';
// Documents Amendment A3-1 — the ONE shared migration set for the ATS document tables (ats_documents).
export {
  ATS_DOCUMENTS_CONSENT_PREREQUISITE_MIGRATIONS,
  ATS_DOCUMENTS_MIGRATIONS,
  resolveAtsDocumentsMigrations,
  resolveDocumentsWithAtsDocumentsMigrations,
} from './lib/testing/ats-documents-migrations.js';
export type { AtsDocumentsMigrationOptions } from './lib/testing/ats-documents-migrations.js';
export {
  SKILLS_TAXONOMY_MIGRATIONS,
  resolveSkillsTaxonomyMigrations,
} from './lib/testing/skills-taxonomy-migrations.js';

// Enterprise Search GS-2 P1 — the ONE canonical pgvector-capable PG17 test-container image.
export { ARAMO_POSTGRES_TEST_IMAGE } from './lib/testing/postgres-test-image.js';
// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-14 — the one shared commerce contract fake (test support only).
export {
  COMMERCE_FAKE_TOKENS,
  InMemoryCommerceService,
  endSeededGrants,
  seededGrants,
  type CommerceCapabilitySource,
  type CommerceFakeCall,
  type CommerceFakePort,
  type FakeCommerceSubscription,
  type FakeLegalAcceptance,
  type FakeSubscriptionSeed,
  type FakeUsageEvent,
} from './lib/testing/commerce-contract-fake.js';
// D-7(b) (LOCKED) D-5 (a) — the ONE schema + role seed of the Sign signup integration specs (org-service's Business
// and Personal signup specs, platform-admin's Personal console spec).
export {
  applySignupTestSchema,
  SIGNUP_TEST_TENANT_OWNER_ROLE_ID,
  SIGNUP_TEST_TENANT_ADMIN_ROLE_ID,
  type SignupTestSchemaRunner,
} from './lib/testing/signup-schema.js';
// D-7(b) (LOCKED) R-8 (S7) — the ONE shared org contract fake: an in-memory org-service (R-1 authorization, R-3
// reads, R-4 commands) every non-org consumer spec binds in place of seeded identity tables.
export {
  InMemoryOrgService,
  orgFakeRefusal,
  type OrgContractFakeOptions,
  type FakeTenant,
  type FakeUser,
  type FakeMembership,
  type FakeTeam,
  type FakeSignCustomRole,
  type FakeAuditEvent,
  type FakeCall,
  type TenantSeed,
  type UserSeed,
  type MembershipSeed,
} from './lib/testing/org-contract-fake.js';
export { fakeOrgPlatformConsole, fakeOrgPlatformCommands } from './lib/testing/org-contract-fake-platform.js';
export { FakePrivacyStore, fakeOrgPrivacyRequests, type FakePrivacyRecord } from './lib/testing/org-contract-fake-privacy.js';

// Lane 7 / L7-D — the ONE canonical commercial arithmetic (spread/margin/markup).
export { deriveCommercialMetrics } from './lib/commercial/commercial-metrics.js';

// Secrets Manager client configuration (LocalStack override is local-only, guarded).
export { secretsManagerClientConfig, type SecretsManagerClientConfig } from './lib/aws/secrets-manager-client-config.js';
export type { CommercialMetrics } from './lib/commercial/commercial-metrics.js';
