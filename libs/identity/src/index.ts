export { IdentityModule } from './lib/identity.module.js';
// Auth-Hardening IdentityModule-Split v1.0 — the SHARED identity read surface.
// Every module OUTSIDE apps/ats-service's invite/role surface (company, visibility,
// task-via-forRoot-imports, auth-service, platform-admin) imports THIS module,
// not IdentityModule. It carries no invite ports and no lifecycle consumer, so
// a static import can never create the second, stub-bound instance that the
// forRoot IdentityModule used to collide with.
export { IdentityCoreModule } from './lib/identity-core.module.js';
export { IdentityService } from './lib/identity.service.js';
// IC-1 PR-1 (Amendment A1 §4) — the invite-email ownership classification the
// platform tier runs BEFORE any Cognito side effect, plus the audit vocabulary.
export type {
  InviteEmailOwnership,
  InviteTier,
  CrossTenantRejectionReason,
} from './lib/identity.service.js';
export { TenantService } from './lib/tenant.service.js';
// SUBDOMAIN-1 (LOCKED) S-2 — an organization's Aramo address (owner, console, signup).
export { TenantSubdomainService, subdomainError } from './lib/tenant-subdomain/tenant-subdomain.service.js';
export type { SubdomainAvailability, SubdomainStatus, SubdomainSource } from './lib/tenant-subdomain/tenant-subdomain.service.js';
// IC-2 PR-6 — live product-entitlement read (mint/refresh gate + resolver) and
// the pure consumer→capability / scope-namespace policy.
export { TenantEntitlementReader } from './lib/tenant-entitlement-reader.service.js';
// IC-3 PR-8 — the Sign SENDER authorization boundary (guard composition + the
// pure decision) a `v1/sign/sender/*` route mounts; see the module header for
// the activation dependency.
// D-ORG — the backend-authoritative product-availability projection (App Home).
export {
  ProductAvailabilityService,
  PRODUCT_KEYS,
  ATS_ENTRY_PATH,
  ORG_ENTRY_PATH,
  ORG_TEMPLATES_ENTRY_PATH,
  DEFAULT_SIGN_ENTRY_URL,
  signEntryUrl,
  signEntryActivated,
  type ProductKey,
  type ProductAvailability,
  type ProductAvailabilityView,
  type ProductUnavailableReason,
  type OrgAccess,
} from './lib/authorization/product-availability.service.js';
// Sign Unified Product S-1 — the Sign permission contract (scopes + built-in roles).
// Inc-3 PR-3.8 (A) — the operator dashboard payload shape.
export type {
  PlatformDashboardData,
  PlatformDashboardStatusCount,
  PlatformDashboardOnboardingRow,
  PlatformDashboardActivityRow,
} from './lib/tenant.service.js';
export { RoleService } from './lib/role.service.js';
// HF-AUTH-1 — authorization-revision authority (bump paths + current-version read).
export { AuthorizationVersionService } from './lib/authorization-version.service.js';
export {
  bumpPrincipalVersion,
  bumpPrincipalsWithRoleVersion,
  ensureBaselineVersion,
} from './lib/authorization-version.ops.js';
// HF-AUTH-1 — the app-root binding for the compact-token authorization resolver
// (bind once via AuthorizationResolverModule.forRoot). Plus the pieces the
// test-auth harness composes directly.
export { AuthorizationResolverModule } from './lib/authorization/authorization-resolver.module.js';
export { IdentityEffectiveAuthorizationResolver } from './lib/authorization/identity-effective-authorization-resolver.js';
export {
  AUTHZ_RESOLVER_CONFIG,
  type AuthzResolverConfig,
} from './lib/authorization/identity-effective-authorization-resolver.js';
export { InMemoryScopeCache } from './lib/authorization/in-memory-scope-cache.js';
// D-7(b) S1 — TEST SUPPORT: the in-process resolver override for specs that boot a non-org AppModule.
export {
  withInProcessEffectiveAuthorization,
  type InProcessAuthorizationOverridable,
} from './lib/authorization/in-process-resolver.testing.js';
// D-7(b) S6 — TEST SUPPORT: where the interim bindings resolve the owner's services (app graph or a standalone
// IdentityCoreModule context, now that ats / auth / documents no longer import it in production).
export { identityOwnerRef, type IdentityOwnerRef } from './lib/identity-owner-ref.testing.js';
export { RedisScopeCache } from './lib/authorization/redis-scope-cache.js';
export {
  AUTHORIZATION_SCOPE_CACHE,
  type AuthorizationScopeCache,
} from './lib/authorization/scope-cache.port.js';
// Platform-Console Increment-2 PR-1 — tenant lifecycle vocabulary. Exported so
// the auth-service mint gate + platform-admin action endpoints share the single
// source of truth for statuses / transitions / mint-deny set.
// IC-4 PR-9 — tenant KIND vocabulary (BUSINESS | PERSONAL), the closed personal
// capability set and the first-session activation owner keys (J-9).
export { IdentityRepository } from './lib/identity.repository.js';
export { TenantRepository } from './lib/tenant.repository.js';
// Platform-Console Increment-2 PR-1.5 (A1) — the platform-operator list row shape.
export type { PlatformTenantListRow } from './lib/tenant.repository.js';
export { RoleRepository } from './lib/role.repository.js';
// AUTHZ-D4b — exported for consumption by libs/visibility (the D4b
// resolver reads ManagementEdge for the Axis-1 transitive-reports walk
// and TeamMembership for the Axis-2 pod-membership lookup). The repos
// were already exposed as module providers post-D4a; the explicit barrel
// re-exports are added so libs/visibility can inject them directly via
// the @aramo/identity import path.
export { ManagementEdgeRepository } from './lib/management-edge.repository.js';
export { TeamRepository } from './lib/team.repository.js';
export {
  IdentityAuditRepository,
  ACTOR_TYPES,
  EVENT_TYPES,
  TENANT_SCOPED_EVENT_TYPES,
  // Platform-Console Increment-2 PR-2 (G1) — the tenant.* lifecycle event family
  // + the audit row shape, exported for the platform-admin audit read endpoint.
  TENANT_LIFECYCLE_EVENT_TYPES,
} from './lib/audit/identity-audit.repository.js';
export type { AuditEventRow } from './lib/audit/identity-audit.repository.js';
export type {
  ActorType,
  EventType,
  WriteAuditEventInput,
} from './lib/audit/identity-audit.repository.js';
export { IdentityAuditService } from './lib/audit/identity-audit.service.js';
export { PrismaService } from './lib/prisma/prisma.service.js';
export {
  encodeCursor,
  decodeCursor,
  CursorDecodeError,
} from './lib/util/identity-audit-cursor.js';
export type { IdentityAuditCursorPayload } from './lib/util/identity-audit-cursor.js';
// COG-ATTR-1 — the AdminCreateUser attribute set the pool requires (both admin-create paths).
// Domain-Enforcement P1 — the email-domain primitives. Exported so the
// platform-admin invitation service can run the SAME reject-personal gate
// (deriveAllowedDomainOrThrow) as a pre-check BEFORE Cognito AdminCreateUser
// (the authoritative enforcement still lives in TenantService.provisionTenant).
// Subdomain-Identity Directive A — the subdomain-slug primitives. Exported so
// apps/ats-service's public cert-eligibility ask-endpoint can extract the slug from the
// inbound host (extractTenantSlugFromHost) and so the slug validator
// (deriveSlugOrThrow) is testable; the authoritative provision-time enforcement
// lives in TenantService.provisionTenant.
// Settings S3a — tenant-user lifecycle public surface. Exports the
// validator + saga service for testing; the Cognito port token + interface
// for apps/ats-service to bind a live AWS-SDK adapter. The StubTenantCognitoAdapter
// is exported so apps/ats-service can replace it cleanly.
export {
  RoleBundleValidator,
  SEE_ALL_ROLE_KEYS,
} from './lib/tenant-user/role-bundle-validator.js';
export {
  TenantUserLifecycleService,
  // Aramo-Sign-Mobile-Amendment-M-A8 §2.3 — the Sign session consumers revoked with Sign access.
  SIGN_REFRESH_TOKEN_CONSUMERS,
  SIGN_NATIVE_SESSION_CONSUMER,
} from './lib/tenant-user/tenant-user-lifecycle.service.js';
export type {
  InviteResult,
  DisableResult,
  RemoveProductAccessResult,
} from './lib/tenant-user/tenant-user-lifecycle.service.js';
// Invite-S2 (Pattern-2) — the public acceptance flow's lifecycle service,
// consumed by apps/ats-service's un-guarded PublicInvitationController.
export {
  InvitationLifecycleService,
} from './lib/tenant-user/invitation-lifecycle.service.js';
export {
  INVITE_STATUSES,
  isInviteStatus,
  type InviteStatus,
} from './lib/tenant-user/invitation-token.js';
// §5 Auth-Hardening D4 — the minimal assignable-roster row, consumed by
// apps/ats-service's cross-schema AssignableUsersController.
export type { AssignableUserView } from './lib/identity.repository.js';
// §5 Auth-Hardening D4b — the name-resolver row (directory endpoint).
export type { DirectoryUserView } from './lib/identity.repository.js';
// Aramo-Identity-Me-Endpoint — the self-read display shape for GET /v1/me,
// consumed by apps/ats-service's MeController.
export type { MeView } from './lib/identity.service.js';
// ROLES-1 PR-1 (§4) — owner-only grant authority + the last-owner invariant marker/mapper.
export type { OwnerRoleAuthority } from './lib/identity.service.js';
export {
  TENANT_COGNITO_PORT,
  StubTenantCognitoAdapter,
} from './lib/tenant-user/tenant-cognito.port.js';
export type { TenantCognitoPort } from './lib/tenant-user/tenant-cognito.port.js';
// Phase 3 (LOCKED) M-3 — the live AWS-SDK tenant Cognito adapter (moved from apps/ats-service).
export { TenantCognitoAdapter } from './lib/tenant-user/tenant-cognito.adapter.js';
// Settings S4 — AuditFinancialsGate port (the auditor_with_financials
// grant's policy precondition). apps/ats-service binds the real adapter that
// reads via TenantSettingService.
export {
  AUDIT_FINANCIALS_GATE,
  StubAuditFinancialsGateAdapter,
} from './lib/tenant-user/audit-financials-gate.port.js';
export type { AuditFinancialsGate } from './lib/tenant-user/audit-financials-gate.port.js';
// Domain-Enforcement P2b — DNS-TXT domain-verification surface + resolver port.
// DnsResolverModule is wired into IdentityModule; these are exported so apps/ats-service
// integration specs can prime the StubDnsAdapter (via DNS_RESOLVER_PORT) and
// assert the verification view/transitions.
export { DnsResolverModule } from './lib/dns/dns-resolver.module.js';
export {
  DNS_RESOLVER_PORT,
} from './lib/dns/dns-resolver.port.js';
export type { DnsResolverPort } from './lib/dns/dns-resolver.port.js';
export { NodeDnsAdapter } from './lib/dns/node-dns.adapter.js';
export { StubDnsAdapter } from './lib/dns/stub-dns.adapter.js';
export { DomainVerificationService } from './lib/domain-verification/domain-verification.service.js';
export type { DomainVerificationView } from './lib/domain-verification/domain-verification.view.js';
export {
  DOMAIN_VERIFICATION_STATUSES,
  isDomainVerificationStatus,
  generateDomainVerificationToken,
} from './lib/util/domain-verification.js';
export type { DomainVerificationStatus } from './lib/util/domain-verification.js';

// Aramo Sign launch — self-service BUSINESS signup request store.
export {
  SignupRequestRepository,
  SIGNUP_PROVISIONING_STALE_MS,
  type SignupRequestRow,
  type OwnerPhoneCodeStart,
  type OwnerPhoneCodeCheck,
} from './lib/signup-request.repository.js';

// AUTH-SIGNIN-1 R1/R2 — provider pin cohort + no cross-provider merge.
// D-7(b) R-7 / S6 — the provider vocabulary (FEDERATED_IDPS, normalizeIdp, ...) is @aramo/identity-contracts'.
export { IdentityProviderPolicyService, type IdpDecision } from './lib/identity-provider-policy.service.js';
// Apple Go-Live Amendment A1 (LOCKED) — proven account linking moved to auth-service with the sign-in link
// tables (D-7(b) S4b part 2): libs/auth-storage SignInLinkRepository + apps/auth-service's account-link adapter.

// Sign Signup Amendment A1 (LOCKED) — organization details at signup, US only.
export { OrganizationRegionService } from './lib/organization-region.service.js';

// Domain-Enforcement P3 (LOCKED) — one organization per email domain: the domain
// claim (PROVISIONAL | AUTHORITATIVE | LAPSED | RELEASED), its operator actions
// and the opt-in expiry sweep.
export {
  DomainClaimService,
  DOMAIN_CLAIM_PROVISIONAL_DAYS,
  DOMAIN_CLAIM_STATES,
  domainUnavailableError,
  isHolderIndexViolation,
  normalizeClaimDomain,
  type DomainClaimState,
  type DomainClaimTx,
  type DomainClaimView,
  type DomainExceptionView,
  type PromoteOutcome,
} from './lib/domain-claim/domain-claim.service.js';

// Aramo-Sign-Personal-Free-Launch-Directive-v1_1 (LOCKED) — Personal (Free) signup:
// eligibility (§6.6), activation mode + pilot cap (§10), risk rating (§6.2), one-time
// codes (§3.2 / §6.3), the GeoIP / SMS / robot-check ports, the tenant risk state +
// send gate (§6.3–§6.6) and the signup / invite / lapse store (§3, §7, §10).
// PHONE-AT-SIGNUP-1 (LOCKED) — the signup phone rule (A1), its switch (A8), the AWS SMS countries
// (B2) and the one-sender port (B1).
// Aramo-Sign-Mobile-Amendment-M-A11 §2.1 — the native (Play Integrity Standard) check.
// D-7(b) S4b — the Personal risk state (PersonalRiskService, the send gate) moved to @aramo/sign (R-5).
export {
  PersonalSignupRepository,
  generatePersonalInviteCode,
  hashPersonalInviteCode,
  initialRiskState,
  geoEvidenceFromJson,
  type PersonalSignupRow,
  type PersonalSignupStatus,
  type PersonalReviewItem, type PersonalReviewEvidence,
} from './lib/personal/personal-signup.repository.js';
// D-7(b) (LOCKED) D-5 / S4b — the signup store's two non-org fact ports (PERSONAL_SIGNUP_SIGN_IN_LINKS,
// PERSONAL_SIGNUP_RISK_STATE) are @aramo/identity-contracts' (S6).
// TEST SUPPORT ONLY — the in-process PERSONAL_SIGNUP_SIGN_IN_LINKS binding (interim; S7 replaces it).
export { inProcessPersonalSignupSignInLinks, withInProcessPersonalSignupSignInLinks } from './lib/personal/in-process-signup-sign-in-links.testing.js';

// Aramo-Sign-Mobile-Amendment-M-A7 §3 — the platform privacy-request capability
// (TM-L12 rights-request path; Aramo Sign is the first consumer).
export {
  PRIVACY_OUTCOME_TEXT_MAX,
  PRIVACY_PROOF_TTL_MS,
  PrivacyRequestService,
  type PrivacyActor,
  type PrivacyExecutionAttempts,
  type PrivacyRequestEventRecord,
  type PrivacyRequestRecord,
  type PrivacyRequestView,
  type PrivacyTransitionPatch,
} from './lib/privacy/privacy-request.service.js';
export { PrivacySubjectService, type PrivacySubjectContext } from './lib/privacy/privacy-subject.service.js';
// M-A8 §3.2 — the dependency rule (assembleIdentityDependencyReport, the codes, the retired-email tombstone)
// is @aramo/identity-contracts' (D-7(b) S6); the in-process IdentityDependencyInspector is deleted.
// D-7(b) D-8 + PO ruling H1 — org-service's side of the privacy-request contracts.
export {
  OrgPrivacyService,
  PRIVACY_SIGN_IN_LINKS,
  orgPrivacyWire,
  type OrgPrivacyCaller,
  type PrivacySignInLinks,
} from './lib/privacy/org-privacy.service.js';

// Aramo Sign Feature-Parity Program Directive v1.0 (LOCKED) §1.21 — custom Sign roles.
export {
  SignCustomRoleService,
  type SignCustomRoleActor,
  type SignCustomRoleMemberView,
  type SignCustomRoleView,
} from './lib/sign-custom-role/sign-custom-role.service.js';

// Aramo Sign Business Per-Seat Pricing (Implementation Directive v1.0 LOCKED §3.2) — the seat-limit port
// (implemented in the apps with libs/subscription; no libs/identity → libs/subscription edge) and the S-4 count.
export {
  SEAT_LIMIT_PORT,
  SEAT_LIMIT_REACHED_REASON,
  SIGN_SEAT_ROLE_KEYS,
  SeatLimitReachedError,
  assertSeatAvailableTx,
  countSignSeatsTx,
  holdsSignSendAccess,
  seatGuardOf,
  seatLimitReachedError,
  type SeatGuard,
  type SeatLimitCheck,
  type SeatLimitPort,
  type SeatLimitTx,
} from './lib/tenant-user/seat-limit.port.js';
// Phase 3 (LOCKED) M-1 — the tenant WRITE-freeze (Inc-3 PR-3.7), moved from apps/ats-service so
// every service that serves tenant writes (ats-service, org-service) applies the same rule.
// D-7(b) (LOCKED) R-3 — the owner's answers to the read contracts (org-service serves them) and, TEST SUPPORT
// ONLY, the in-process ORG_IDENTITY_DIRECTORY binding for specs that boot a non-org AppModule.
export { OrgIdentityReadsService, isRosterCursor } from './lib/org-directory/org-identity-reads.service.js';
export { withInProcessOrgIdentityDirectory } from './lib/org-directory/in-process-directory.testing.js';
// D-7(b) (LOCKED) R-4 — the owner's command handler (org-service's command controllers) and the interim
// in-process test binding of ORG_IDENTITY_COMMANDS (replaced by the S7 shared contract fake).
export { OrgIdentityCommandsService } from './lib/org-commands/org-identity-commands.service.js';
export { inProcessOrgIdentityCommandsProvider, withInProcessOrgIdentityCommands } from './lib/org-commands/in-process-commands.testing.js';
// D-7(b) D-8 — TEST SUPPORT ONLY: ORG_PRIVACY_REQUESTS answered in-process (interim; S7 replaces it).
export { withInProcessOrgPrivacy } from './lib/privacy/in-process-privacy.testing.js';
export { inProcessAuthSignInLinks, type InProcessAuthSignInLinks } from './lib/testing-support-auth-sign-in-links.testing.js';
export { OrgPlatformIdentityCommandsService, PLATFORM_USER_SIGN_IN_LINKS, type PlatformUserSignInLinks } from './lib/org-commands/org-platform-identity-commands.service.js';
export { inProcessOrgPlatformCommandsProvider, withInProcessOrgPlatformCommands } from './lib/org-commands/in-process-platform-commands.testing.js';
// D-7(b) (LOCKED) R-2 — the owner's answers to auth-service's sign-in contracts (org-service serves them)
// and, TEST SUPPORT ONLY, the in-process ORG_SIGN_IN_DIRECTORY binding for auth-service specs.
export { OrgSignInService } from './lib/org-sign-in/org-sign-in.service.js';
// D-7(b) S4b part 2 — PO ruling 2026-12-15: the verified-email lookup (org-service, caller sign).
export { OrgVerifiedEmailService, VERIFIED_EMAIL_SIGN_IN_LINKS, type VerifiedEmailSignInLinks } from './lib/org-sign-in/org-verified-email.service.js';
export { withInProcessOrgSignIn } from './lib/org-sign-in/in-process-sign-in.testing.js';
// D-7(b) (LOCKED) R-6 / S5 — the owner's answers to Sign's batch-job reads (org-service serves them) and,
// TEST SUPPORT ONLY, the in-process ORG_SIGN_RETENTION_DIRECTORY binding for sign-service specs.
export { OrgSignRetentionReadsService } from './lib/org-sign-retention/org-sign-retention-reads.service.js';
export { withInProcessOrgSignRetention } from './lib/org-sign-retention/in-process-sign-retention.testing.js';
// D-7(b) (LOCKED) R-3 + R-4 + D-7 (a) — the operator console's reads (org-service's /internal/org/platform/* routes).
export { OrgPlatformConsoleReadsService, readOperatorRoster, type OperatorRosterClient } from './lib/org-platform-console/org-platform-console-reads.service.js';
// D-7(b) (LOCKED) R-6 + PO ruling H2 — org-service's in-process binding of libs/subscription's platform-role port.
export {
  inProcessCommercialPlatformRoles,
  type InProcessCommercialPlatformRoles,
  type PlatformRoleWrite,
  type PlatformRolesSqlClient,
} from './lib/org-platform-console/commercial-platform-roles.js';
export {
  LazyInProcessPlatformConsole,
  inProcessOrgPlatformConsoleProvider,
  sqlCommercialOrgDirectory,
  withInProcessOrgPlatformConsole,
} from './lib/org-platform-console/in-process-platform-console.testing.js';
