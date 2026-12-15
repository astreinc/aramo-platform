import { Global, Module, type DynamicModule } from '@nestjs/common';

import { EFFECTIVE_AUTHORIZATION_RESOLVER, type EffectiveAuthorizationResolver } from './effective-authorization-resolver.port.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — the app-root binding of the
// EFFECTIVE_AUTHORIZATION_RESOLVER port for a service that resolves authorization through org-service
// (ats-service, auth-service, documents-service, platform-admin, sign-service bind the
// @aramo/org-connections OrgEffectiveAuthorizationHttpClient here). @Global for the same reason as
// libs/identity's AuthorizationResolverModule (org-service keeps that in-process binding): every
// JwtAuthGuard instance and the auth-service /session controller inject the port. The factory keeps
// libs/auth free of any org-connections or identity edge.
@Global()
@Module({})
export class EffectiveAuthorizationResolverModule {
  static forRoot(factory: () => EffectiveAuthorizationResolver): DynamicModule {
    return {
      module: EffectiveAuthorizationResolverModule,
      providers: [{ provide: EFFECTIVE_AUTHORIZATION_RESOLVER, useFactory: factory }],
      exports: [EFFECTIVE_AUTHORIZATION_RESOLVER],
    };
  }
}
