import { Module } from '@nestjs/common';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { CommercePlanAccessModule } from '@aramo/commerce-contracts';

import { DocumentTypesController } from './documents.controller.js';
import { DocumentTemplatesController } from './templates.controller.js';
import { DocumentTemplateLibraryController } from './template-library.controller.js';
import { TemplatesRepository } from './templates.repository.js';
import { TemplateVariablesRepository } from './template-variables.repository.js';
import { PlatformDocumentTypesRepository } from './document-types.repository.js';
import { TemplateAuditRepository } from './template-audit.repository.js';
import { DocumentTypeCatalogRepository } from './document-type-catalog.repository.js';
import { PrismaService } from './prisma/prisma.service.js';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 / R-7 (Phase 4a) — the TEMPLATE routes of the
// Documents domain, registered by apps/documents-service ONLY (moved unchanged out of
// DocumentsModule; Amendment A3-1: /v1/documents, requirements and packets moved to
// libs/ats-documents AtsDocumentsModule):
//   /v1/document-types        DocumentTypesController (R-7 names it a template prefix)
//   /v1/document-templates    DocumentTemplateLibraryController + DocumentTemplatesController
// Same guard-dependency modules as DocumentsModule (AuthModule → JwtAuthGuard, AuthorizationModule
// → RolesGuard, CommercePlanAccessModule → EntitlementGuard + the entitlement store E). The template ports
// (TEMPLATE_CAPABILITIES / _AUDIT / _TENANT_LOGO / _TENANT_BRANDING) come from documents-service's
// @Global TemplateCapabilitiesModule.
@Module({
  imports: [AuthModule, AuthorizationModule, CommercePlanAccessModule],
  controllers: [
    DocumentTypesController,
    // DOC-TEMPLATE-LIB-1 T-4 — BEFORE DocumentTemplatesController: its static paths
    // (library, selections) must be registered ahead of that controller's `:id` route.
    DocumentTemplateLibraryController,
    DocumentTemplatesController,
  ],
  providers: [
    PrismaService,
    TemplatesRepository,
    TemplateVariablesRepository,
    PlatformDocumentTypesRepository,
    // A3-1 — /v1/document-types + the internal document-type read (the ATS repository moved out).
    DocumentTypeCatalogRepository,
    // R-2 — documents-service's own template audit table.
    TemplateAuditRepository,
  ],
  exports: [
    TemplatesRepository,
    TemplateVariablesRepository,
    PlatformDocumentTypesRepository,
    TemplateAuditRepository,
    DocumentTypeCatalogRepository,
  ],
})
export class DocumentTemplatesModule {}
