// @aramo/documents-contracts — provider-neutral cross-service contracts for the
// Documents/E-Sign seam (DOC-3). No domain logic, no persistence — types + tokens.
export {
  SIGNATURE_PROVIDER_PORT,
  type SignatureProviderPort,
  type CreateEnvelopeRequest,
  type ProviderDocumentInput,
  type ProviderSignerInput,
  type ProviderFieldInput,
  type ProviderSignerSummary,
  type EnvelopeSummary,
  type EvidenceSummary,
  type TrustedTimestampEvidence,
  type SignatureActor,
  signatureActor,
} from './lib/signature-provider.port.js';
export {
  ESIGN_S2S_SCHEME,
  ESIGN_S2S_TIMESTAMP_HEADER,
  ESIGN_S2S_SIGNATURE_HEADER,
  ESIGN_S2S_TIMESTAMP_TOLERANCE_SEC,
  type EsignS2sVerifyReason,
  type EsignS2sVerifyResult,
  normalizeEsignS2sQuery,
  canonicalEsignS2sRequest,
  computeEsignS2sSignature,
  signEsignServiceRequest,
  verifyEsignServiceRequest,
} from './lib/esign-service-request-auth.js';
export {
  SIGN_TEMPLATE_LIBRARY_PATH,
  SIGN_TEMPLATE_BODY_DIGEST_PARAM,
  type SignTemplateVariableSource,
  type SignTemplateVariable,
  type SignTemplateSummary,
  type SignTemplateMaster,
  type SignTemplateListResponse,
  type SignTemplatePreviewResponse,
  type SignTemplateInlineField,
  type SignTemplateSignatureField,
  type SignTemplateSignatureFieldType,
  SIGN_TEMPLATE_SIGNATURE_FIELD_TYPES,
  type SignTemplateFieldDefinition,
  type SignTemplateRole,
  type SignTemplateRoleKind,
  type SignTemplateRoutingMode,
  type SignTemplateSigning,
  type SignTemplateKind,
  signTemplateBodyDigest,
} from './lib/sign-template-library.contract.js';
// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — the
// aramo-documents-s2s-v1 scheme and the ONE approved-template contract every product uses.
export {
  DOCUMENTS_S2S_SCHEME,
  DOCUMENTS_S2S_TIMESTAMP_HEADER,
  DOCUMENTS_S2S_SIGNATURE_HEADER,
  DOCUMENTS_S2S_TIMESTAMP_TOLERANCE_SEC,
  DOCUMENTS_S2S_SECRET_ENV,
  DOCUMENTS_S2S_BODY_DIGEST_PARAM,
  normalizeDocumentsS2sQuery,
  signDocumentsServiceRequest,
  verifyDocumentsServiceRequest,
  documentsS2sBodyDigest,
  type DocumentsS2sVerifyReason,
  type DocumentsS2sVerifyResult,
} from './lib/documents-s2s.js';
export {
  DOCUMENTS_APPROVED_TEMPLATE_PATH,
  DOCUMENTS_TEMPLATE_VERSIONS_PATH,
  buildApprovedTemplateRequest,
  buildTemplateVersionRequest,
  isApprovedTemplateResponseV1,
  isTemplateVersionProvenanceV1,
  isApprovedTemplateDetailsV1,
  type ApprovedTemplateKind,
  type ApprovedTemplateVariableClass,
  type ApprovedTemplateCatalogEntryV1,
  type ApprovedTemplateFieldV1,
  type ApprovedTemplateFixedFormV1,
  type ApprovedTemplateDetailsV1,
  type ApprovedTemplateProduct,
  type ApprovedTemplateSource,
  type ApprovedTemplateRequestV1,
  type ApprovedTemplateLetterheadV1,
  type ApprovedTemplateResponseV1,
  type TemplateVersionProvenanceV1,
  // A3-1 — the document-type read (id → key / name).
  DOCUMENTS_DOCUMENT_TYPES_PATH,
  buildDocumentTypeRequest,
  isDocumentTypeRefV1,
  type DocumentTypeRefV1,
} from './lib/approved-template.contract.js';
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-3 (D-9) — the
// inline field row shapes the shared fill-in code reads (moved from libs/documents, which re-exports
// them), so Aramo Sign never imports the `documents` Prisma library.
export { inlineRowOf, type InlineFieldRowInput, type StoredFieldRow } from './lib/inline-field-row.js';
// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the storage port and the
// two document errors both documents-service and the ATS use (moved from libs/documents, which
// re-exports them unchanged).
export {
  DOCUMENT_STORAGE_PORT,
  type DocumentStoragePort,
  type PutArtifactInput,
  type PutArtifactResult,
  type ReadAccess,
  type RetentionInput,
  type LegalHoldInput,
} from './lib/document-storage.port.js';
export { DocumentNotFoundError, DocumentStorageNotSupportedError } from './lib/document-errors.js';
// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-5 — the private ATS privacy
// read API (platform-admin → ats-service, aramo-ats-privacy-s2s-v1): legal holds on ATS documents.
export {
  ATS_PRIVACY_S2S_SCHEME,
  ATS_PRIVACY_S2S_TIMESTAMP_HEADER,
  ATS_PRIVACY_S2S_SIGNATURE_HEADER,
  ATS_PRIVACY_S2S_TIMESTAMP_TOLERANCE_SEC,
  ATS_PRIVACY_S2S_SECRET_ENV,
  ATS_DOCUMENT_LEGAL_HOLDS_PATH,
  signAtsPrivacyRequest,
  verifyAtsPrivacyRequest,
  buildAtsDocumentLegalHoldsRequest,
  isAtsDocumentLegalHoldsV1,
  type AtsPrivacyS2sVerifyReason,
  type AtsPrivacyS2sVerifyResult,
  type AtsDocumentLegalHoldsV1,
} from './lib/ats-privacy.contract.js';
