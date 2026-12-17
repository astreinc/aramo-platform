import type { TestingModuleBuilder } from '@nestjs/testing';
import { InMemoryCommerceService, InMemoryOrgService, seededGrants } from '@aramo/common';
import { filterScopesForConsumer } from '@aramo/identity-contracts';
import { ORG_IDENTITY_DIRECTORY } from '@aramo/org-connections';
import { ORG_AUDIT_EVENT_WRITER, ORG_TENANT_STATUS_READER } from '@aramo/template-fill';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-8 / S7.
//
// The ONE ats-service test binding of org-service's contracts. ats-service reaches organization data
// only through org-service (signed HTTP clients in production): the read contracts
// (ORG_IDENTITY_DIRECTORY — users, tenants, memberships, roster, visibility, teams, me), the tenant
// status the write freeze reads (ORG_TENANT_STATUS_READER) and organization audit events
// (ORG_AUDIT_EVENT_WRITER, caller `ats`, the org-service allowlist applied). An AppModule spec has no
// org-service, so it binds all three to one shared contract fake (@aramo/common InMemoryOrgService) and
// seeds tenants, people, roles, management lines and teams on the fake; org-service's own specs cover
// the real identity rows (R-8).
//
// Each spec file gets its own default fake (`atsOrg()`): vitest isolates module state per spec file, so
// the write-freeze seed (ensureWriteFreezeTenant) and the AppModule binding share it without plumbing.

/**
 * A fake org-service applying the same consumer scope policy org-service does (`portalScopes`: the fixed
 * passwordless-portal scope set, for a spec that binds the fake's R-1 answer as its resolver).
 */
export function newAtsOrgFake(options: { portalScopes?: readonly string[] } = {}): InMemoryOrgService {
  return new InMemoryOrgService({ consumerScopes: filterScopesForConsumer, ...options });
}

let defaultOrg: InMemoryOrgService | undefined;

/** The spec file's default fake org-service (created on first use). */
export function atsOrg(): InMemoryOrgService {
  defaultOrg ??= newAtsOrgFake();
  return defaultOrg;
}

const commerceOf = new WeakMap<InMemoryOrgService, InMemoryCommerceService>();

/**
 * The spec's fake commerce-service over `org` (COMMERCE-OWNER-1 S7 R-14): plan reads answer from the org fake's
 * capability sets UNION the spec database's seeded entitlement rows (seededGrants, DV-S7-1), so a revoke on either
 * stops the capability on the next request (AC-3). Allowances and usage are the shared fake's.
 */
export function atsCommerce(org: InMemoryOrgService = atsOrg()): InMemoryCommerceService {
  let c = commerceOf.get(org);
  if (c === undefined) {
    c = new InMemoryCommerceService(org, undefined, seededGrants());
    commerceOf.set(org, c);
  }
  return c;
}

/** The commerce contract tokens ats-service binds (COMMERCE_PLAN_ACCESS, COMMERCE_ALLOWANCES, COMMERCE_USAGE). */
export const ATS_COMMERCE_PORTS = ['planAccess', 'allowances', 'usage'] as const;

/**
 * Binds ats-service's org-service contract tokens on an AppModule testing builder to `org`, and its commerce
 * contract tokens to the shared commerce fake over the same org (`commerce`, default atsCommerce(org)).
 */
export function withAtsOrgContractFake(
  builder: TestingModuleBuilder,
  org: InMemoryOrgService = atsOrg(),
  commerce: InMemoryCommerceService = atsCommerce(org),
): TestingModuleBuilder {
  let b = builder
    .overrideProvider(ORG_IDENTITY_DIRECTORY)
    .useValue(org.directory)
    .overrideProvider(ORG_TENANT_STATUS_READER)
    .useValue(org.tenantStatus)
    .overrideProvider(ORG_AUDIT_EVENT_WRITER)
    .useValue(org.audit('ats'));
  for (const binding of commerce.bindings(ATS_COMMERCE_PORTS)) b = b.overrideProvider(binding.provide).useValue(binding.useValue);
  return b;
}
