// @aramo/ats-documents — the ATS's own documents (Aramo-Documents-Service-Amendment-A3-Complete-
// Separation-v1_0-LOCKED A3-1): RTRs, offers, résumés and talent documents, executed copies,
// certificates, provider evidence, requirements and packets, in the ATS's own schema ats_documents.
// scope:ats. Never imports @aramo/documents (the template library); shared shapes come from the
// Prisma-free @aramo/documents-contracts.
export const ATS_DOCUMENTS_SCHEMA = 'ats_documents' as const;

export { AtsDocumentsModule } from './lib/ats-documents.module.js';
export { DocumentsController } from './lib/documents.controller.js';
export { DocumentRequirementsController, DocumentPacketsController } from './lib/document-requirements-packets.controller.js';
export { PrismaService } from './lib/prisma/prisma.service.js';
export {
  DocumentsRepository,
  type CreateDocumentInput,
  type PrepareDocumentInput,
  type DocumentAssociationInput,
  type IdempotencyContext,
  type EsignCopyStatus,
} from './lib/documents.repository.js';
export {
  RequirementsRepository,
  type CreateRequirementInput,
  type RequirementVerdict,
} from './lib/requirements.repository.js';
export { DocumentPacketsRepository } from './lib/packets.repository.js';
export {
  RenderService,
  type GenerateRevisionInput,
  type GenerateRevisionResult,
} from './lib/render.service.js';
export { DocumentIdempotencyService, type IdempotencyCheck } from './lib/idempotency.service.js';
export {
  DocumentExecutedWriteBackService,
  type StoreExecutedInput,
  type StoreExecutedResult,
  type StoreProviderExecutedInput,
  type StoreProviderExecutedResult,
} from './lib/executed-write-back.service.js';
export { RevisionSourceService } from './lib/revision-source.service.js';
export {
  DOCUMENT_TYPE_REF_READER,
  type DocumentTypeRef,
  type DocumentTypeRefReader,
} from './lib/document-type-ref.port.js';
export { DocumentTypeRefHttpClient, type DocumentTypeRefFetch } from './lib/document-type-ref.http-client.js';
export { RIGHT_TO_REPRESENT_DOCUMENT_TYPE, OFFER_LETTER_DOCUMENT_TYPE } from './lib/system-document-types.js';
export {
  DocumentNotFoundError,
  DocumentIllegalTransitionError,
  DocumentIdempotencyConflictError,
  ExecutedArtifactHashMismatchError,
  DocumentRequirementNotFoundError,
  DocumentRequirementAlreadySatisfiedError,
  DocumentPacketNotFoundError,
  DocumentTypeUnknownError,
} from './lib/domain/errors.js';
// The storage port the ATS document services depend on (one token, shared with documents-service).
export {
  DOCUMENT_STORAGE_PORT,
  type DocumentStoragePort,
  type PutArtifactInput,
  type PutArtifactResult,
  type ReadAccess,
  type RetentionInput,
  type LegalHoldInput,
} from '@aramo/documents-contracts';
