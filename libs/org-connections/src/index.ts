// @aramo/org-connections — the organization layer's contracts other services use
// (Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4, M-4).
export {
  ORG_S2S_SCHEME,
  ORG_S2S_TIMESTAMP_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_TOLERANCE_SEC,
  ORG_S2S_SECRET_ENV,
  normalizeOrgS2sQuery,
  signOrgServiceRequest,
  verifyOrgServiceRequest,
  type OrgS2sVerifyReason,
  type OrgS2sVerifyResult,
} from './lib/org-s2s.js';
export {
  ATS_AUDIT_FINANCIALS_PATH,
  isAtsAuditFinancialsResponseV1,
  type AtsAuditFinancialsResponseV1,
} from './lib/audit-financials-contract.js';
export {
  ORG_MICROSOFT_READER_V1,
  ORG_MICROSOFT_TOKEN_PATH,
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
// Phase 3b (R-2, R-4) — the org_integration Prisma client, the in-process read port and the
// signed token request (body bound by body_sha256).
export { OrgIntegrationPrismaService } from './lib/prisma/org-integration-prisma.service.js';
export {
  OrgMicrosoftReaderV1Impl,
  ORG_MICROSOFT_CONNECTION_SELECT,
  toOrgMicrosoftConnectionV1,
  type OrgMicrosoftConnectionRow,
  type OrgMicrosoftReadClient,
} from './lib/org-microsoft-reader.js';
export { OrgMicrosoftReaderModule } from './lib/org-microsoft-reader.module.js';
export {
  ORG_S2S_BODY_DIGEST_PARAM,
  orgS2sBodyDigest,
  buildOrgMicrosoftTokenRequest,
  isOrgMicrosoftTokenResponseV1,
} from './lib/microsoft-token-request.js';
