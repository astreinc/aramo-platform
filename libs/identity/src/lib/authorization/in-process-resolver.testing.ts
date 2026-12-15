import { ModuleRef } from '@nestjs/core';
import {
  EFFECTIVE_AUTHORIZATION_RESOLVER,
  type EffectiveAuthorizationInput,
  type EffectiveAuthorizationResolution,
  type EffectiveAuthorizationResolver,
} from '@aramo/auth';

import { identityOwnerRef, type IdentityOwnerRef } from '../identity-owner-ref.testing.js';
import { AuthorizationVersionService } from '../authorization-version.service.js';
import { RoleService } from '../role.service.js';
import { TenantEntitlementReader } from '../tenant-entitlement-reader.service.js';

import { type AuthzResolverConfig, IdentityEffectiveAuthorizationResolver } from './identity-effective-authorization-resolver.js';
import { InMemoryScopeCache } from './in-memory-scope-cache.js';

// TEST SUPPORT ONLY — Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 / S1.
//
// The services other than org-service bind EFFECTIVE_AUTHORIZATION_RESOLVER to org-service's
// authorization endpoint (OrgEffectiveAuthorizationHttpClient). A spec that boots one of those AppModules
// against a seeded identity database, with no org-service to call, overrides the port with THIS: the
// same resolver org-service runs behind the endpoint, built lazily from the app graph's identity
// services (RoleService, AuthorizationVersionService, TenantEntitlementReader) with an in-memory scope
// cache. The answers are the endpoint's answers for the same rows. It also answers `resolveCurrent`
// (sign-service's delegated-grant refresh).
//
// Interim: the S7 shared contract fake (libs/common/src/lib/testing/, directive R-8) replaces this and
// the seeded identity tables these specs use.

class InProcessEffectiveAuthorizationResolver implements EffectiveAuthorizationResolver {
  private inner: IdentityEffectiveAuthorizationResolver | undefined;

  constructor(
    private readonly ref: IdentityOwnerRef,
    private readonly config: AuthzResolverConfig,
  ) {}

  private resolver(): IdentityEffectiveAuthorizationResolver {
    this.inner ??= new IdentityEffectiveAuthorizationResolver(
      this.ref.get(RoleService, { strict: false }),
      this.ref.get(AuthorizationVersionService, { strict: false }),
      new InMemoryScopeCache(),
      this.config,
      this.ref.get(TenantEntitlementReader, { strict: false }),
    );
    return this.inner;
  }

  resolve(input: EffectiveAuthorizationInput): Promise<EffectiveAuthorizationResolution> {
    return this.resolver().resolve(input);
  }

  async resolveCurrent(input: Omit<EffectiveAuthorizationInput, 'token_authz_version'>): Promise<EffectiveAuthorizationResolution> {
    let version: number;
    try {
      version = await this.ref
        .get(AuthorizationVersionService, { strict: false })
        .getCurrentVersion({ tenant_id: input.tenant_id, principal_id: input.principal_id });
    } catch {
      return { status: 'unresolvable' };
    }
    return this.resolver().resolve({ ...input, token_authz_version: version });
  }
}

/** The structural slice of @nestjs/testing's TestingModuleBuilder this helper uses. */
export interface InProcessAuthorizationOverridable<B> {
  overrideProvider(token: unknown): {
    useFactory(options: { factory: (...args: never[]) => unknown; inject?: unknown[] }): B;
  };
}

/**
 * TEST SUPPORT ONLY — overrides EFFECTIVE_AUTHORIZATION_RESOLVER (and any extra tokens, e.g. sign-service's
 * SIGN_CURRENT_AUTHORIZATION) with the in-process identity resolver.
 */
export function withInProcessEffectiveAuthorization<B extends InProcessAuthorizationOverridable<B>>(
  builder: B,
  config: AuthzResolverConfig,
  extraTokens: readonly unknown[] = [],
): B {
  let b = builder;
  for (const token of [EFFECTIVE_AUTHORIZATION_RESOLVER, ...extraTokens]) {
    b = b.overrideProvider(token).useFactory({
      factory: async (ref: ModuleRef) => new InProcessEffectiveAuthorizationResolver(await identityOwnerRef(ref), config),
      inject: [ModuleRef],
    });
  }
  return b;
}
