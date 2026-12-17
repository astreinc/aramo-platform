import { Logger, type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AuthModule, EffectiveAuthorizationResolverModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { AramoExceptionFilter, CommonModule, RequestIdMiddleware } from '@aramo/common';
import { EntitlementModule } from '@aramo/entitlement';
import { MailerModule } from '@aramo/mailer';
import { OrgEffectiveAuthorizationHttpClient } from '@aramo/org-connections';
import { BILLING_COUNTRY_PORT, PLAN_ELIGIBILITY_PORT, SubscriptionModule } from '@aramo/subscription';
import { ORGANIZATION_BILLING_PROFILE_PORT, TENANT_MEMBERSHIP_PORT } from '@aramo/commerce-contracts';

import { PlanAccessInternalController } from './plan-access/plan-access-internal.controller.js';
import { BillingSyncWorker } from './ccp-workers/billing-sync-worker.service.js';
import { CommercialAlertScannerWorker } from './ccp-workers/commercial-alert-scanner.service.js';
import { RoleSyncWorker } from './ccp-workers/role-sync-worker.service.js';
import { UsageRollupWorker } from './ccp-workers/usage-rollup-worker.service.js';
import { CommerceOrgDirectoryModule } from './org/commerce-org-directory.module.js';
import { CommerceS2sRequestGuard } from './s2s/commerce-s2s-request.guard.js';
import { AtsPlanEligibilityAdapter } from './sign-billing/ats-plan-eligibility.adapter.js';
import { BillingCountryAdapter } from './sign-billing/billing-country.adapter.js';
import { BillingTenantContext } from './sign-billing/billing-tenant-context.js';
import { EsignBillingCommandWorker } from './sign-billing/esign-billing-command.worker.js';
import { EsignBillingController } from './sign-billing/esign-billing.controller.js';
// S4c (R-7, PO ruling RQ-2) — the platform console contracts (one signed route per CCP controller family).
import { CcpDispatcher } from './ccp/ccp-dispatcher.js';
import { CcpInternalController } from './ccp/ccp-internal.controller.js';
import { EsignBillingReconcileWorker } from './sign-billing/esign-billing-reconcile.worker.js';
import { EsignOwnerActivationService } from './sign-billing/esign-owner-activation.service.js';
import { OrganizationBillingProfileAdapter } from './sign-billing/organization-billing-profile.adapter.js';
import { SignRenewalNoticeRecipients, SignRenewalNoticeWorker } from './sign-billing/sign-renewal-notice.worker.js';
import { SignUsageReportWorker } from './sign-billing/sign-usage-report.worker.js';
import { TenantMembershipAdapter } from './sign-billing/tenant-membership.adapter.js';
import { SubscriptionReadsInternalController } from './subscription-reads/subscription-reads-internal.controller.js';
import { UsageInternalController } from './usage/usage-internal.controller.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) — the commerce service: the only owner of the entitlement,
// subscription and metering schemas (R-1), reached only through signed aramo-commerce-s2s-v1
// contracts (R-2).
//
// S1 (skeleton):
//   - EntitlementModule — plan access (the repository behind TENANT_CAPABILITIES_READER), served to
//     every other service by PlanAccessInternalController (S2: capabilities read, the paged
//     capability → tenants read, the signup / provisioning grant);
//   - SubscriptionModule.forRoot() — the subscription runtime wiring (plans, subscriptions,
//     allowances, billing adapters, the CCP services). The ports the product services bind today
//     (plan eligibility, billing profile, billing country, tenant membership, the commercial org
//     directory) are all optional and are bound here as their contracts arrive (S3 / S4). Until S4
//     moves the flows, sign-service, org-service, platform-admin and ats-service keep their own
//     SubscriptionModule import (typed divergence DV-S1-1);
//   - UsageInternalController (S5, R-8 + F-2) — the usage ingest from the ats / sign usage outboxes (idempotent on
//     the outbox event id / the ledger key) and the tenant-reset usage summary.
//   - SubscriptionReadsInternalController (S3) — the subscription read contracts: the account behind the Sign
//     plan gates, template plan, Free Personal ensure, allowance and capacity (R-9), the seat limit (R-10),
//     legal acceptance and notices (D-4), the billing-region read;
//   - S4a (R-6) — the Sign billing flows moved from sign-service: EsignBillingController (/v1/sign/billing/*:
//     plans, account, checkout, portal, seats, self-service, usage, the store flows and the Stripe, Razorpay,
//     App Store and Google Play webhooks — public paths unchanged, nginx's upstream for /v1/sign/billing/ is
//     now aramo_commerce), the subscribing-owner activation, and the 4 Sign billing workers (provider
//     reconcile, CCP-C1 command outbox + webhook inbox, metered usage report, renewal notice). The billing
//     ports SubscriptionModule.forRoot reads (plan eligibility, organization billing profile, billing
//     country, tenant membership) are bound here; their organization facts come from org-service's read and
//     command contracts signed as `commerce` (CommerceOrgDirectoryModule, F-5). The billing routes take the
//     Sign session: JwtAuthGuard (AuthModule) resolves the effective scopes through org-service's
//     authorization endpoint (caller `commerce`), EntitlementGuard reads plan access locally, RolesGuard
//     checks the scope. The renewal notice sends through MailerModule (PO ruling RQ-3, 2026-12-16).
//   - S4b (R-6) — the 3 platform-admin commercial workers moved here (usage roll-up, alert scanner, billing-products
//     sync); commerce-service now runs all 7 workers.
//   - CommerceS2sRequestGuard — the verifier every /internal/commerce/ controller mounts;
//   - AramoExceptionFilter (APP_FILTER) and RequestIdMiddleware on every route, as in the other
//     services.
@Module({
  imports: [
    CommonModule,
    EntitlementModule,
    MailerModule,
    AuthModule,
    AuthorizationModule,
    CommerceOrgDirectoryModule,
    EffectiveAuthorizationResolverModule.forRoot(
      () =>
        new OrgEffectiveAuthorizationHttpClient({
          caller: 'commerce',
          portalScopes: [],
          onFailure: (reason) => new Logger('OrgEffectiveAuthorization').warn(`authorization unresolvable: ${reason}`),
        }),
    ),
    SubscriptionModule.forRoot({
      imports: [EntitlementModule],
      providers: [
        { provide: PLAN_ELIGIBILITY_PORT, useClass: AtsPlanEligibilityAdapter },
        { provide: ORGANIZATION_BILLING_PROFILE_PORT, useClass: OrganizationBillingProfileAdapter },
        { provide: BILLING_COUNTRY_PORT, useClass: BillingCountryAdapter },
        { provide: TENANT_MEMBERSHIP_PORT, useClass: TenantMembershipAdapter },
      ],
    }),
  ],
  controllers: [PlanAccessInternalController, SubscriptionReadsInternalController, EsignBillingController, CcpInternalController, UsageInternalController],
  providers: [
    CcpDispatcher,
    { provide: APP_FILTER, useClass: AramoExceptionFilter },
    CommerceS2sRequestGuard,
    BillingTenantContext,
    BillingCountryAdapter,
    EsignOwnerActivationService,
    EsignBillingReconcileWorker,
    EsignBillingCommandWorker,
    SignUsageReportWorker,
    SignRenewalNoticeRecipients,
    SignRenewalNoticeWorker,
    // S4b (R-6) — the 3 platform-admin commercial workers: usage roll-up (CCP-D1), operational alert scanner
    // (CCP-D3) and the billing-products provider sync (CCP Billing Products BP-13). Each OFF unless its switch is 1.
    UsageRollupWorker,
    CommercialAlertScannerWorker,
    BillingSyncWorker,
    // S4d (RQ-1) — the role-sync retry worker (the 8th): ON unless CCP_ROLE_SYNC_ENABLED=0.
    RoleSyncWorker,
  ],
  exports: [CommerceS2sRequestGuard],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
