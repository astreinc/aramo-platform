import { Module } from '@nestjs/common';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { EntitlementModule } from '@aramo/entitlement';

import { DocumentTypesController } from './documents.controller.js';
import { DocumentTemplatesController } from './templates.controller.js';
import { DocumentTemplateLibraryController } from './template-library.controller.js';
import { DocumentsRepository } from './documents.repository.js';
import { TemplatesRepository } from './templates.repository.js';
import { TemplateVariablesRepository } from './template-variables.repository.js';
import { PlatformDocumentTypesRepository } from './document-types.repository.js';
import { RequirementsRepository } from './requirements.repository.js';
import { TemplateAuditRepository } from './template-audit.repository.js';
import { DocumentIdempotencyService } from './idempotency.service.js';
import { PrismaService } from './prisma/prisma.service.js';

// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 / R-7 (Phase 4a) — the TEMPLATE routes of the
// Documents domain, registered by apps/documents-service ONLY (moved unchanged out of
// DocumentsModule, which ats-service keeps for /v1/documents, requirements and packets):
//   /v1/document-types        DocumentTypesController (R-7 names it a template prefix)
//   /v1/document-templates    DocumentTemplateLibraryController + DocumentTemplatesController
// Same guard-dependency modules as DocumentsModule (AuthModule → JwtAuthGuard, AuthorizationModule
// → RolesGuard, EntitlementModule → EntitlementGuard + the entitlement store E). The template ports
// (TEMPLATE_CAPABILITIES / _AUDIT / _TENANT_LOGO / _TENANT_BRANDING) come from documents-service's
// @Global TemplateCapabilitiesModule.
@Module({
  imports: [AuthModule, AuthorizationModule, EntitlementModule],
  controllers: [
    DocumentTypesController,
    // DOC-TEMPLATE-LIB-1 T-4 — BEFORE DocumentTemplatesController: its static paths
    // (library, selections) must be registered ahead of that controller's `:id` route.
    DocumentTemplateLibraryController,
    DocumentTemplatesController,
  ],
  providers: [
    PrismaService,
    DocumentIdempotencyService,
    DocumentsRepository,
    TemplatesRepository,
    RequirementsRepository,
    TemplateVariablesRepository,
    PlatformDocumentTypesRepository,
    // R-2 — documents-service's own template audit table.
    TemplateAuditRepository,
  ],
  exports: [
    DocumentsRepository,
    DocumentIdempotencyService,
    TemplatesRepository,
    RequirementsRepository,
    TemplateVariablesRepository,
    PlatformDocumentTypesRepository,
    TemplateAuditRepository,
  ],
})
export class DocumentTemplatesModule {}
