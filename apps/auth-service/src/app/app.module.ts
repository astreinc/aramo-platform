import { Logger, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { EffectiveAuthorizationResolverModule } from '@aramo/auth';
import { CommonModule, RequestIdMiddleware } from '@aramo/common';
import { PORTAL_SESSION_SCOPES } from '@aramo/auth-core';
import { OrgEffectiveAuthorizationHttpClient } from '@aramo/org-connections';

import { AuthServiceModule } from './auth/auth.module.js';

@Module({
  imports: [
    CommonModule,
    // HF-AUTH-1 — @Global resolver binding so /session (auth.controller) can
    // resolve the compact cookie's effective scopes server-side (portal fixed
    // set, stale/fail-closed identical to the api guard).
    // Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — the compact-token authorization
    // resolver is org-service's authorization endpoint (signed aramo-org-s2s-v2 as `auth`, 1 s, no
    // caching, fail closed); the portal consumer resolves locally to the fixed portal scopes.
    EffectiveAuthorizationResolverModule.forRoot(
      () =>
        new OrgEffectiveAuthorizationHttpClient({
          caller: 'auth',
          portalScopes: PORTAL_SESSION_SCOPES,
          onFailure: (reason) => new Logger('OrgEffectiveAuthorization').warn(`authorization unresolvable: ${reason}`),
        }),
    ),
    AuthServiceModule,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
