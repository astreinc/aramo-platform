export { AuthModule } from './lib/auth.module.js';
export { JwtAuthGuard, assertTierTripwire, isPlatformRoutePath, rawAccessToken } from './lib/jwt-auth.guard.js';
// D-ORG-4 — consumer-isolated session cookie names (single naming authority).
export {
  LEGACY_ACCESS_COOKIE,
  LEGACY_REFRESH_COOKIE,
  LEGACY_PKCE_COOKIE,
  CONSUMER_HEADER,
  accessCookieName,
  refreshCookieName,
  pkceCookieName,
  allAccessCookieNames,
  allRefreshCookieNames,
  selectAccessCookie,
  type CookieSelection,
} from './lib/session-cookie-names.js';
export { AuthContext } from './lib/auth-context.decorator.js';
export {
  ACTOR_KINDS,
  CONSUMER_TYPES,
  NATIVE_CLIENT_KINDS,
  type NativeClientKind,
  PLATFORM_TENANT_SENTINEL_ID,
  type ActorKind,
  type AuthContext as AuthContextType,
  type ConsumerType,
} from './lib/auth-context.types.js';
// HF-AUTH-1 — the app-layer authorization-resolution port (bound at each app's
// composition root to an identity-backed, Redis-cached, fail-closed resolver).
export {
  EFFECTIVE_AUTHORIZATION_RESOLVER,
  type EffectiveAuthorizationInput,
  type EffectiveAuthorizationResolution,
  type EffectiveAuthorizationResolver,
} from './lib/effective-authorization-resolver.port.js';
// D-7(b) R-1 — the app-root binding for a service that resolves authorization through org-service.
export { EffectiveAuthorizationResolverModule } from './lib/effective-authorization-resolver.module.js';
// SIGNUP-PROVIDER-FIRST-1 (LOCKED) PF-1 / PF-2 — the Personal signup proof (issued by
// auth-service, verified by platform-admin at signup start).
export {
  SIGNUP_PROOF_ISSUER,
  SIGNUP_PROOF_AUDIENCE,
  SIGNUP_PROOF_TYP,
  SIGNUP_PROOF_TTL_SECONDS,
  SIGNUP_PROOF_IDPS,
  verifySignupProof,
  type SignupProof,
} from './lib/signup-proof.js';
// API-RENAME-1 (LOCKED) R-7 — the portal session's scope set (moved from @aramo/auth-core).
export { PORTAL_SESSION_SCOPES } from './lib/portal-session-scopes.js';
