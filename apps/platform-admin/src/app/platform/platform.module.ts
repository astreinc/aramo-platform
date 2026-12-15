import { Logger, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AramoExceptionFilter, CommonModule } from '@aramo/common';
import { AuthModule, EffectiveAuthorizationResolverModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { EntitlementModule } from '@aramo/entitlement';
import { IdentityCoreModule } from '@aramo/identity';
import { OrgEffectiveAuthorizationHttpClient } from '@aramo/org-connections';
import {
  PolicyStore,
  PrismaService as PolicyStorePrismaService,
} from '@aramo/policy-store';
import { AbuseReportService, PrismaService as SignPrismaService, SignPrivacyRepository } from '@aramo/sign';
import { SubscriptionModule } from '@aramo/subscription';

import { CognitoAdminService } from './cognito/cognito-admin.service.js';
import { BillingSyncWorker } from './billing-sync-worker.service.js';
import { PersonalLapseSweeper } from './personal-lapse-sweeper.service.js';
import { PersonalSignupAttemptPurgeSweeper } from './personal-signup-attempt-purge-sweeper.service.js';
import { PlatformCommercialAuditController } from './platform-commercial-audit.controller.js';
import { PlatformCommercialChangeRequestController } from './platform-commercial-change-request.controller.js';
// CCP-A6 — the transactional apply route (same base path; a separate controller).
import { PlatformCommercialApplyController } from './platform-commercial-apply.controller.js';
import { PlatformCommercialUsageController } from './platform-commercial-usage.controller.js';
import { PlatformCommercialSubscriptionsController } from './platform-commercial-subscriptions.controller.js';
import { PlatformCommercialCatalogController } from './platform-commercial-catalog.controller.js';
// India Billing Regions + Razorpay (directive v1.0 §4.10) — Commercial › Billing regions (reads).
import { PlatformCommercialBillingRegionsController } from './platform-commercial-billing-regions.controller.js';
import { PlatformCommercialGovernanceController } from './platform-commercial-governance.controller.js';
import { PlatformCommercialContractController } from './platform-commercial-contract.controller.js';
// CCP-C8-PR — the contract payment-status read (PR-10, PR-11).
import { PlatformCommercialContractPaymentsController } from './platform-commercial-contract-payments.controller.js';
import { PlatformCommercialBillingController } from './platform-commercial-billing.controller.js';
import { PlatformCommercialConversionController } from './platform-commercial-conversion.controller.js';
import { PlatformCommercialBillingAdjustmentController } from './platform-commercial-billing-adjustment.controller.js';
import { PlatformCommercialRefundReportController } from './platform-commercial-refund-report.controller.js';
import { PlatformCommercialBillingStatusController } from './platform-commercial-billing-status.controller.js';
import { PlatformCommercialFinanceController } from './platform-commercial-finance.controller.js';
import { PlatformCommercialRevenueController } from './platform-commercial-revenue.controller.js';
import { PlatformCommercialSupportExtensionController } from './platform-commercial-support-extension.controller.js';
// CCP-D3 — the operational alert register and counts-and-states metrics (read-only), and the
// opt-in scanner (CCP_ALERTS_ENABLED=1).
import { PlatformCommercialObservabilityController } from './platform-commercial-observability.controller.js';
import { CommercialAlertScannerWorker } from './commercial-alert-scanner.service.js';
import { PlatformPersonalController } from './platform-personal.controller.js';
import { PlatformController } from './platform.controller.js';
import { PlatformSignController } from './platform-sign.controller.js';
import { PlatformPrivacyRequestsController } from './platform-privacy-requests.controller.js';
import { ATS_DOCUMENT_LEGAL_HOLD_READER, AtsDocumentLegalHoldHttpClient } from './ats-document-legal-hold.client.js';
import { platformOrgPrivacyRequests } from './platform-org-privacy.client.js';
import { PlatformInvitationService } from './platform-invitation.service.js';
import { PlatformOrgCommandsModule } from './org-platform-commands.module.js';
import { TenantPolicyProvisioningService } from './tenant-policy-provisioning.service.js';
import { UsageRollupWorker } from './usage-rollup-worker.service.js';

// PlatformModule — wires the platform-admin app's HTTP surface +
// orchestration. Imports:
//   - CommonModule          — AramoError + RequestId + the exception filter.
//   - AuthModule            — JwtAuthGuard for class-level @UseGuards.
//   - AuthorizationModule   — RolesGuard for @RequireScopes-based AuthZ.
//   - IdentityCoreModule    — TenantService + IdentityService +
//                              RoleBundleValidator (the identity-tx step of the
//                              cross-schema saga). The shared read surface (the
//                              IdentityModule-Split v1.0 split); platform-admin
//                              runs its OWN platform-pool invitation saga
//                              (PlatformInvitationService) and never touches the
//                              tenant invite ports, so it imports the slim core,
//                              not the apps/ats-service-only IdentityModule.
//   - EntitlementModule     — EntitlementRepository for the
//                              entitlement-tx step.
// Local provider: CognitoAdminService (the AWS SDK Cognito-IDP wrapper).
// The exception filter follows the libs/consent + apps/auth-service
// precedent (APP_FILTER + AramoExceptionFilter).
@Module({
  imports: [
    CommonModule,
    AuthModule,
    AuthorizationModule,
    IdentityCoreModule,
    EntitlementModule,
    // Aramo Sign launch — the operator's read-only Sign account view. CCP-A2 — also the
    // CommercialAuditRepository behind the commercial audit feed. CCP-A3 — the
    // CommercialChangeRequestService behind the change-request and approval routes. CCP-B2 —
    // the CommercialCatalogService behind the catalog read and draft routes.
    SubscriptionModule,
    // HF-AUTH-1 — the shared JwtAuthGuard (via AuthModule) resolves effective
    // scopes SERVER-SIDE through this port; without it every platform-admin route
    // would fail closed. Platform operators are consumer_type='platform', resolved
    // from the sentinel-tenant RBAC (UserTenantMembership→role→scope) by org-service
    // — no portal sessions here, so portalScopes is empty.
    // Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — the compact-token authorization
    // resolver is org-service's authorization endpoint (signed aramo-org-s2s-v2 as `platform`, 1 s, no
    // caching, fail closed); the portal consumer resolves locally to the fixed portal scopes.
    EffectiveAuthorizationResolverModule.forRoot(
      () =>
        new OrgEffectiveAuthorizationHttpClient({
          caller: 'platform',
          portalScopes: [],
          onFailure: (reason) => new Logger('OrgEffectiveAuthorization').warn(`authorization unresolvable: ${reason}`),
        }),
    ),
    // D-7(b) (LOCKED) R-4 + D-7 (a) — the organization commands every identity write goes through (and the CCP
    // role-change port, PO ruling H2). @Global.
    PlatformOrgCommandsModule,
  ],
  // CCP-A2 — the read-only commercial audit feed (platform:commercial:audit:read).
  // CCP-A3 — commercial change requests and approvals (platform:approval:read gate).
  // CCP-D1 — usage roll-up reconciliation + consumption analytics (platform:subscription:read).
  // CCP-B2 — catalog reads + draft writes.
  // CCP-B5 — policy, audit export and the operator roster.
  // CCP-B4 — enterprise contract reads.
  // CCP-C1 — read-only Stripe command outbox and webhook inbox views (platform:billing:read).
  // CCP-C2 — the governed conversion apply and read (platform:approval:read gate; requester-only apply).
  // CCP-C4 — credits, discounts and refunds: requester-only apply and read (platform:approval:read gate).
  // CCP-C4-P — the read-only refund report (platform:billing:read; amounts with platform:billing:amount:read).
  // CCP-C3 — read-through invoice / payment status and portal configuration (platform:billing:read).
  // CCP-C6 — the read-only Finance reports (platform:billing:read).
  // CCP-D2 — revenue reporting (platform:billing:read; amounts only with platform:billing:amount:read, else FINANCE_SCOPE_REQUIRED).
  // CCP-A8 — the support exception overlay (platform:subscription:support / :read gates).
  // CCP-D3 — read-only alert register and metrics (platform:billing:read / platform:approval:read).
  controllers: [PlatformController, PlatformSignController, PlatformPersonalController, PlatformCommercialAuditController, PlatformCommercialChangeRequestController, PlatformCommercialApplyController, PlatformCommercialUsageController, PlatformCommercialCatalogController, PlatformCommercialBillingRegionsController, PlatformCommercialGovernanceController, PlatformCommercialContractController, PlatformCommercialContractPaymentsController, PlatformCommercialBillingController, PlatformCommercialConversionController, PlatformCommercialBillingStatusController, PlatformCommercialFinanceController, PlatformCommercialRevenueController, PlatformCommercialSupportExtensionController, PlatformCommercialObservabilityController, PlatformCommercialSubscriptionsController, PlatformCommercialBillingAdjustmentController, PlatformCommercialRefundReportController, PlatformPrivacyRequestsController],
  providers: [
    // Sign Personal (Free) v1.1 §6.4 — abuse-report outcomes (sign schema; its own
    // generated client, lazy DATABASE_URL — scope:platform → scope:boundary is wall-legal).
    SignPrismaService,
    AbuseReportService,
    // Aramo-Sign-Mobile-Amendment-M-A7 §3 — the privacy team's queue reads the Sign inventory (counts only).
    SignPrivacyRepository,
    // Documents Amendment A3-5 (LOCKED) — the privacy inspector's ATS legal holds come from the ATS
    // privacy read API (aramo-ats-privacy-s2s-v1), never from an ATS or documents table.
    { provide: ATS_DOCUMENT_LEGAL_HOLD_READER, useFactory: () => new AtsDocumentLegalHoldHttpClient() },
    // D-7(b) D-8 + PO ruling H1 — the privacy-request records and the privacy subject are org-service's:
    // the privacy-team console calls its signed privacy commands (aramo-org-s2s-v2, caller platform).
    platformOrgPrivacyRequests,
    CognitoAdminService,
    PlatformInvitationService,
    // Sign Business per-seat pricing (directive v1.0 §3.2.4) — the seat limit of console invites is applied by
    // org-service's users/create and roles/replace commands (D-7(b)), no longer here.
    // ADR-0024 PR-4a-2 — policy-store access for the provisioning-time
    // template copy (scope:platform → scope:boundary is wall-legal). PolicyStore
    // takes the policy-store PrismaService (its own generated client; lazy
    // DATABASE_URL resolution, distinct from the identity client already wired).
    PolicyStorePrismaService,
    PolicyStore,
    TenantPolicyProvisioningService,
    // Domain-Enforcement P3 — the opt-in expiry sweep (DOMAIN_CLAIM_SWEEP_ENABLED=1) moved to org-service (D-7(b)).
    // Sign Personal (Free) Launch v1.1 — opt-in unbound lapse (SIGN_PERSONAL_LAPSE_SWEEP_ENABLED=1).
    PersonalLapseSweeper,
    // PO / Lead 2026-10-22 — Personal signup-attempt cleanup: abandoned attempts 3 days
    // after expiry, refused attempts after 180 days (ON by default;
    // SIGN_PERSONAL_SIGNUP_PURGE_ENABLED=0 switches it off).
    PersonalSignupAttemptPurgeSweeper,
    // CCP-D1 — opt-in usage roll-up worker (CCP_USAGE_ROLLUP_ENABLED=1; off by default).
    UsageRollupWorker,
    // CCP-D3 — opt-in operational alert scanner (CCP_ALERTS_ENABLED=1; off by default).
    CommercialAlertScannerWorker,
    // CCP Billing Products Directive v1.0 (LOCKED) — the post-apply provider sync (CCP_BILLING_SYNC_ENABLED=1; off by default).
    BillingSyncWorker,
    // DOC-TEMPLATE-LIB-1 T-3 (§5.3) — the RTR-TEMPLATE-1 provisioning-time RTR template
    // COPY is retired: a new tenant gets no RTR template row and resolves to the Aramo
    // (PLATFORM) RTR default. platform-admin no longer touches the documents store.
    { provide: APP_FILTER, useClass: AramoExceptionFilter },
  ],
  // Aramo Sign launch — the public signup module reuses the provisioning saga
  // and the identity store this module wires.
  exports: [PlatformInvitationService, IdentityCoreModule, SubscriptionModule],
})
export class PlatformModule {}
