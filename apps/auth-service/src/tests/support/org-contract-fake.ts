import type { DynamicModule, Provider } from '@nestjs/common';
import { InMemoryOrgService, type OrgContractFakeOptions } from '@aramo/common';
import { EffectiveAuthorizationResolverModule, type EffectiveAuthorizationResolver } from '@aramo/auth';
import { PORTAL_SESSION_SCOPES } from '@aramo/auth-core';
import { filterScopesForConsumer, requiredCapabilityForConsumer } from '@aramo/identity-contracts';
import { ORG_SIGN_IN_DIRECTORY, type OrgSignInDirectory, type OrgSignInMintV1 } from '@aramo/org-connections';

import { AuthStorageSignInLinkStore, SIGN_IN_LINK_STORE } from '../../app/auth/sign-in-link-store.adapter.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-8 (S7).
//
// auth-service's ONE binding of the shared org contract fake (@aramo/common InMemoryOrgService) for its
// gated integration specs, in place of the identity schema, IdentityCoreModule and the in-process owner
// bindings. It binds exactly the org-service contracts auth-service consumes in production:
//   - EFFECTIVE_AUTHORIZATION_RESOLVER → org.authorization (R-1; the app-root @Global module, as AppModule;
//     the consumer scope policy is @aramo/identity-contracts filterScopesForConsumer and the portal consumer
//     resolves to PORTAL_SESSION_SCOPES, as org-service and the HTTP client do);
//   - ORG_SIGN_IN_DIRECTORY → org.signIn (R-2), with the mint read composed below;
//   - SIGN_IN_LINK_STORE → auth-service's OWN AuthStorageSignInLinkStore over auth_storage (R-5; the spec
//     applies the auth_storage migrations — it is auth-service's data, never faked).
// Seed organization facts with org.seedTenant / seedMember / defineRoles / grantCapability; revoke with
// revokeCapability / bumpAuthzVersion; assert on org.calls, org.auditEvents, org.auditOf(type).
//
// The mint read (fake gap, composed here over the fake's public state): org-service's mint gates EVERY
// consumer on its product capability (requiredCapabilityForConsumer: recruiter/ingestion → ats, sign → sign,
// org → core, …; unsupported → not_supported) BEFORE any scope read, and answers the raw role-scope union of
// the membership (site rule; a `sign` consumer adds its custom Sign role scopes) at the CURRENT authorization
// version — the consumer scope policy applies at resolve time, not at mint. The shared fake gates `sign` only
// and filters at mint.

export interface AuthOrgContractFake {
  org: InMemoryOrgService;
  /** org.signIn with the composed mint (what ORG_SIGN_IN_DIRECTORY is bound to). */
  signIn: OrgSignInDirectory;
  /** The app-root resolver binding (EFFECTIVE_AUTHORIZATION_RESOLVER → org.authorization). */
  imports: DynamicModule[];
  /** ORG_SIGN_IN_DIRECTORY + auth-service's own sign-in link store. */
  providers: Provider[];
}

export function authOrgContractFake(options: Pick<OrgContractFakeOptions, 'now'> = {}): AuthOrgContractFake {
  const org = new InMemoryOrgService({
    portalScopes: PORTAL_SESSION_SCOPES,
    consumerScopes: filterScopesForConsumer,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const signIn: OrgSignInDirectory = { ...org.signIn, mint: (q) => mint(org, q) };
  return {
    org,
    signIn,
    imports: [EffectiveAuthorizationResolverModule.forRoot(() => org.authorization as EffectiveAuthorizationResolver)],
    providers: [
      { provide: ORG_SIGN_IN_DIRECTORY, useValue: signIn },
      AuthStorageSignInLinkStore,
      { provide: SIGN_IN_LINK_STORE, useExisting: AuthStorageSignInLinkStore },
    ],
  };
}

async function mint(org: InMemoryOrgService, q: { tenant_id: string; user_id: string; consumer: string }): Promise<OrgSignInMintV1 | null> {
  org.calls.push({ port: 'signIn', method: 'mint', args: q });
  if (org.unavailable) throw new Error('org-service is not available (fake)');
  const memberships = org.memberships.filter((m) => m.tenant_id === q.tenant_id && m.user_id === q.user_id && m.is_active);
  if (memberships.length === 0) return null;
  const base = { tenant_id: q.tenant_id, user_id: q.user_id };
  const requirement = requiredCapabilityForConsumer(q.consumer);
  if (requirement.kind === 'unsupported') return { status: 'not_supported', ...base };
  if (requirement.kind === 'capability' && !(org.tenants.get(q.tenant_id)?.capabilities.has(requirement.capability) ?? false)) {
    return { status: 'not_entitled', ...base };
  }
  const site_id = memberships.find((m) => m.site_id !== null)?.site_id ?? null;
  let scopes = org.scopesOf(q.tenant_id, q.user_id, site_id ?? undefined);
  if (q.consumer === 'sign') {
    const custom = [...org.signCustomRoles.values()].filter((r) => r.tenant_id === q.tenant_id && r.members.has(q.user_id)).flatMap((r) => r.scope_keys);
    scopes = [...new Set([...scopes, ...custom])].sort();
  }
  return { status: 'ok', ...base, site_id, scopes, authz_version: org.authzVersion(q.tenant_id, q.user_id) };
}
