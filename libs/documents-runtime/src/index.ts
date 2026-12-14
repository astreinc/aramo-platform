// @aramo/documents-runtime — Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a).
//
// The template engine pieces that left apps/ats-service/src/rtr/ (and the documents storage
// adapter + the aramo-sign-s2s-v1 guard):
//   - documents-service — templates, Template Studio, fixed forms and the approved-template contract
//     (ApprovedTemplateService; Amendment A2: read-only, Sign fills and renders its templates itself);
//   - ats-service — the shared fill-in core only (TemplateContentBinder, organizationNameOf): it gets
//     the approved template through the contract (approvedTemplateFromResponse) and the branding
//     through org-service (OrgBrandingHttpClient), and fills, renders and stores the RTR itself.
// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-1 — there is no render
// call: each product fills its own template with this shared code. A1-4 — the fill-in core holds no
// repository; template and branding are inputs. Capabilities, branding, the template audit and the
// @Global TemplateCapabilitiesModule are NOT here: they live in apps/documents-service only.
export {
  RtrTemplateResolverService,
  parseTemplateContent,
  type ResolvedRtrTemplate,
} from './lib/rtr-template-resolver.service.js';
export { ApprovedTemplateService, type ApprovedTemplateDeps, type ApprovedTemplateExtensionPort } from './lib/approved-template.service.js';
// Aramo-Documents-Service-Amendment-A2 A2-3 (D-9) — the fill-in core, the approved-template decode
// and the organization-branding client moved to the Prisma-free @aramo/template-fill (so Aramo Sign
// uses them without this library's `documents` imports); re-exported here unchanged.
export {
  approvedTemplateFromResponse,
  OrgBrandingHttpClient,
  ORG_BRANDING_READER,
  ORG_SERVICE_URL_ENV,
  DEFAULT_ORG_SERVICE_URL,
  memoizedBranding,
  type OrgBrandingReader,
  type OrgBrandingFetch,
  // Documents Amendment A3 (LOCKED) A3-9 — org-service's user display name, tenant status and audit-event clients.
  OrgUserDisplayNameHttpClient,
  OrgTenantStatusHttpClient,
  OrgAuditEventHttpClient,
  ORG_USER_DISPLAY_NAME_READER,
  ORG_TENANT_STATUS_READER,
  ORG_AUDIT_EVENT_WRITER,
  type OrgUserDisplayNameReader,
  type OrgTenantStatusReader,
  type OrgAuditEventWriter,
} from '@aramo/template-fill';
export {
  captureTenantLetterhead,
  previewTenantLetterhead,
  loadLetterhead,
  type LetterheadDeps,
} from './lib/rtr-template-letterhead.js';
export {
  RtrTemplateTenantLogoService,
  LOGO_MAX_BYTES,
  LOGO_FETCH_TIMEOUT_MS,
  sniffImageMime,
} from './lib/rtr-template-tenant-logo.service.js';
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
} from '@aramo/template-fill';
export { AramoS3DocumentStorageAdapter } from './lib/aramo-s3-document-storage.adapter.js';
export {
  EsignServiceRequestGuard,
  ESIGN_S2S_LOG_MODE_MAX_MS,
  resolveEsignS2sMode,
  type EsignS2sMode,
} from './lib/esign-service-request.guard.js';
