import { Module } from '@nestjs/common';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { CommonModule, createAramoLogger } from '@aramo/common';
import { EntitlementModule } from '@aramo/entitlement';
import {
  GEO_IP_PORT,
  MaxmindGeoIpAdapter,
  IDENTITY_RETIREMENT_PORT,
  identityRetirementFromEnv,
  ROBOT_CHECK_PORT,
  robotCheckAdapterFromEnv,
  NATIVE_INTEGRITY_CHECK,
  SMS_VERIFICATION_PORT,
  smsVerificationAdapterFromEnv,
} from '@aramo/identity-contracts';

import { IdentityAuditRepository } from './audit/identity-audit.repository.js';
import { IdentityAuditService } from './audit/identity-audit.service.js';
import { IdentityRepository } from './identity.repository.js';
import { IdentityService } from './identity.service.js';
import { ManagementEdgeRepository } from './management-edge.repository.js';
import { ManagementEdgeService } from './management-edge.service.js';
import { PrismaService } from './prisma/prisma.service.js';
import { AuthorizationVersionService } from './authorization-version.service.js';
import { RoleRepository } from './role.repository.js';
import { SignupRequestRepository } from './signup-request.repository.js';
import { IdentityProviderPolicyService } from './identity-provider-policy.service.js';
// Apple Go-Live Amendment A1 — proven account linking (pending links, attach policy, methods).
import { IdentityLinkService } from './account-link/identity-link.service.js';
import { OrganizationRegionService } from './organization-region.service.js';
import { DomainClaimService } from './domain-claim/domain-claim.service.js';
import { PersonalRiskService } from './personal/personal-risk.service.js';
import { PrivacyRequestService } from './privacy/privacy-request.service.js';
import { PrivacySubjectService } from './privacy/privacy-subject.service.js';
import { IdentityDependencyInspector } from './privacy/identity-dependency-inspector.service.js';
import { PersonalSignupRepository } from './personal/personal-signup.repository.js';
import { IdentitySchemaPersonalSignupRiskState, PERSONAL_SIGNUP_RISK_STATE } from './personal/personal-signup.ports.js';
// Apple Go-Live R-9 — the production binding routes android → Play Integrity, ios → App Attest.
import { nativeIntegrityChecksFromEnv } from './personal/app-attest.js';
import { RoleService } from './role.service.js';
import { SignCustomRoleService } from './sign-custom-role/sign-custom-role.service.js';
import { TeamRepository } from './team.repository.js';
import { TeamService } from './team.service.js';
import { TenantRepository } from './tenant.repository.js';
import { TenantService } from './tenant.service.js';
import { TenantSubdomainService } from './tenant-subdomain/tenant-subdomain.service.js';
import { RoleBundleValidator } from './tenant-user/role-bundle-validator.js';
import { TenantEntitlementReader } from './tenant-entitlement-reader.service.js';
import { ProductAvailabilityService } from './authorization/product-availability.service.js';
import { OrgIdentityReadsService } from './org-directory/org-identity-reads.service.js';
import { OrgSignInService } from './org-sign-in/org-sign-in.service.js';
import { OrgIdentityCommandsService } from './org-commands/org-identity-commands.service.js';
import { OrgSignRetentionReadsService } from './org-sign-retention/org-sign-retention-reads.service.js';
import { OrgPlatformIdentityCommandsService } from './org-commands/org-platform-identity-commands.service.js';

// IdentityCoreModule — the SHARED identity read surface (Auth-Hardening
// IdentityModule-Split Directive v1.0, Option c).
//
// THE SPLIT'S LOAD-BEARING PROPERTY: this module carries everything that any
// module OUTSIDE the apps/ats-service invite/role surface consumes — IdentityService,
// IdentityAuditService, TenantService, RoleService, the repositories, and the
// D4a/audit/profile/sites/role-catalog tenant surfaces — but it carries NONE of
// the invite-saga surface: NO TENANT_COGNITO_PORT, NO AUDIT_FINANCIALS_GATE, NO
// TenantUserLifecycleService, NO TenantUserManagementController. Those live ONLY
// in the forRoot-bound IdentityModule (apps/ats-service only).
//
// WHY: under NestJS 11's default ByReferenceModuleOpaqueKeyFactory, a STATIC
// `imports: [IdentityModule]` (keyed by the class) and a DYNAMIC
// `IdentityModule.forRoot(...)` (keyed by the returned object) are TWO module
// instances. When the consumer (TenantUserLifecycleService) + its controller
// lived in the @Module decorator shared by both instances, the static
// (stub-bound) instance — pulled in earliest by CompanyModule — won the invite
// route and resolved StubTenantCognitoAdapter (→ COGNITO_PROVISION_FAILED), even
// though forRoot bound the real adapter on the other instance. The "last-wins
// merge into module scope" premise of the forRoot fixes is false across two
// scopes. This module removes the precondition: the five external importers
// (company, visibility, task-via-forRoot-imports, auth-service, platform-admin)
// import THIS module statically — a single class-keyed instance with no port to
// leak — and the invite consumer exists in exactly one instance.
//
// This module is purely STATICALLY imported (no forRoot of its own), so it is
// always the same class-keyed instance across the graph — never a second copy.
@Module({
  imports: [AuthModule, AuthorizationModule, CommonModule, EntitlementModule],
  // Phase 3 (LOCKED) M-2 — NO controllers here. This module is the shared identity READ
  // surface imported by ats-service, sign-service, auth-service and platform-admin; the
  // organization-administration controllers live in IdentityModule, registered only by
  // org-service.
  providers: [
    PrismaService,
    IdentityRepository,
    TenantRepository,
    // Aramo Sign launch — self-service signup requests (platform-admin public signup).
    SignupRequestRepository,
    IdentityProviderPolicyService,
    IdentityLinkService,
    // Sign Signup Amendment A1 — billing-region lock + authority attestation.
    OrganizationRegionService,
    // Domain-Enforcement P3 (LOCKED) — one organization per email domain (the claim).
    DomainClaimService,
    // Sign Personal (Free) Launch v1.1 (LOCKED) — risk state + signup store, and the
    // three eligibility ports (offline GeoLite2, SMS delivery, robot check). The
    // adapters are chosen from env at bootstrap and open nothing until first use.
    PersonalRiskService,
    PersonalSignupRepository,
    // D-7(b) S4b — INTERIM binding of the signup store's risk-state port (TenantRiskState still in `identity`;
    // S4b moves it to `sign` and binds the Sign contract). The sign-in link port is bound by org-service only.
    { provide: PERSONAL_SIGNUP_RISK_STATE, useClass: IdentitySchemaPersonalSignupRiskState },
    // Aramo-Sign-Mobile-Amendment-M-A7 §3 — the platform privacy-request capability.
    PrivacyRequestService,
    PrivacySubjectService,
    // Aramo Sign Feature-Parity §1.21 — custom Sign roles (tenant-owned, sign:* only).
    SignCustomRoleService,
    // M-A8 §3.2 / §3.5 — dependency inspection + the identity-owned retirement port (the
    // one AWS adapter, chosen from AUTH_COGNITO_TENANT_USER_POOL_ID; opens nothing until use).
    IdentityDependencyInspector,
    { provide: IDENTITY_RETIREMENT_PORT, useFactory: () => identityRetirementFromEnv(process.env) },
    { provide: GEO_IP_PORT, useFactory: () => new MaxmindGeoIpAdapter() },
    { provide: SMS_VERIFICATION_PORT, useFactory: () => smsVerificationAdapterFromEnv() },
    { provide: ROBOT_CHECK_PORT, useFactory: () => robotCheckAdapterFromEnv() },
    // Aramo-Sign-Mobile-Amendment-M-A11 §2.1 — the native (Play Integrity) check beside the
    // robot check. Production binds the Google decoder; unconfigured ⇒ unavailable (refused).
    // Apple Go-Live R-9 — routed by platform: ios → App Attest (unset app id ⇒ unavailable).
    { provide: NATIVE_INTEGRITY_CHECK, useFactory: () => nativeIntegrityChecksFromEnv() },
    RoleRepository,
    IdentityAuditRepository,
    IdentityAuditService,
    IdentityService,
    TenantService,
    // SUBDOMAIN-1 (LOCKED) S-2 — the address rule (owner, console, signup).
    TenantSubdomainService,
    RoleService,
    // HF-AUTH-1 — monotonic authorization-revision authority (bumped by every
    // effective-authz mutation; read by the compact-token resolver for the
    // immediate-revocation version match).
    AuthorizationVersionService,
    // AUTHZ-D4a — team-model substrate (Axis-1 hierarchy + Axis-2 pods).
    ManagementEdgeRepository,
    ManagementEdgeService,
    TeamRepository,
    TeamService,
    // Settings S3a — RoleBundleValidator hosts the shared D5
    // union-non-invertibility check. It is injected by IdentityService (the D5
    // check moved into the three membership-role-write methods), so it stays in
    // the shared module; platform-admin also imports it directly. It does NOT
    // depend on either invite port.
    RoleBundleValidator,
    // IC-2 PR-6 — live product-entitlement read for the mint/refresh capability
    // gate and the resolver's esign namespace check (EntitlementModule imported).
    TenantEntitlementReader,
    ProductAvailabilityService,
    // D-7(b) (LOCKED) R-3 — the owner's answers to the read contracts (org-service's /internal/org/*
    // read controllers; a non-org spec's in-process binding until the S7 shared fake).
    OrgIdentityReadsService,
    // D-7(b) (LOCKED) R-4 — the owner's command handler (org-service's /internal/org/ command
    // controllers; a non-org spec's in-process binding until the S7 shared fake).
    OrgIdentityCommandsService,
    // D-7(b) (LOCKED) R-4 + D-7 (a) — the operator console's organization commands (org-service's
    // /internal/org/tenants|users|invitations|domain-claims controllers; a non-org spec's in-process binding).
    OrgPlatformIdentityCommandsService,
    // D-7(b) (LOCKED) R-2 — the owner's answers to auth-service's sign-in contracts (org-service's
    // /internal/org/sign-in/* controllers; auth-service's in-process spec binding until the S7 shared fake).
    OrgSignInService,
    // D-7(b) (LOCKED) R-6 — the owner's answers to Sign's batch-job reads (legal holds, user lifecycle).
    OrgSignRetentionReadsService,
    {
      provide: 'IdentityAuditServiceLogger',
      useFactory: () => createAramoLogger(IdentityAuditService.name),
    },
  ],
  exports: [
    SignupRequestRepository,
    PersonalRiskService,
    PrivacyRequestService,
    PrivacySubjectService,
    SignCustomRoleService,
    IdentityDependencyInspector,
    IDENTITY_RETIREMENT_PORT,
    PersonalSignupRepository,
    GEO_IP_PORT,
    SMS_VERIFICATION_PORT,
    ROBOT_CHECK_PORT,
    NATIVE_INTEGRITY_CHECK,
    IdentityProviderPolicyService,
    IdentityLinkService,
    OrganizationRegionService,
    DomainClaimService,
    IdentityService,
    TenantService,
    // SUBDOMAIN-1 (LOCKED) S-2 — the address rule (owner, console, signup).
    TenantSubdomainService,
    RoleService,
    AuthorizationVersionService,
    IdentityAuditService,
    TenantEntitlementReader,
    ProductAvailabilityService,
    OrgIdentityReadsService,
    OrgIdentityCommandsService,
    OrgPlatformIdentityCommandsService,
    OrgSignInService,
    OrgSignRetentionReadsService,
    // Platform-Console Increment-2 PR-2 (G1) — exported so the platform-admin
    // PlatformController can inject it for the tenant lifecycle audit read
    // (GET /platform/tenants/:id/audit).
    IdentityAuditRepository,
    IdentityRepository,
    TenantRepository,
    // AUTHZ-D4a — exported for cross-lib consumption (libs/company D4a writes
    // emit audit events via IdentityAuditService; libs/visibility reads
    // ManagementEdge + Team for the visibility cascade).
    ManagementEdgeRepository,
    ManagementEdgeService,
    TeamRepository,
    TeamService,
    RoleBundleValidator,
  ],
})
export class IdentityCoreModule {}
