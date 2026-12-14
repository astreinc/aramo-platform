// @aramo/template-fill — Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED
// A2-3 (D-9). The shared, Prisma-free template fill-in code: every product fills its own templates
// with it (A1-1), and Aramo Sign's import closure never reaches the `documents` Prisma library
// (apps/sign-service/src/tests/a2-sign-import-closure.guard.spec.ts).
//   - the closed-catalog binding core and the organization-name rule (TemplateContentBinder);
//   - the supplied-values binding Aramo Sign uses (TemplateProvidedBindingService.bindProvided);
//   - the sample preview against a type's catalog (samplePreviewOf);
//   - the approved-template answer decode and content-contract parse;
//   - the organization-branding client (OrgBrandingHttpClient, A1-3);
//   - the Sign template fill-in (TemplateFill: preview and "Use", editable and fixed forms).
// Fixed-form stamping lives in @aramo/documents-rendering (stampFixedFormValues). Moved code is
// re-exported from @aramo/documents-runtime unchanged for its existing callers.
export {
  TemplateContentBinder,
  TEMPLATE_TOKEN_RE,
  organizationNameOf,
  organizationName,
  personalHandleName,
  type BindContentInput,
  type BoundRenderModel,
  type OrganizationNameSource,
  type TemplateBranding,
} from './lib/template-content-binder.js';
export {
  OrgBrandingHttpClient,
  ORG_BRANDING_READER,
  ORG_SERVICE_URL_ENV,
  DEFAULT_ORG_SERVICE_URL,
  memoizedBranding,
  type OrgBrandingReader,
  type OrgBrandingFetch,
} from './lib/org-branding.client.js';
// Documents Amendment A3 (LOCKED) A3-9 / D-8 — the user display name, tenant status and organization
// audit-event clients (org-service, aramo-org-s2s-v1).
export {
  OrgUserDisplayNameHttpClient,
  OrgTenantStatusHttpClient,
  OrgAuditEventHttpClient,
  ORG_USER_DISPLAY_NAME_READER,
  ORG_TENANT_STATUS_READER,
  ORG_AUDIT_EVENT_WRITER,
  type OrgUserDisplayNameReader,
  type OrgTenantStatusReader,
  type OrgAuditEventWriter,
  type OrgPostFetch,
} from './lib/org-directory.client.js';
export { parseTemplateContent, type ResolvedRtrTemplate } from './lib/template-content-parse.js';
export { approvedTemplateFromResponse } from './lib/approved-template.decode.js';
export { TemplateProvidedBindingService, organizationValuesOf } from './lib/provided-binding.js';
export {
  samplePreviewOf,
  validateContentAgainst,
  parseRtrContentV1,
  htmlInvalid,
  type SampleCatalog,
  type SampleCatalogBinding,
  type SamplePreview,
} from './lib/sample-preview.js';
export {
  TemplateFill,
  ORGANIZATION_KEYS,
  variableClassOf,
  approvedForFill,
  templateVariablesOf,
  fillListedVariables,
  editableTemplateKeys,
  fixedFormTemplateKeys,
  senderValuesOf,
  knownValuesOf,
  signatureFields,
  inlinePlacements,
  signingOf,
  signerCount,
  fieldDefinitionOf,
  fixedFormStampsOf,
  type ApprovedForFill,
  type FilledTemplateDocument,
  type TemplateFillDeps,
} from './lib/template-fill.js';
