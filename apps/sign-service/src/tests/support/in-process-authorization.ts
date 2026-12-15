import { withInProcessEffectiveAuthorization, type InProcessAuthorizationOverridable } from '@aramo/identity';

import { SIGN_CURRENT_AUTHORIZATION } from '../../app/integrations/user-grant-token.service.js';

// D-7(b) (LOCKED) S1 — sign-service's resolver-override harness (interim; the S7 shared contract fake
// replaces it). sign-service resolves authorization through org-service's endpoint; a spec that boots the
// AppModule against a seeded identity database overrides both resolver bindings (the JwtAuthGuard port and
// the delegated-grant refresh's SIGN_CURRENT_AUTHORIZATION) with the in-process resolver org-service runs
// behind that endpoint. Sign config: no portal sessions.
export function withSignInProcessAuthorization<B extends InProcessAuthorizationOverridable<B>>(builder: B): B {
  return withInProcessEffectiveAuthorization(builder, { portalScopes: [], scopeCacheTtlSeconds: 300 }, [SIGN_CURRENT_AUTHORIZATION]);
}
