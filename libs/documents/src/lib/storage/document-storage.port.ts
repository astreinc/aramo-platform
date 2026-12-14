// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the DocumentStoragePort
// moved to @aramo/documents-contracts (shared by documents-service and the ATS); re-exported unchanged.
export {
  DOCUMENT_STORAGE_PORT,
  type DocumentStoragePort,
  type PutArtifactInput,
  type PutArtifactResult,
  type ReadAccess,
  type RetentionInput,
  type LegalHoldInput,
} from '@aramo/documents-contracts';
