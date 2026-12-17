import type { Provider } from '@nestjs/common';
import type { TestingModuleBuilder } from '@nestjs/testing';
import { EFFECTIVE_AUTHORIZATION_RESOLVER } from '@aramo/auth';
import { FakePrivacyStore, InMemoryCommerceService, InMemoryOrgService, fakeOrgPlatformCommands, fakeOrgPlatformConsole, fakeOrgPrivacyRequests, seededGrants, type OrgContractFakeOptions } from '@aramo/common';
import { filterScopesForConsumer } from '@aramo/identity-contracts';
import {
  ORG_IDENTITY_COMMANDS,
  ORG_IDENTITY_DIRECTORY,
  ORG_PLATFORM_COMMANDS,
  ORG_PLATFORM_CONSOLE,
  ORG_PRIVACY_REQUESTS,
} from '@aramo/org-connections';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-8 / S7 — the ONE platform-admin test binding of
// org-service's contracts. platform-admin reaches organization data only through org-service (signed HTTP clients
// in production, caller `platform`):
//   EFFECTIVE_AUTHORIZATION_RESOLVER  R-1 the platform token's effective scopes;
//   ORG_PLATFORM_CONSOLE              R-3 the operator-console reads (and, through it, COMMERCIAL_ORG_DIRECTORY);
//   ORG_PLATFORM_COMMANDS             R-4 tenant provisioning / lifecycle / domain / subdomain / user writes, and the
//                                     CCP platform-owner bootstrap;
//   ORG_IDENTITY_COMMANDS             R-4 roles/replace as caller `platform`;
//   ORG_PRIVACY_REQUESTS              D-8 the privacy-request queue, caller `platform`;
//   ORG_IDENTITY_DIRECTORY            the legal change-notice CLI's account-holder enumeration.
// A spec has no org-service, so it binds every one of them to ONE shared contract fake (@aramo/common
// InMemoryOrgService) and seeds tenants, operators and roles on the fake. org-service's own specs cover the real
// identity rows (R-8 owner coverage).

/** A fake org-service applying the same consumer scope policy org-service does. */
export function newPlatformOrgFake(opts: Pick<OrgContractFakeOptions, 'now'> = {}): InMemoryOrgService {
  return new InMemoryOrgService({ consumerScopes: filterScopesForConsumer, ...(opts.now === undefined ? {} : { now: opts.now }) });
}

export interface PlatformOrgFakeOptions {
  /**
   * Bind EFFECTIVE_AUTHORIZATION_RESOLVER to the fake's R-1 answer (RBAC from the seeded roles). Default true; a spec
   * that declares each token's scopes itself (ConfigurableAuthzResolver) passes false and binds its own resolver.
   */
  authorization?: boolean;
  /** The privacy store the `platform` privacy facade reads and writes (one per fake). */
  privacy?: FakePrivacyStore;
  /**
   * COMMERCE-OWNER-1 S7 (R-14) — platform-admin's commerce plan-access and accounts tokens: the shared commerce
   * contract fake over the same org (default: platformCommerce(org) — plan reads union the spec database's seeded
   * entitlement rows, DV-S7-1), or `false` for a spec that runs the real owner in-process (startCommerceOwner).
   */
  commerce?: InMemoryCommerceService | false;
}

const commerceOf = new WeakMap<InMemoryOrgService, InMemoryCommerceService>();

/** The spec's fake commerce-service over `org` (created on first use). */
export function platformCommerce(org: InMemoryOrgService): InMemoryCommerceService {
  let c = commerceOf.get(org);
  if (c === undefined) {
    c = new InMemoryCommerceService(org, undefined, seededGrants());
    commerceOf.set(org, c);
  }
  return c;
}

/** The commerce contract tokens platform-admin binds besides the console's CCP ports. */
export const PLATFORM_COMMERCE_PORTS = ['planAccess', 'accounts'] as const;

function bindings(org: InMemoryOrgService, opts: PlatformOrgFakeOptions): Array<{ provide: string | symbol; useValue: unknown }> {
  const out: Array<{ provide: string | symbol; useValue: unknown }> = [
    { provide: ORG_PLATFORM_CONSOLE, useValue: fakeOrgPlatformConsole(org) },
    { provide: ORG_PLATFORM_COMMANDS, useValue: fakeOrgPlatformCommands(org) },
    { provide: ORG_IDENTITY_COMMANDS, useValue: org.commands('platform') },
    { provide: ORG_PRIVACY_REQUESTS, useValue: fakeOrgPrivacyRequests(org, 'platform', opts.privacy ?? new FakePrivacyStore()) },
    { provide: ORG_IDENTITY_DIRECTORY, useValue: org.directory },
  ];
  if (opts.authorization !== false) out.push({ provide: EFFECTIVE_AUTHORIZATION_RESOLVER, useValue: org.authorization });
  if (opts.commerce !== false) out.push(...(opts.commerce ?? platformCommerce(org)).bindings(PLATFORM_COMMERCE_PORTS));
  return out;
}

/** The providers for a hand-built test module (PlatformController + its services without the AppModule). */
export function platformOrgFakeProviders(org: InMemoryOrgService, opts: PlatformOrgFakeOptions = {}): Provider[] {
  return bindings(org, opts);
}

/** Overrides platform-admin's org-service contract tokens on an AppModule testing builder with `org`. */
export function withPlatformOrgFake(builder: TestingModuleBuilder, org: InMemoryOrgService, opts: PlatformOrgFakeOptions = {}): TestingModuleBuilder {
  let b = builder;
  for (const { provide, useValue } of bindings(org, opts)) b = b.overrideProvider(provide).useValue(useValue);
  return b;
}

/**
 * The privacy-request record the `orgPrivacyFrom` doubles (@aramo/org-connections privacy-requests.testing.ts) answer
 * with: org-service's stored row shape, which its privacy commands map to OrgPrivacyRequestV1. A local structural type
 * (the row type itself is org-service's) for the privacy-console unit specs.
 */
export interface PrivacyRequestRowDouble {
  id: string;
  reference: string;
  product: string;
  request_type: string;
  subject_kind: string;
  channel: string;
  status: string;
  subject_user_id: string | null;
  subject_tenant_id: string | null;
  referred_tenant_id: string | null;
  contact_email_hash: string | null;
  contact_email_ciphertext: string | null;
  due_at: Date;
  assigned_operator_id: string | null;
  inventory: unknown;
  completion_evidence: unknown;
  outcome_code: string | null;
  outcome_text: string | null;
  identity_validated_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
