// @aramo/documents — canonical, workflow-neutral Documents domain (DOC-1a).
// Public surface grows per boundary.
export const DOCUMENTS_SCHEMA = 'documents' as const;

export { DocumentsModule } from './lib/documents.module.js';
// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 / R-7 (Phase 4a) — the template routes'
// module (registered by apps/documents-service only) and its own template audit store.
export { DocumentTemplatesModule } from './lib/documents-templates.module.js';
export {
  TemplateAuditRepository,
  type TemplateAuditEventInput,
  type TemplateAuditEventRow,
} from './lib/template-audit.repository.js';
export { DocumentsController, DocumentTypesController } from './lib/documents.controller.js';
export {
  DocumentTemplatesController,
  DocumentRequirementsController,
  DocumentPacketsController,
  templateErrorToHttp,
} from './lib/templates.controller.js';
// DOC-TEMPLATE-LIB-1 T-4 — Org Home template library (gallery, default preview, selection).
export {
  DocumentTemplateLibraryController,
  type TemplateLibraryItem,
  type TemplateLibraryDocumentType,
} from './lib/template-library.controller.js';

export {
  TEMPLATE_CAPABILITIES,
  type TemplateCapabilitiesPort,
  type TemplateBindingDescriptor,
  type TemplateSamplePreview,
} from './lib/template-capabilities.port.js';
export {
  TEMPLATE_TENANT_LOGO,
  type TemplateTenantLogoPort,
  type TenantLogoInfo,
  type CapturedTenantLogo,
  type TemplateLogoRef,
  // DOC-TEMPLATE-LIB-1 T-4 — tenant branding for the Org Home Aramo-default preview.
  TEMPLATE_TENANT_BRANDING,
  type TemplateTenantBrandingPort,
  type TenantBrandingView,
} from './lib/template-capabilities.port.js';
export {
  TEMPLATE_AUDIT,
  type TemplateAuditPort,
  type TemplateDraftDiscardedAudit,
  type TemplateGovernanceAudit,
  type TemplateGovernanceAction,
  type TemplatePlatformWithdrawalAudit,
  // TEMPLATE-PRODUCT-1 §3.3 — platform draft discard / never-published template delete.
  type TemplatePlatformDeletionAudit,
  type TemplatePlatformImportAudit,
  // TEMPLATE-SYNC-1 S-13 — a new version of an Aramo default was published.
  type TemplatePlatformPublishedAudit,
  // TEMPLATE-PRODUCT-1 §4.3 — Platform Admin document type changes.
  type TemplateDocumentTypeAudit,
} from './lib/template-audit.port.js';
// TEMPLATE-SYNC-1 S-3 — the one server rule for "a newer master is available".
export {
  templateMasterView,
  masterIsNewer,
  masterAvailable,
  TEMPLATE_SYNC_REFUSALS,
  type TemplateMasterView,
  type TemplateMasterWithdrawal,
  type TemplateMasterRow,
  type TemplateMasterInput,
  type TemplateSyncRefusal,
} from './lib/template-master.js';
// TEMPLATE-PRODUCT-1 §2.1 — template product tags = the entitlement capability keys.
export {
  TEMPLATE_PRODUCT_KEYS,
  isTemplateProductKey,
  // TEMPLATE-PRODUCT-1 §6.3 — tag enforcement by tenant entitlement.
  entitledTemplateProducts,
  visibleToTenant,
  type TemplateProductKey,
} from './lib/template-products.js';
// TEMPLATE-PRODUCT-1 §4 — document type classes / kinds, system-locked types, the
// Platform Admin document type repository.
export {
  DOCUMENT_TYPE_CLASSES,
  DOCUMENT_TYPE_TEMPLATE_KINDS,
  DOCUMENT_EXECUTION_MODES,
  SYSTEM_LOCKED_TYPE_IDS,
  SYSTEM_LOCKED_EDITABLE_FIELDS,
  RIGHT_TO_REPRESENT_TYPE_ID,
  OFFER_LETTER_TYPE_ID,
  isSystemLockedType,
  documentTypeKeyFromName,
  // TEMPLATE-PRODUCT-1 §5.1 — configurability from data.
  isConfiguredEditableType,
  type DocumentTypeTemplateConfig,
  type DocumentTypeTemplateConfigReader,
  type DocumentTypeClass,
  type DocumentTypeTemplateKind,
  type DocumentExecutionMode,
} from './lib/document-types.js';
export {
  PlatformDocumentTypesRepository,
  type PlatformDocumentTypeRow,
  type CreateSystemDocumentTypeInput,
  type UpdateSystemDocumentTypeInput,
} from './lib/document-types.repository.js';
export { PrismaService } from './lib/prisma/prisma.service.js';
export {
  DocumentsRepository,
  type CreateDocumentInput,
  type PrepareDocumentInput,
  type DocumentAssociationInput,
  type IdempotencyContext,
} from './lib/documents.repository.js';
export {
  TemplatesRepository,
  type CreateTemplateInput,
  type CreatePlatformTemplateInput,
  type CreateVersionInput,
  type AddFieldInput,
} from './lib/templates.repository.js';
// DOC-TEMPLATE-LIB-1 T-2 — the Aramo template variable catalog.
export {
  TemplateVariablesRepository,
  TEMPLATE_VARIABLE_DATA_TYPES,
  type TemplateVariableDataType,
  type TemplateVariableRow,
  type TemplateVariableCatalogReader,
  type CreateTemplateVariableInput,
  type UpdateTemplateVariableInput,
} from './lib/template-variables.repository.js';
export {
  TemplateResolutionService,
  type TemplateResolution,
  type TemplateResolutionSource,
  type ResolveTemplateInput,
} from './lib/template-resolution.service.js';
export {
  RequirementsRepository,
  type CreateRequirementInput,
  type RequirementVerdict,
} from './lib/requirements.repository.js';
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
  DocumentNotFoundError,
  DocumentIllegalTransitionError,
  DocumentIdempotencyConflictError,
  ExecutedArtifactHashMismatchError,
  DocumentStorageNotSupportedError,
  TemplateNotFoundError,
  TemplateVersionNotFoundError,
  TemplateVersionNotActiveError,
  TemplateImmutableError,
  // DOC-TEMPLATE-LIB-1 T-2 — the preview gate / one-DRAFT refusals (platform routes + tests).
  TemplatePreviewRequiredError,
  TemplateDraftAlreadyExistsError,
  TemplateVariableNotFoundError,
  TemplateVariableKeyConflictError,
  TemplateSelectionInvalidError,
  // DOC-TEMPLATE-LIB-1 T-6 — Aramo default withdrawal / one-live-default refusals.
  TemplatePlatformDefaultConflictError,
  type TemplatePlatformDefaultConflictReason,
  // TEMPLATE-PRODUCT-1 §2.6 — publishing a default with no product tag.
  TemplateProductRequiredError,
  // TEMPLATE-PRODUCT-1 §3.2 — deleting an Aramo default that was published or is referenced.
  TemplateInUseError,
  type TemplateInUseReason,
  // TEMPLATE-PRODUCT-1 §4.3 — Platform Admin document type management.
  DocumentTypeNotFoundError,
  DocumentTypeConflictError,
  type DocumentTypeConflictReason,
  DocumentRequirementNotFoundError,
  DocumentRequirementAlreadySatisfiedError,
} from './lib/domain/errors.js';
export {
  DOCUMENT_STORAGE_PORT,
  type DocumentStoragePort,
  type PutArtifactInput,
  type PutArtifactResult,
  type ReadAccess,
  type RetentionInput,
  type LegalHoldInput,
} from './lib/storage/document-storage.port.js';
// TEMPLATE-PRODUCT-1 §7 — fixed legal forms (platform PDF store, placed fields, tenant
// visibility, Sign use).
export {
  FIXED_FORM_SCHEMA_V1,
  FIXED_FORM_MAX_BYTES,
  FIXED_FORM_MIME,
  FIXED_FORM_FIELD_TYPES,
  FIXED_FORM_MAX_FIELDS,
  FIXED_FORM_MIN_FIELD_SIZE,
  PLATFORM_TEMPLATE_ASSET_PREFIX,
  emptyFixedFormContent,
  fixedFormIssues,
  fixedFormConditionIssues,
  fixedFormPdfOf,
  isFixedFormFieldType,
  type FixedFormContent,
  type FixedFormField,
  type FixedFormFieldType,
  type FixedFormIssue,
  type FixedFormPage,
  type FixedFormPdfRef,
  type FixedFormRole,
  type FixedFormSigning,
} from './lib/fixed-forms.js';
// TEMPLATE-FIELDS-1 — the rows of the fields placed inside editable template content.
export {
  INLINE_FIELD_TYPES,
  parseInlineFieldRows,
  inlineRowOf,
  sameInlineFieldSet,
  inlineRowColumns,
  type InlineFieldRowInput,
  type InlineFieldRowsParse,
  type StoredFieldRow,
} from './lib/inline-fields.js';
export { FixedFormsRepository, type FixedFormTypeRow, type PublishedFixedForm } from './lib/fixed-forms.repository.js';
