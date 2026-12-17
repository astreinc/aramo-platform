// libs/document-templates-web — the shared document-template UI (DOC-TEMPLATE-LIB-1 T-4,
// Implementation Directive v1.0 LOCKED §8.3). Moved out of apps/ats-web/src/settings/
// documents/: the safe HTML renderer (dt-html-render), the template UI kit (dt-ui), the
// block editor, the preview / approve / discard modals, the tenant template detail and the
// draft editor, and the /v1/document-templates client. Consumed by libs/org-admin-web (the
// Org Home "Document templates" section — the one tenant administration surface, ADR-0034
// D11) and apps/ats-web (the Send RTR modal renders the governed template with SafeDoc).
// Depends only on @aramo/fe-foundation (scope:shared) — no product lib.
export { SafeDoc, Letterhead, type LetterheadInfo } from './dt-html-render';
export {
  bindingMapFrom,
  emptyBindingMap,
  fmtDate,
  DocIcon,
  DocIconSmall,
  LockIcon,
  CheckIcon,
  PlusIcon,
  EyeIcon,
  type BindingMap,
} from './dt-ui';
export {
  PreviewModal,
  PreviewPaper,
  SampleValues,
  previewContentFrom,
  contentFromVersion,
  htmlOf,
  type PreviewContent,
} from './dt-modals';
export {
  DocTemplateRoutesProvider,
  useDocTemplateRoutes,
  ORG_DOC_TEMPLATE_ROUTES,
  type DocTemplateRoutes,
} from './dt-routes';
export {
  DOC_TEMPLATE_READ_SCOPE,
  DOC_TEMPLATE_MANAGE_SCOPE,
  DOC_TEMPLATE_AUTHOR_SCOPE,
  canAuthorTemplates,
  canApproveTemplates,
  canReadTemplates,
  adoptTemplate,
  RIGHT_TO_REPRESENT_TYPE_ID,
  RTR_HTML_SCHEMA_V1,
  RTR_HTML_SCHEMA_V2,
  RTR_GENERATED_SCHEMA_V1,
  listDocumentTemplates,
  getDocumentTemplate,
  listTemplateVersions,
  getTemplateVersion,
  fetchTemplateCatalog,
  activateTemplateVersion,
  previewTemplateVersion,
  versionLogoUrl,
  resolveUserNames,
  fetchTemplateLibrary,
  previewTemplateDefault,
  listTemplateSelections,
  setTemplateSelection,
  clearTemplateSelection,
  createOwnTemplate,
  createDraftFromActive,
  type DocumentTemplateView,
  type TemplateVersionView,
  type TemplateSamplePreview,
  type TemplateBinding,
  type TemplateCatalog,
  type TemplateStatus,
  type TemplateLibraryItem,
  type TemplateLibraryDraft,
  type TemplateLibraryView,
  type TemplateDocumentType,
  type TemplateDefaultPreview,
  type TemplateSelectionView,
  type TemplateOwnerScope,
} from './document-templates-api';
// PLATFORM-UX-1 F-9 (directive R-11) — the Template Studio codec (additive: built on the
// rtr-html-v1 contract and HTML_CODEC above; no existing export changes).
export {
  studioBlocksFromHtml,
  studioBlocksToHtml,
  // TEMPLATE-STUDIO-1 B-1 — the letterhead-preserving document codec (additive).
  STUDIO_LETTERHEAD_KIND,
  STUDIO_LETTERHEAD_HTML,
  isStudioLetterheadBlock,
  studioDocFromHtml,
  studioDocToHtml,
  studioContentBlocks,
  studioDocHasLetterhead,
  studioLetterheadState,
  type StudioLetterheadBlock,
  type StudioDocBlock,
  type StudioLetterheadState,
  isCanonicalStudioHtml,
  studioPlainText,
  studioReadableText,
  studioVariableKeys,
  isStudioValueEmpty,
  removeStudioVariable,
  appendStudioVariable,
  convertStudioValue,
  studioValueFromText,
  studioPreviewParts,
  makeStudioChip,
  renderStudioBlockDom,
  studioPasteNodes,
  createStudioCodec,
  serializeStudioBlockDom,
  studioActiveMarks,
  studioToggleMark,
  studioInsertAtRange,
  variableToken,
  type StudioBlock,
  type StudioBlockKind,
  type StudioCodec,
  type StudioChipState,
  type StudioChipInfo,
  type StudioChipResolver,
} from './studio-codec';
// TEMPLATE-STUDIO-1 S-0 (directive §2) — the ONE shared Template Studio (moved from
// apps/platform-web), its data-source adapter, the content codecs and the platform copy
// table (additive: no existing export changes).
export { TemplateStudio, type TemplateStudioProps, type StudioAccountSlot, type StudioHostActionState } from './studio/TemplateStudio';
export {
  DEFAULT_STUDIO_CONTENT_CODEC,
  LETTERHEAD_STUDIO_CONTENT_CODEC,
  STUDIO_HTML_CONTENT_VERSION,
  type TemplateStudioDataSource,
  type TemplateStudioContext,
  type TemplateStudioCopy,
  type StudioCapabilities,
  type StudioContentCodec,
  type StudioContentBody,
  type StudioInlineFieldsData,
  type StudioImportResult,
  type StudioImportSummary,
  type StudioImportWarning,
  type StudioCatalogData,
  type StudioCatalogVariable,
  type StudioAllowedBinding,
  type StudioSamplePreview,
  type StudioTemplate,
  type StudioTemplateInfo,
  type StudioVersion,
  type StudioVersionStatus,
  type StudioPropertiesPatch,
  type StudioCrumb,
} from './studio/data-source';
// TEMPLATE-FIELDS-1 — fields placed inside the text (the Studio model and its dialog).
export {
  inlineFieldChecks,
  inlineFieldChipResolver,
  inlineFieldFromRow,
  inlineFieldKeysOf,
  inlineFieldsToSave,
  nextInlineFieldKey,
  type StudioInlineField,
  type StudioInlineFieldRow,
  type StudioInlineFieldWire,
} from './studio/inline-fields';
export { InlineFieldDialog, type InlineFieldDialogProps } from './studio/InlineFieldDialog';
export { PLATFORM_STUDIO_COPY } from './studio/studio-copy';
// TEMPLATE-STUDIO-1 S-1 (directive §3) — the organization context: the tenant template
// data source, its copy table and the static Sections set (additive).
export {
  organizationStudioCopy,
  // TEMPLATE-PRODUCT-1 §5 — the organization copy naming any configured editable type.
  organizationCopyForDocumentType,
  organizationReadinessLabel,
  ORGANIZATION_APPROVE_CONSEQUENCE,
  ORGANIZATION_SCOPE_CARD,
  ORGANIZATION_VARIABLES_NOTE,
  type OrganizationStudioCopyOptions,
} from './studio/studio-copy';
export {
  organizationStudioDataSource,
  ORGANIZATION_STUDIO_SECTIONS,
  ORGANIZATION_STUDIO_API,
  type OrganizationStudioApi,
  type OrganizationStudioSourceOptions,
} from './studio/organization-source';
export { LETTERHEAD_SAVE_BLOCKED } from './studio/TemplateStudio';
export type { StudioSection, StudioLetterheadApi } from './studio/data-source';
// Amendment M-A6 §3.2 / §3.8 — template signing roles (Roles tab, per-role signature blocks).
export {
  studioSigningOf,
  type StudioSigning,
  type StudioSigningRole,
  type StudioSigningRoleKind,
  type StudioRoutingMode,
} from './studio/data-source';
export { StudioRolesPanel, SignatureBlocksPreview, addRole, roleKeyFor, signerRolesOf } from './studio/StudioRolesPanel';
// TEMPLATES-UX-1 — the Studio's paginated sample-data preview, reused by the Organization
// side panels (Preview with sample data) without opening the Studio.
export { StudioPreview, orgNameOf, type PreviewSource, type StudioPreviewProps } from './studio/StudioPreview';
// TEMPLATE-STUDIO-1 S-2 (directive §4) — the Org gallery's read-only source (an Aramo default,
// current version only, Preview with the tenant's branding).
export {
  GALLERY_STUDIO_READ_ONLY,
  galleryContentFromSample,
  galleryDefaultOf,
  galleryStudioCopy,
  galleryStudioDataSource,
  type GallerySourceOptions,
} from './studio/gallery-source';
// TEMPLATE-PRODUCT-1 §2.2/§2.5 — template product tags: the one key → label map (ats → ATS,
// sign → Sign) and the multi-select dropdown every surface uses (additive).
export {
  TEMPLATE_PRODUCT_KEYS,
  TEMPLATE_PRODUCT_LABELS,
  isTemplateProductKey,
  templateProductLabel,
  templateProductsLine,
  orderedProducts,
  ProductTagsSelect,
  type ProductTagsSelectProps,
  type TemplateProductKey,
} from './template-products';
// TEMPLATE-PRODUCT-1 §7 — Aramo fixed legal forms: the Platform Studio's fixed-form mode, the
// tenant read-only preview and client, and the shared model (additive). The PDF geometry /
// rendering helpers are the separate subpath @aramo/document-templates-web/pdf.
export { FixedFormStudio, type FixedFormStudioDataSource, type FixedFormStudioProps, type FixedFormStudioTemplate } from './fixed-form/FixedFormStudio';
export { FixedFormCanvas, type FixedFormCanvasProps } from './fixed-form/FixedFormCanvas';
export { FixedFormPreview, type FixedFormPreviewProps } from './fixed-form/FixedFormPreview';
export {
  FIXED_FORM_SCHEMA_V1,
  FIXED_FORM_FIELD_TYPES,
  FIXED_FORM_MAX_BYTES,
  fixedFormFieldLabel,
  nextFieldKey,
  roleKeyFromLabel,
  base64ToBytes,
  bytesToBase64,
  type FixedFormContent,
  type FixedFormField,
  type FixedFormFieldType,
  type FixedFormFieldTypeSpec,
  type FixedFormIssue,
  type FixedFormPage,
  type FixedFormPdfRef,
  type FixedFormRole,
  type FixedFormSigning,
  type FixedFormVariable,
  type FixedFormVersionView,
  type FixedFormFieldImport,
  type FixedFormFieldSuggestions,
} from './fixed-form/fixed-form-model';
export {
  listFixedForms,
  getFixedForm,
  getFixedFormPdf,
  setFixedFormHidden,
  type TenantFixedForm,
  type TenantFixedFormDetail,
} from './fixed-form/fixed-forms-api';
// TEMPLATE-SYNC-1 (Directive v1.0 LOCKED) S-6 — the compare engine and view, exported for the
// "Compare with Aramo's new version" side (2-way only, no merge — R-7).
export { blockDiff, diffStats, wordDiff, type DiffBlock, type DiffRowModel, type DiffSeg, type DiffStats, type RowKind } from './studio/diff';
export { VersionDiff, type DiffSide, type VersionDiffProps } from './studio/VersionDiff';
export type { StudioSyncApi } from './studio/data-source';
// TEMPLATE-SYNC-1 S-3 / S-12 — the server's master flag, its words (one set for Org Home and Sign
// web), and the client calls for compare / start a draft / keep my version.
export {
  TEMPLATE_SYNC_COPY,
  templateMasterBadge,
  templatesWithNewerMaster,
  showsMasterNotice,
  type TemplateMaster,
  type TemplateMasterContent,
} from './template-sync';
export { getTemplateMasterContent, createDraftFromMaster, keepTemplateVersion } from './document-templates-api';
