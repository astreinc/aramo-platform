// @aramo/documents-runtime — Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a).
//
// The template engine pieces that left apps/ats-service/src/rtr/ (and the documents storage
// adapter + the aramo-sign-s2s-v1 guard) and that BOTH services run in Phase 4a:
//   - documents-service — templates, Template Studio, fixed forms, the Aramo Sign template render;
//   - ats-service — the RTR request / compose path, which still resolves, letterheads and binds a
//     template IN-PROCESS until the R-4 render call (`POST /internal/documents/render`) replaces it
//     (a listed Phase 4a divergence; 4b / 4c move the RTR document data and signing).
// Moved unchanged. Capabilities, branding, the template audit and the @Global
// TemplateCapabilitiesModule are NOT here: they live in apps/documents-service only.
export {
  RtrTemplateResolverService,
  type ResolvedRtrTemplate,
} from './lib/rtr-template-resolver.service.js';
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
  type OrganizationNameSources,
} from './lib/template-content-binder.js';
export { AramoS3DocumentStorageAdapter } from './lib/aramo-s3-document-storage.adapter.js';
export {
  EsignServiceRequestGuard,
  ESIGN_S2S_LOG_MODE_MAX_MS,
  resolveEsignS2sMode,
  type EsignS2sMode,
} from './lib/esign-service-request.guard.js';
