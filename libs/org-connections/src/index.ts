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
