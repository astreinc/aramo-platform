import { resolve } from 'node:path';

import type { TestingModuleBuilder } from '@nestjs/testing';
import { InMemoryCommerceService, InMemoryOrgService, seededGrants } from '@aramo/common';
import { ORG_AUDIT_EVENT_WRITER, ORG_BRANDING_READER, ORG_TENANT_STATUS_READER } from '@aramo/documents-runtime';
import { COMMERCE_PLAN_ACCESS } from '@aramo/commerce-contracts';
import { filterScopesForConsumer } from '@aramo/identity-contracts';
import { ORG_IDENTITY_DIRECTORY } from '@aramo/org-connections';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-8 / S7 — the ONE documents-service
// test binding of org-service's contracts. documents-service reaches organization data only through
// org-service (HTTP clients in production): the memberships read of the Sign Studio
// (ORG_IDENTITY_DIRECTORY), tenant branding (ORG_BRANDING_READER), the tenant status / write freeze
// (ORG_TENANT_STATUS_READER) and organization audit events (ORG_AUDIT_EVENT_WRITER, caller
// `documents`, the org-service allowlist applied). An AppModule spec has no org-service, so it binds
// all four to one shared contract fake (@aramo/common InMemoryOrgService) and seeds tenants, people
// and roles on the fake; org-service's own specs cover the real identity rows (R-8).

/**
 * The documents data migrations that create the Aramo RTR default and the legacy selections
 * (RTR-TEMPLATE-1 backfill 20261004120000, DOC-TEMPLATE-LIB-1 T-3 20261021140100, ORG-UX-1 T-A
 * 20261022130000) run only when the identity Tenant table EXISTS (they skip in a documents-only
 * container). A spec that needs that default applies this ONE migration (the table, no rows) before
 * the documents migrations; nothing in documents-service reads it at run time.
 */
export function documentsMigrationTenantGate(repoRoot: string): string {
  return resolve(repoRoot, 'libs/identity/prisma/migrations/20260512000000_init_identity_model/migration.sql');
}

/** A fake org-service applying the same consumer scope policy org-service does. */
export function newDocumentsOrgFake(): InMemoryOrgService {
  return new InMemoryOrgService({ consumerScopes: filterScopesForConsumer });
}

const commerceOf = new WeakMap<InMemoryOrgService, InMemoryCommerceService>();

/**
 * The spec's fake commerce-service over `org` (COMMERCE-OWNER-1 S7 R-14): plan reads answer from the org fake's
 * capability sets UNION the spec database's seeded entitlement rows (seededGrants, DV-S7-1).
 */
export function documentsCommerce(org: InMemoryOrgService): InMemoryCommerceService {
  let c = commerceOf.get(org);
  if (c === undefined) {
    c = new InMemoryCommerceService(org, undefined, seededGrants());
    commerceOf.set(org, c);
  }
  return c;
}

/**
 * Binds documents-service's org-service contract tokens on an AppModule testing builder to `org`, and its one
 * commerce contract token (COMMERCE_PLAN_ACCESS) to the shared commerce fake over the same org.
 */
export function withDocumentsOrgContractFake(
  builder: TestingModuleBuilder,
  org: InMemoryOrgService,
  commerce: InMemoryCommerceService = documentsCommerce(org),
): TestingModuleBuilder {
  return builder
    .overrideProvider(COMMERCE_PLAN_ACCESS)
    .useValue(commerce.planAccess)
    .overrideProvider(ORG_IDENTITY_DIRECTORY)
    .useValue(org.directory)
    .overrideProvider(ORG_BRANDING_READER)
    .useValue(org.branding)
    .overrideProvider(ORG_TENANT_STATUS_READER)
    .useValue(org.tenantStatus)
    .overrideProvider(ORG_AUDIT_EVENT_WRITER)
    .useValue(org.audit('documents'));
}
