import 'reflect-metadata';
import { SELF_DECLARED_DEPS_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { COMMERCE_CCP_FAMILIES, COMMERCE_CCP_FAMILY_KEYS, CommerceCallerModule, type CommerceCcpFamily } from '@aramo/commerce-contracts';

import { CCP_PORT_BINDINGS, CommerceCcpModule } from '../app/platform/commerce-ccp.module.js';
import { PlatformCommercialApplyController } from '../app/platform/platform-commercial-apply.controller.js';
import { PlatformCommercialAuditController } from '../app/platform/platform-commercial-audit.controller.js';
import { PlatformCommercialBillingAdjustmentController } from '../app/platform/platform-commercial-billing-adjustment.controller.js';
import { PlatformCommercialBillingRegionsController } from '../app/platform/platform-commercial-billing-regions.controller.js';
import { PlatformCommercialBillingStatusController } from '../app/platform/platform-commercial-billing-status.controller.js';
import { PlatformCommercialBillingController } from '../app/platform/platform-commercial-billing.controller.js';
import { PlatformCommercialCatalogController } from '../app/platform/platform-commercial-catalog.controller.js';
import { PlatformCommercialChangeRequestController } from '../app/platform/platform-commercial-change-request.controller.js';
import { PlatformCommercialContractPaymentsController } from '../app/platform/platform-commercial-contract-payments.controller.js';
import { PlatformCommercialContractController } from '../app/platform/platform-commercial-contract.controller.js';
import { PlatformCommercialConversionController } from '../app/platform/platform-commercial-conversion.controller.js';
import { PlatformCommercialFinanceController } from '../app/platform/platform-commercial-finance.controller.js';
import { PlatformCommercialGovernanceController } from '../app/platform/platform-commercial-governance.controller.js';
import { PlatformCommercialObservabilityController } from '../app/platform/platform-commercial-observability.controller.js';
import { PlatformCommercialRefundReportController } from '../app/platform/platform-commercial-refund-report.controller.js';
import { PlatformCommercialRevenueController } from '../app/platform/platform-commercial-revenue.controller.js';
import { PlatformCommercialSubscriptionsController } from '../app/platform/platform-commercial-subscriptions.controller.js';
import { PlatformCommercialSupportExtensionController } from '../app/platform/platform-commercial-support-extension.controller.js';
import { PlatformCommercialUsageController } from '../app/platform/platform-commercial-usage.controller.js';

// COMMERCE-OWNER-1 (LOCKED) S4c / R-7, PO ruling RQ-2 — platform-admin's 19 CCP controllers call commerce-service: every
// constructor dependency is a console port token (none is a libs/subscription service), every family port is bound
// exactly once, and each bound port exposes exactly its family's allow-listed methods.

const CONTROLLERS = [
  PlatformCommercialApplyController,
  PlatformCommercialAuditController,
  PlatformCommercialBillingAdjustmentController,
  PlatformCommercialBillingRegionsController,
  PlatformCommercialBillingStatusController,
  PlatformCommercialBillingController,
  PlatformCommercialCatalogController,
  PlatformCommercialChangeRequestController,
  PlatformCommercialContractPaymentsController,
  PlatformCommercialContractController,
  PlatformCommercialConversionController,
  PlatformCommercialFinanceController,
  PlatformCommercialGovernanceController,
  PlatformCommercialObservabilityController,
  PlatformCommercialRefundReportController,
  PlatformCommercialRevenueController,
  PlatformCommercialSubscriptionsController,
  PlatformCommercialSupportExtensionController,
  PlatformCommercialUsageController,
];

describe('the CCP console ports', () => {
  it('bind every family port exactly once (26 ports over 19 families)', () => {
    expect(CCP_PORT_BINDINGS).toHaveLength(26);
    const bound = CCP_PORT_BINDINGS.map(([, f, p]) => `${f}:${p}`);
    expect(new Set(bound).size).toBe(26);
    const expected = COMMERCE_CCP_FAMILY_KEYS.flatMap((f) => Object.keys(COMMERCE_CCP_FAMILIES[f]).map((p) => `${f}:${p}`));
    expect(bound.sort()).toEqual(expected.sort());
  });

  it("the 19 controllers inject only console port tokens (every dependency is commerce-service's, never in-process)", () => {
    const tokens = new Set<unknown>(CCP_PORT_BINDINGS.map(([t]) => t));
    expect(CONTROLLERS).toHaveLength(19);
    let injected = 0;
    for (const c of CONTROLLERS) {
      const params = (Reflect.getMetadata('design:paramtypes', c) as unknown[] | undefined) ?? [];
      const declared = (Reflect.getMetadata(SELF_DECLARED_DEPS_METADATA, c) as Array<{ index: number; param: unknown }> | undefined) ?? [];
      expect(declared, c.name).toHaveLength(params.length);
      for (const d of declared) expect(tokens.has(d.param), `${c.name} #${d.index}`).toBe(true);
      injected += declared.length;
    }
    expect(injected).toBe(26);
  });

  it('the module resolves each port to its family client with exactly the allow-listed methods', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [CommerceCallerModule.forRoot('platform'), CommerceCcpModule] }).compile();
    for (const [token, family, port] of CCP_PORT_BINDINGS) {
      const p = moduleRef.get<Record<string, unknown>>(token);
      const methods = (COMMERCE_CCP_FAMILIES[family as CommerceCcpFamily] as Readonly<Record<string, readonly string[]>>)[port] ?? [];
      expect(Object.keys(p).sort(), `${family}.${port}`).toEqual([...methods].sort());
      for (const m of methods) expect(typeof p[m]).toBe('function');
    }
    await moduleRef.close();
  });
});
