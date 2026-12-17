import { Global, Logger, Module } from '@nestjs/common';

import type { CommerceS2sCaller } from '../s2s/commerce-s2s.js';
import { COMMERCE_S2S_CALLER } from '../plan-access/commerce-plan-access.module.js';
import { COMMERCE_USAGE, COMMERCE_USAGE_TIMEOUT_MS, CommerceUsageClient } from '../usage/usage-contract.js';

import {
  COMMERCE_ACCOUNTS,
  COMMERCE_ALLOWANCES,
  COMMERCE_BILLING_REGIONS,
  COMMERCE_CAPACITY,
  COMMERCE_FREE_PERSONAL,
  COMMERCE_LEGAL_ACCEPTANCES,
  COMMERCE_LEGAL_NOTICES,
  COMMERCE_SEAT_LIMITS,
  COMMERCE_TEMPLATE_PLANS,
  CommerceAccountsClient,
  CommerceAllowancesClient,
  CommerceBillingRegionsClient,
  CommerceCapacityClient,
  CommerceFreePersonalClient,
  CommerceLegalAcceptancesClient,
  CommerceLegalNoticesClient,
  CommerceSeatLimitsClient,
  CommerceTemplatePlansClient,
  CommerceTransport,
} from './subscription-contract.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S3 — the subscription read clients of every service except commerce-service,
// registered ONCE at an app's composition root (next to CommerceCallerModule.forRoot): @Global, so a gate injects
// its narrow port (COMMERCE_ACCOUNTS, COMMERCE_ALLOWANCES, …) wherever it lives. One signed transport per app,
// as the service's own commerce caller; a call made without a caller fails closed (not_configured).

export const COMMERCE_TRANSPORT = Symbol.for('aramo.commerce.Transport');

const client = <T>(token: symbol, Ctor: new (t: CommerceTransport) => T) => ({
  provide: token,
  useFactory: (t: CommerceTransport): T => new Ctor(t),
  inject: [COMMERCE_TRANSPORT],
});

const TOKENS = [
  COMMERCE_ACCOUNTS,
  COMMERCE_TEMPLATE_PLANS,
  COMMERCE_FREE_PERSONAL,
  COMMERCE_ALLOWANCES,
  COMMERCE_CAPACITY,
  COMMERCE_SEAT_LIMITS,
  COMMERCE_LEGAL_ACCEPTANCES,
  COMMERCE_LEGAL_NOTICES,
  COMMERCE_BILLING_REGIONS,
];

@Global()
@Module({
  providers: [
    {
      provide: COMMERCE_TRANSPORT,
      useFactory: (caller: CommerceS2sCaller | undefined) =>
        new CommerceTransport({
          ...(caller === undefined ? {} : { caller }),
          onFailure: (reason) => new Logger('CommerceSubscriptions').warn(`commerce call refused (fail closed): ${reason}`),
        }),
      inject: [{ token: COMMERCE_S2S_CALLER, optional: true }],
    },
    client(COMMERCE_ACCOUNTS, CommerceAccountsClient),
    client(COMMERCE_TEMPLATE_PLANS, CommerceTemplatePlansClient),
    client(COMMERCE_FREE_PERSONAL, CommerceFreePersonalClient),
    client(COMMERCE_ALLOWANCES, CommerceAllowancesClient),
    client(COMMERCE_CAPACITY, CommerceCapacityClient),
    client(COMMERCE_SEAT_LIMITS, CommerceSeatLimitsClient),
    client(COMMERCE_LEGAL_ACCEPTANCES, CommerceLegalAcceptancesClient),
    client(COMMERCE_LEGAL_NOTICES, CommerceLegalNoticesClient),
    client(COMMERCE_BILLING_REGIONS, CommerceBillingRegionsClient),
    // S5 / R-8 — the usage ingest + summary: its own transport (a batch is 10 s, not the 1 s per-request reads).
    {
      provide: COMMERCE_USAGE,
      useFactory: (caller: CommerceS2sCaller | undefined) =>
        new CommerceUsageClient(
          new CommerceTransport({
            ...(caller === undefined ? {} : { caller }),
            timeoutMs: COMMERCE_USAGE_TIMEOUT_MS,
            onFailure: (reason) => new Logger('CommerceUsage').warn(`commerce usage call failed (kept for retry): ${reason}`),
          }),
        ),
      inject: [{ token: COMMERCE_S2S_CALLER, optional: true }],
    },
  ],
  exports: [COMMERCE_TRANSPORT, ...TOKENS, COMMERCE_USAGE],
})
export class CommerceSubscriptionsModule {}
