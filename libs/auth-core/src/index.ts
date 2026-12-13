// Auth-Decoupling PR-5b (ADR-0021 §4) — libs/auth-core public surface. The
// portable identity core (scope:auth): ports (tokens + interfaces), the two
// orchestrators, the three controllers, crypto/resolver services, redirect +
// portal-login helpers, and DTOs. Classes + tokens only (R-P5b-1 — NO
// AuthCoreModule); the composition root (auth.module.ts) + the adapters stay in
// apps/auth-service and import these. The scope:auth wall governs this lib; its
// closure is @aramo/common, @aramo/auth, @aramo/auth-storage — all scope:shared.

export { AUDIT_SINK } from './lib/audit-sink.port.js';
export type { AuditRecord, AuditSink } from './lib/audit-sink.port.js';
export { AuthController } from './lib/auth.controller.js';
export { CognitoVerificationError, CognitoVerifierService } from './lib/cognito-verifier.service.js';
export type { CognitoIdTokenClaims, CognitoVerifyOptions, VerifiedCognitoIdToken } from './lib/cognito-verifier.service.js';
export { CookieVerifierService } from './lib/cookie-verifier.service.js';
export type { CookieJwtPayload } from './lib/cookie-verifier.service.js';
export { ELIGIBILITY_POLICY } from './lib/eligibility-policy.port.js';
export type { EligibilityPolicy } from './lib/eligibility-policy.port.js';
export { EMAIL_SENDER } from './lib/email-sender.port.js';
export type { EmailSenderInput, EmailSenderResult, EmailSender } from './lib/email-sender.port.js';
export { HostAuthProfileService } from './lib/host-auth-profile.service.js';
export type { HostAuthResolution } from './lib/host-auth-profile.service.js';
export { HostBaseResolver } from './lib/host-base-resolver.service.js';
export type { HostResolution } from './lib/host-base-resolver.service.js';
export {
  HOST_BINDING_MODE_ENV,
  ALLOW_UNBOUND_HOST_ENV,
  TENANT_ACCESS_DENIED_REASONS,
  readHostBindingMode,
  allowUnboundHost,
  evaluateHostBinding,
  evaluateSessionHostBinding,
  REFRESH_ELIGIBILITY_REASONS,
} from './lib/host-binding.js';
export type { HostBindingClass, HostBindingMode, HostBindingReason, HostBindingInput, HostBindingVerdict } from './lib/host-binding.js';
export { HOST_CONTEXT_DIRECTORY } from './lib/host-context-directory.port.js';
export type { HostContext, HostContextDirectory } from './lib/host-context-directory.port.js';
export { JwksController } from './lib/jwks.controller.js';
export { JwksService } from './lib/jwks.service.js';
export type { JwksKey, JwksDocument } from './lib/jwks.service.js';
export { ISSUER, ALG, ACCESS_TOKEN_TTL_SECONDS, JwtIssuerService, computeKid } from './lib/jwt-issuer.service.js';
export type { JwtIssuancePayload } from './lib/jwt-issuer.service.js';
export { PkceService } from './lib/pkce.service.js';
export type { PkcePair, PkceStatePayload } from './lib/pkce.service.js';
export { PortalAuthController } from './lib/portal-auth.controller.js';
export { PORTAL_IDENTITY_STORE } from './lib/portal-identity-store.port.js';
export type { PortalUser, PortalLoginToken, PortalIdentityStore } from './lib/portal-identity-store.port.js';
export { PortalLoginBudget } from './lib/portal-login-budget.js';
export { buildPortalLoginUrl, renderPortalLoginEmail } from './lib/portal-login-email.js';
export { PortalLoginService } from './lib/portal-login.service.js';
export type { PortalConsumeResult } from './lib/portal-login.service.js';
export { PRINCIPAL_DIRECTORY } from './lib/principal-directory.port.js';
export type { ResolveSessionInput, ResolveSessionResult, ResolveScopesInput, ResolveScopesResult, PrincipalDirectory } from './lib/principal-directory.port.js';
export { isDevPosture, parseHost, isDevHostname, deriveBaseFromHost, classifyHostByEnv, resolvePublicBaseUrl, deriveRedirectUri, derivePostLoginRedirect, deriveSignoutRedirect, defaultPostLoginPath, sanitizeReturnTo, CONSUMER_APP_BASE } from './lib/redirect-uri.js';
export type { ParsedHost, EnvHostClass } from './lib/redirect-uri.js';
export { RefreshOrchestratorService, runRefreshReuseCascade, readRefreshGraceSeconds } from './lib/refresh-orchestrator.service.js';
export type { RefreshInput, RefreshResult } from './lib/refresh-orchestrator.service.js';
export { SessionOrchestratorService } from './lib/session-orchestrator.service.js';
// API-RENAME-1 (LOCKED) R-7 — moved to @aramo/auth; re-exported so auth-service is unchanged.
export { PORTAL_SESSION_SCOPES } from '@aramo/auth';
export type { CallbackInput, CallbackResult } from './lib/session-orchestrator.service.js';
export type { SessionResponseDto } from './lib/dto/session-response.dto.js';
// AUTH-SIGNIN-1 Amendment M-A1 — native authentication consumer (Aramo Sign mobile).
export {
  NATIVE_CALLBACK_FALLBACK_PAGE,
  NATIVE_SIGNED_OUT_PAGE,
  NativeAuthController,
  NativeAuthPagesController,
} from './lib/native-auth.controller.js';
export {
  NativeAuthService,
  NATIVE_CONSUMER,
  NATIVE_REFRESH_CONSUMER,
  DEFAULT_NATIVE_REDIRECT_URIS,
  readNativeClientId,
  readNativeRedirectUris,
  parseNativeTokenRequest,
  parseRefreshTokenBody,
  principalDenialError,
} from './lib/native-auth.service.js';
export type { NativeTokenRequest, NativeTokenResponse, NativeLinkResponse, NativeSessionItem, NativeCaller, NativeDeviceInput } from './lib/native-auth.service.js';
export { NATIVE_CODE_EXCHANGE, CognitoNativeCodeExchangeAdapter } from './lib/native-code-exchange.port.js';
export type { NativeCodeExchange, NativeCodeExchangeInput, NativeCodeExchangeResult } from './lib/native-code-exchange.port.js';
// Apple Go-Live Amendment A1 (LOCKED) — proven account linking (pending links,
// email-code proof, signed-in linking, sign-in methods). The port is bound to the
// identity-backed adapter in apps/auth-service.
export { ACCOUNT_LINK_DIRECTORY } from './lib/account-link-directory.port.js';
export type {
  AccountLinkDirectory,
  AccountLinkIdentity,
  AccountLinkAttachResult,
  AccountLinkVerifyResult,
  AccountLinkMethod,
  AccountLinkRemoveResult,
  AccountLinkProof,
} from './lib/account-link-directory.port.js';
export {
  AccountLinkService,
  LinkEmailBudget,
  PENDING_LINK_DENIALS,
  LINKABLE_IDPS,
  isLinkHandle,
} from './lib/account-link.service.js';
export type { PendingLinkOffer, VerifiedIdentityForLink } from './lib/account-link.service.js';
export { AccountLinkController } from './lib/account-link.controller.js';
export { providerLabel, renderLinkCodeEmail, renderSignInMethodNoticeEmail } from './lib/account-link-email.js';
export { mapIdpHint, mapPinnedIdpHint, encodeSignupHandoff, LOGIN_OPTION_PROVIDERS } from './lib/auth.controller.js';
export { idpOfCognitoProviderName } from './lib/cognito-verifier.service.js';
