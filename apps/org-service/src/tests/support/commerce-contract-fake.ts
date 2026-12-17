import type { TestingModuleBuilder } from '@nestjs/testing';
import { InMemoryCommerceService, seededGrants } from '@aramo/common';

// TEST SUPPORT ONLY — COMMERCE-OWNER-1 (LOCKED bddec0fe) S7 / R-14.
//
// The ONE org-service test binding of commerce-service's contracts. org-service reaches plan access, seat limits,
// legal acceptances and billing regions only through commerce-service (signed HTTP clients in production). An
// AppModule spec has no commerce-service, so it binds the four tokens to the shared commerce contract fake
// (@aramo/common InMemoryCommerceService). Plan reads answer from the fake's own capability set UNION the spec
// database's seeded entitlement rows (seededGrants, DV-S7-1), so the existing fixtures keep their grants and a
// revoke on either stops the capability on the next request (AC-3).
//
// Each spec file gets its own default fake (`orgCommerce()`): vitest isolates module state per spec file.

/** The commerce contract tokens org-service binds. */
export const ORG_COMMERCE_PORTS = ['planAccess', 'seatLimits', 'legalAcceptances', 'billingRegions'] as const;

let defaultCommerce: InMemoryCommerceService | undefined;

/** The spec file's default fake commerce-service (created on first use). */
export function orgCommerce(): InMemoryCommerceService {
  defaultCommerce ??= new InMemoryCommerceService(null, undefined, seededGrants());
  return defaultCommerce;
}

/** Binds org-service's commerce contract tokens on an AppModule testing builder to `commerce`. */
export function withOrgCommerceFake(builder: TestingModuleBuilder, commerce: InMemoryCommerceService = orgCommerce()): TestingModuleBuilder {
  let b = builder;
  for (const binding of commerce.bindings(ORG_COMMERCE_PORTS)) b = b.overrideProvider(binding.provide).useValue(binding.useValue);
  return b;
}
