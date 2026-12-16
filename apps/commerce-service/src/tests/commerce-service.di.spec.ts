import 'reflect-metadata';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EntitlementGuard, TENANT_CAPABILITIES_READER } from '@aramo/commerce-contracts';
import { EntitlementRepository } from '@aramo/entitlement';
import { ORG_IDENTITY_COMMANDS, ORG_IDENTITY_DIRECTORY, OrgIdentityCommandsHttpClient, OrgIdentityDirectoryHttpClient, OrgPlatformConsoleHttpClient } from '@aramo/org-connections';
import {
  AllowanceService,
  BILLING_COUNTRY_PORT,
  BillingWebhookInboxService,
  COMMERCIAL_ORG_DIRECTORY,
  CommercialApplyService,
  type CommercialOrgDirectory,
  ORGANIZATION_BILLING_PROFILE_PORT,
  PLAN_ELIGIBILITY_PORT,
  SubscriptionLifecycleService,
  TENANT_MEMBERSHIP_PORT,
} from '@aramo/subscription';

import { AppModule } from '../app/app.module.js';
import { CcpDispatcher } from '../app/ccp/ccp-dispatcher.js';
import { CcpInternalController } from '../app/ccp/ccp-internal.controller.js';
import { COMMERCE_PLATFORM_CONSOLE_READS } from '../app/org/commerce-org-directory.module.js';
import { PlanAccessInternalController } from '../app/plan-access/plan-access-internal.controller.js';
import { CommerceS2sRequestGuard } from '../app/s2s/commerce-s2s-request.guard.js';
import { BillingSyncWorker } from '../app/ccp-workers/billing-sync-worker.service.js';
import { CommercialAlertScannerWorker } from '../app/ccp-workers/commercial-alert-scanner.service.js';
import { UsageRollupWorker } from '../app/ccp-workers/usage-rollup-worker.service.js';
import { AtsPlanEligibilityAdapter } from '../app/sign-billing/ats-plan-eligibility.adapter.js';
import { BillingCountryAdapter } from '../app/sign-billing/billing-country.adapter.js';
import { EsignBillingCommandWorker } from '../app/sign-billing/esign-billing-command.worker.js';
import { EsignBillingController } from '../app/sign-billing/esign-billing.controller.js';
import { EsignBillingReconcileWorker } from '../app/sign-billing/esign-billing-reconcile.worker.js';
import { OrganizationBillingProfileAdapter } from '../app/sign-billing/organization-billing-profile.adapter.js';
import { SignRenewalNoticeWorker } from '../app/sign-billing/sign-renewal-notice.worker.js';
import { SignUsageReportWorker } from '../app/sign-billing/sign-usage-report.worker.js';
import { TenantMembershipAdapter } from '../app/sign-billing/tenant-membership.adapter.js';
import { SubscriptionReadsInternalController } from '../app/subscription-reads/subscription-reads-internal.controller.js';
import { UsageInternalController } from '../app/usage/usage-internal.controller.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S1 — the commerce-service composition root resolves: the plan-access
// repository behind TENANT_CAPABILITIES_READER, the subscription runtime (SubscriptionModule.forRoot) and the
// signed-request guard. Compiles the REAL AppModule (DI only — no createNestApplication, no init, no
// $connect). S2 registers the plan-access controller, S3 the subscription reads, S4a the Sign billing controller and
// its 4 workers (R-6) with the billing ports and the org contracts signed as `commerce`, S4c the platform console
// contracts (19 routes on one controller) with the CCP organization directory reads.

type Graph = { container: { getModules(): Map<unknown, unknown> } };

function controllerCount(graph: Graph): number {
  let n = 0;
  for (const mod of graph.container.getModules().values()) n += (mod as { controllers: Map<unknown, unknown> }).controllers.size;
  return n;
}

describe('commerce-service AppModule', () => {
  let moduleRef: TestingModule;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it('plan access: the reader port is the entitlement repository, and the guard resolves', () => {
    expect(moduleRef.get(TENANT_CAPABILITIES_READER, { strict: false })).toBeInstanceOf(EntitlementRepository);
    expect(moduleRef.get(EntitlementGuard, { strict: false })).toBeInstanceOf(EntitlementGuard);
  });

  it('the subscription runtime is wired here (SubscriptionModule.forRoot)', () => {
    for (const t of [AllowanceService, SubscriptionLifecycleService, CommercialApplyService, BillingWebhookInboxService]) {
      expect(moduleRef.get(t, { strict: false })).toBeInstanceOf(t);
    }
  });

  it('the signed-request guard is provided', () => {
    expect(moduleRef.get(CommerceS2sRequestGuard)).toBeInstanceOf(CommerceS2sRequestGuard);
  });

  it('S4c + S5 registers exactly the plan-access, subscription-read, Sign billing, platform console and usage controllers', () => {
    expect(controllerCount(moduleRef as unknown as Graph)).toBe(5);
    expect(moduleRef.get(UsageInternalController, { strict: false })).toBeInstanceOf(UsageInternalController);
    expect(moduleRef.get(CcpInternalController, { strict: false })).toBeInstanceOf(CcpInternalController);
    expect(moduleRef.get(CcpDispatcher, { strict: false })).toBeInstanceOf(CcpDispatcher);
    expect(moduleRef.get(PlanAccessInternalController, { strict: false })).toBeInstanceOf(PlanAccessInternalController);
    expect(moduleRef.get(SubscriptionReadsInternalController, { strict: false })).toBeInstanceOf(SubscriptionReadsInternalController);
    expect(moduleRef.get(EsignBillingController, { strict: false })).toBeInstanceOf(EsignBillingController);
  });

  it('S4a / S4b — the 7 workers, the billing ports and the org contracts (caller commerce) resolve', () => {
    // S4b — + the 3 commercial workers moved from platform-admin: all 7 workers (R-6) run here.
    for (const t of [EsignBillingReconcileWorker, EsignBillingCommandWorker, SignUsageReportWorker, SignRenewalNoticeWorker, UsageRollupWorker, CommercialAlertScannerWorker, BillingSyncWorker]) {
      expect(moduleRef.get(t, { strict: false })).toBeInstanceOf(t);
    }
    expect(moduleRef.get(PLAN_ELIGIBILITY_PORT, { strict: false })).toBeInstanceOf(AtsPlanEligibilityAdapter);
    expect(moduleRef.get(ORGANIZATION_BILLING_PROFILE_PORT, { strict: false })).toBeInstanceOf(OrganizationBillingProfileAdapter);
    expect(moduleRef.get(BILLING_COUNTRY_PORT, { strict: false })).toBeInstanceOf(BillingCountryAdapter);
    expect(moduleRef.get(TENANT_MEMBERSHIP_PORT, { strict: false })).toBeInstanceOf(TenantMembershipAdapter);
    expect(moduleRef.get(ORG_IDENTITY_DIRECTORY, { strict: false })).toBeInstanceOf(OrgIdentityDirectoryHttpClient);
    expect(moduleRef.get(ORG_IDENTITY_COMMANDS, { strict: false })).toBeInstanceOf(OrgIdentityCommandsHttpClient);
  });

  it('S4c — the CCP organization directory serves users, operators and the platform-role reads (platform console, caller commerce)', () => {
    expect(moduleRef.get(COMMERCE_PLATFORM_CONSOLE_READS, { strict: false })).toBeInstanceOf(OrgPlatformConsoleHttpClient);
    const dir = moduleRef.get<CommercialOrgDirectory>(COMMERCIAL_ORG_DIRECTORY, { strict: false });
    expect(typeof dir.users).toBe('function');
    expect(typeof dir.operators).toBe('function');
    expect(dir.platformRoles).toBeDefined();
  });
});
