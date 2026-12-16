import 'reflect-metadata';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EntitlementGuard, TENANT_CAPABILITIES_READER } from '@aramo/commerce-contracts';
import { EntitlementRepository } from '@aramo/entitlement';
import { AllowanceService, BillingWebhookInboxService, CommercialApplyService, SubscriptionLifecycleService } from '@aramo/subscription';

import { AppModule } from '../app/app.module.js';
import { PlanAccessInternalController } from '../app/plan-access/plan-access-internal.controller.js';
import { CommerceS2sRequestGuard } from '../app/s2s/commerce-s2s-request.guard.js';
import { SubscriptionReadsInternalController } from '../app/subscription-reads/subscription-reads-internal.controller.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S1 — the commerce-service composition root resolves: the plan-access
// repository behind TENANT_CAPABILITIES_READER, the subscription runtime (SubscriptionModule.forRoot) and the
// signed-request guard. Compiles the REAL AppModule (DI only — no createNestApplication, no init, no
// $connect). S2 registers the plan-access controller, S3 the subscription reads; the other contracts of §3 land in S4–S5.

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

  it('S3 registers exactly the plan-access and subscription-read controllers', () => {
    expect(controllerCount(moduleRef as unknown as Graph)).toBe(2);
    expect(moduleRef.get(PlanAccessInternalController, { strict: false })).toBeInstanceOf(PlanAccessInternalController);
    expect(moduleRef.get(SubscriptionReadsInternalController, { strict: false })).toBeInstanceOf(SubscriptionReadsInternalController);
  });
});
