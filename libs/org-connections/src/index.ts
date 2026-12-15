// @aramo/org-connections — the organization layer's contracts other services use
// (Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4, M-4).
// Phase 3 Amendment A2-1 — aramo-org-s2s-v2: one key per caller, each route lists its callers.
export {
  ORG_S2S_SCHEME,
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_TOLERANCE_SEC,
  ORG_S2S_CALLERS,
  ORG_S2S_KEY_ENV,
  ORG_S2S_SERVICE_KEYS,
  isOrgS2sCaller,
  orgS2sKey,
  missingOrgS2sKeys,
  assertOrgS2sKeys,
  orgS2sRefusalStatus,
  normalizeOrgS2sQuery,
  signOrgServiceRequest,
  verifyOrgServiceRequest,
  type OrgS2sCaller,
  type OrgS2sProductCaller,
  type OrgS2sKeyHolder,
  type OrgS2sVerifyReason,
  type OrgS2sVerifyResult,
} from './lib/org-s2s.js';
export { ORG_S2S_ROUTE_CALLERS, orgS2sRouteCallers } from './lib/org-s2s-routes.js';
export {
  ATS_AUDIT_FINANCIALS_PATH,
  isAtsAuditFinancialsResponseV1,
  type AtsAuditFinancialsResponseV1,
} from './lib/audit-financials-contract.js';
export {
  ORG_MICROSOFT_READER_V1,
  ORG_MICROSOFT_TOKEN_PATH,
  ORG_MICROSOFT_CONNECTION_PATH,
  ORG_MICROSOFT_BASE_PATH,
  ORG_MICROSOFT_CALLBACK_PATH,
  ORG_INTEGRATIONS_SCOPE,
  ORG_MICROSOFT_ENABLED_ENV,
  SIGN_CLOUD_SHAREPOINT_FEATURE,
  type OrgMicrosoftConnectionStatusV1,
  type OrgSharePointSiteV1,
  type OrgMicrosoftConnectionV1,
  type OrgMicrosoftReaderV1,
  type OrgMicrosoftTokenRequestV1,
  type OrgMicrosoftTokenResponseV1,
  type OrgMicrosoftTokenRefusalV1,
  type OrgMicrosoftStatusResponseV1,
  type OrgMicrosoftConnectResponseV1,
  type OrgMicrosoftProductsRequestV1,
  type OrgMicrosoftAddSiteRequestV1,
  type OrgMicrosoftSiteSignInResponseV1,
  type OrgMicrosoftRemoveSiteResponseV1,
  type OrgMicrosoftDisconnectResponseV1,
} from './lib/microsoft-contract.js';
// Phase 3b (R-4) — the signed token request (body bound by body_sha256); Amendment A2-2 — the signed
// connection read. The org_integration Prisma client lives in @aramo/org-connections-store
// (org-service only): this index stays pure (no generated client), so the web panel and the Pact
// consumers can import it.
export {
  ORG_S2S_BODY_DIGEST_PARAM,
  orgS2sBodyDigest,
  buildOrgMicrosoftTokenRequest,
  isOrgMicrosoftTokenResponseV1,
  buildOrgMicrosoftConnectionRequest,
  isOrgMicrosoftConnectionV1,
} from './lib/microsoft-token-request.js';
// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 — the private
// organization-branding read (ATS and documents-service fill templates from it).
export {
  ORG_TENANT_BRANDING_PATH,
  buildOrgTenantBrandingRequest,
  isOrgTenantBrandingV1,
  type OrgTenantBrandingV1,
} from './lib/tenant-branding-contract.js';
// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-9 / D-8 — the user display name,
// tenant status and organization audit-event operations (same contract family, aramo-org-s2s-v2).
export {
  ORG_USER_DISPLAY_NAME_PATH,
  ORG_TENANT_STATUS_PATH,
  ORG_AUDIT_EVENTS_PATH,
  ORG_AUDIT_EVENT_TYPE_PREFIX,
  buildOrgUserDisplayNameRequest,
  buildOrgTenantStatusRequest,
  buildOrgAuditEventRequest,
  isOrgUserDisplayNameV1,
  isOrgTenantStatusV1,
  isOrgAuditEventResponseV1,
  orgAuditEventRequestProblem,
  type OrgUserDisplayNameV1,
  type OrgTenantStatusV1,
  type OrgAuditEventRequestV1,
  type OrgAuditEventResponseV1,
} from './lib/org-directory-contract.js';
// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — the one authorization endpoint and the
// EffectiveAuthorizationResolver every service except org-service binds (no caching, 1 s, fail closed).
export {
  ORG_EFFECTIVE_AUTHORIZATION_PATH,
  ORG_EFFECTIVE_AUTHORIZATION_TIMEOUT_MS,
  ORG_SERVICE_URL_ENV,
  DEFAULT_ORG_SERVICE_URL,
  ORG_AUTHORIZATION_CONSUMER_TYPES,
  ORG_AUTHORIZATION_ACTOR_KINDS,
  buildOrgEffectiveAuthorizationRequest,
  orgEffectiveAuthorizationRequestProblem,
  isOrgEffectiveAuthorizationResponseV1,
  OrgEffectiveAuthorizationHttpClient,
  type OrgAuthorizationConsumerType,
  type OrgAuthorizationActorKind,
  type OrgEffectiveAuthorizationRequestV1,
  type OrgEffectiveAuthorizationResponseV1,
  type OrgEffectiveAuthorizationInput,
  type OrgEffectiveAuthorizationFetch,
  type OrgEffectiveAuthorizationClientOptions,
} from './lib/effective-authorization-contract.js';
