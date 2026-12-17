import { type DynamicModule, Global, Logger, Module } from '@nestjs/common';

import type { CommerceS2sCaller } from '../s2s/commerce-s2s.js';

import { EntitlementGuard } from './entitlement.guard.js';
import { COMMERCE_PLAN_ACCESS, CommercePlanAccessHttpClient } from './plan-access-contract.js';
import { TENANT_CAPABILITIES_READER } from './tenant-capabilities-reader.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) S2 — the plan-access wiring of every service except commerce-service.
//
//   - CommerceCallerModule.forRoot(caller) — @Global, registered ONCE at an app's composition root: the
//     service's commerce identity (COMMERCE_S2S_CALLER). Its key (COMMERCE_S2S_KEY_<CALLER>) signs every call.
//   - CommercePlanAccessModule — imported wherever EntitlementModule was (the guard's module scope): the
//     contract client (COMMERCE_PLAN_ACCESS), the guard's port (TENANT_CAPABILITIES_READER → the same client)
//     and EntitlementGuard. The caller is optional at construction so a module compiles without a root; a call
//     made without one fails closed (503 COMMERCE_SERVICE_UNAVAILABLE, reason not_configured).

export const COMMERCE_S2S_CALLER = Symbol.for('aramo.commerce.S2sCaller');

@Global()
@Module({})
export class CommerceCallerModule {
  static forRoot(caller: CommerceS2sCaller): DynamicModule {
    return {
      module: CommerceCallerModule,
      providers: [{ provide: COMMERCE_S2S_CALLER, useValue: caller }],
      exports: [COMMERCE_S2S_CALLER],
    };
  }
}

@Module({
  providers: [
    {
      provide: COMMERCE_PLAN_ACCESS,
      useFactory: (caller: CommerceS2sCaller | undefined) =>
        new CommercePlanAccessHttpClient({
          ...(caller === undefined ? {} : { caller }),
          onFailure: (reason) => new Logger('CommercePlanAccess').warn(`plan access unresolvable (fail closed): ${reason}`),
        }),
      inject: [{ token: COMMERCE_S2S_CALLER, optional: true }],
    },
    { provide: TENANT_CAPABILITIES_READER, useExisting: COMMERCE_PLAN_ACCESS },
    EntitlementGuard,
  ],
  exports: [COMMERCE_PLAN_ACCESS, TENANT_CAPABILITIES_READER, EntitlementGuard],
})
export class CommercePlanAccessModule {}
