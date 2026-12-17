import { Logger, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { AuthModule, PORTAL_SESSION_SCOPES, EffectiveAuthorizationResolverModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { AramoExceptionFilter, CommonModule, RequestIdMiddleware } from '@aramo/common';
import { CommerceCallerModule, CommercePlanAccessModule } from '@aramo/commerce-contracts';
import { DocumentTemplatesModule } from '@aramo/documents';
import { ORG_TENANT_STATUS_READER, type OrgTenantStatusHttpClient } from '@aramo/documents-runtime';
import { TenantWriteFreezeInterceptor } from '@aramo/identity-contracts';
import { OrgEffectiveAuthorizationHttpClient } from '@aramo/org-connections';
import { ObjectStorageModule } from '@aramo/object-storage';

import { ApprovedTemplateModule } from './approved-template/approved-template.module.js';
import { PlatformDocumentTemplatesModule } from './document-templates-platform/platform-document-templates.module.js';
import { DocumentsEsignTemplateStudioModule } from './documents/documents-esign-template-studio.module.js';
import { DocumentsEsignTemplatesModule } from './documents/documents-esign-templates.module.js';
import { FixedFormsModule } from './documents/fixed-forms.module.js';
import { TemplateCapabilitiesModule } from './template-engine/rtr-template-capabilities.module.js';

// Aramo-Documents-Service-Directive-v1_0-LOCKED — the documents service: templates and rendering
// only (DS-1). It never holds signed documents and never runs signing.
//
// Phase 4a (R-1 / R-2 / R-5 / R-7): the template routes moved here from ats-service,
// behaviour-identical — paths, shapes, guards, scopes and error codes unchanged:
//   - admin host: the Aramo default templates, the template variable catalog, the Platform Admin
//     document types and the Aramo fixed forms (PlatformDocumentTemplatesModule, FixedFormsModule);
//   - tenant host: /v1/document-types, the Org Home template library and selections, the tenant
//     templates (adopt / create / sync) (DocumentTemplatesModule) and the tenant fixed forms
//     (FixedFormsModule);
//   - private network only (aramo-sign-s2s-v1, no public location): the Aramo Sign template
//     library list, Template Studio and "Use as it is" (DocumentsEsignTemplatesModule,
//     DocumentsEsignTemplateStudioModule) — Amendment A2-6: the preview / render routes are removed;
//   - private network only (Amendment A1-2): the ONE approved-template contract every product uses
//     (ApprovedTemplateModule, aramo-documents-s2s-v1 for the ATS / aramo-sign-s2s-v1 for Sign;
//     Amendment A2-1 / A2-2: Sign's chosen template and the version's details, read-only).
// Amendment A1-3 / A1-4: tenant branding is read only through org-service's organization-branding
// contract (ORG_BRANDING_READER), never from identity tables.
// No other service registers these controllers (ats-service keeps /v1/documents*, requirements,
// packets, the revision source pull and every signing route until 4b / 4c).
//
// Global request behaviour copied from ats-service for these routes (each decided explicitly):
//   - AramoExceptionFilter (APP_FILTER) — ats-service gets it through ConsentModule; without it an
//     AramoError would surface as a 500 (the Phase 3a lesson);
//   - EffectiveAuthorizationResolverModule.forRoot — the @Global compact-token resolver (D-7(b) R-1:
//     org-service's authorization endpoint), so JwtAuthGuard hydrates AuthContext.scopes identically; AuthModule / AuthorizationModule /
//     CommercePlanAccessModule supply JwtAuthGuard, RolesGuard and EntitlementGuard;
//   - TenantWriteFreezeInterceptor (APP_INTERCEPTOR, first) — a SUSPENDED / CLOSED tenant's write
//     is refused 403 before the handler, exactly as in ats-service; Documents Amendment A3 (LOCKED)
//     A3-9 / D-8: the tenant lifecycle comes from org-service's tenant-status contract
//     (ORG_TENANT_STATUS_READER — OrgTenantStatusHttpClient, fail closed, provided by the @Global
//     TemplateCapabilitiesModule), never from the identity Tenant table;
//   - RequestIdMiddleware on every route;
//   - TemplateCapabilitiesModule (@Global) — TEMPLATE_CAPABILITIES / _AUDIT / _TENANT_LOGO /
//     _TENANT_BRANDING for the template controllers;
//   - NOT copied: VisibilityInterceptor, CompensationFieldMaskInterceptor and the talent / pipeline
//     enrichment and preset interceptors — they act only on ATS records (route-guarded to talent
//     and pipeline lists, or keyed by compensation / commercial / financial field names that no
//     template response carries), so they never changed a template response.
// main.ts carries the same trust-proxy hop, cookie parser, ValidationPipe options and the
// template body-parser limits.
@Module({
  imports: [
    CommonModule,
    // COMMERCE-OWNER-1 (LOCKED) S2 — this service's commerce identity: plan access is a signed commerce call
    // (aramo-commerce-s2s-v1, caller `documents`, COMMERCE_S2S_KEY_DOCUMENTS).
    CommerceCallerModule.forRoot('documents'),
    AuthModule,
    // Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — the compact-token authorization
    // resolver is org-service's authorization endpoint (signed aramo-org-s2s-v2 as `documents`, 1 s, no
    // caching, fail closed); the portal consumer resolves locally to the fixed portal scopes.
    EffectiveAuthorizationResolverModule.forRoot(
      () =>
        new OrgEffectiveAuthorizationHttpClient({
          caller: 'documents',
          portalScopes: PORTAL_SESSION_SCOPES,
          onFailure: (reason) => new Logger('OrgEffectiveAuthorization').warn(`authorization unresolvable: ${reason}`),
        }),
    ),
    AuthorizationModule,
    CommercePlanAccessModule,
    ObjectStorageModule,
    DocumentTemplatesModule,
    TemplateCapabilitiesModule,
    PlatformDocumentTemplatesModule,
    FixedFormsModule,
    DocumentsEsignTemplatesModule,
    DocumentsEsignTemplateStudioModule,
    ApprovedTemplateModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: AramoExceptionFilter },
    {
      provide: APP_INTERCEPTOR,
      useFactory: (tenantStatus: OrgTenantStatusHttpClient, reflector: Reflector) =>
        new TenantWriteFreezeInterceptor(tenantStatus, reflector),
      inject: [ORG_TENANT_STATUS_READER, Reflector],
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}
