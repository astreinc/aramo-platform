import { Module } from '@nestjs/common';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { EntitlementModule } from '@aramo/entitlement';

import { DocumentsController } from './documents.controller.js';
import { DocumentPacketsController, DocumentRequirementsController } from './templates.controller.js';
import { DocumentsRepository } from './documents.repository.js';
import { TemplatesRepository } from './templates.repository.js';
import { TemplateVariablesRepository } from './template-variables.repository.js';
import { PlatformDocumentTypesRepository } from './document-types.repository.js';
import { RequirementsRepository } from './requirements.repository.js';
import { DocumentIdempotencyService } from './idempotency.service.js';
import { PrismaService } from './prisma/prisma.service.js';

// DOC-1a — Documents domain module. Imports the guard-dependency modules
// (mirrors AttachmentModule): AuthModule → JwtAuthGuard, AuthorizationModule →
// RolesGuard, EntitlementModule → EntitlementGuard. All three are scope:shared,
// so a scope:boundary lib may depend on them. The storage-port binding
// (DOCUMENT_STORAGE_PORT -> AramoS3DocumentStorageAdapter) is provided at the
// apps/ats-service composition root, keeping this lib free of any object-storage / AWS
// dependency (scope:boundary neutrality).
//
// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 / R-7 (Phase 4a) — the TEMPLATE controllers
// (document types, the template library and the tenant templates) are no longer registered here:
// DocumentTemplatesModule (documents-templates.module.ts) registers them, and only
// apps/documents-service imports it. This module keeps the ATS document routes — /v1/documents,
// /v1/document-requirements and /v1/document-packets — which ats-service serves (R-7: /v1/documents*
// stays with the ATS; requirements and packets group the ATS's documents).
@Module({
  imports: [AuthModule, AuthorizationModule, EntitlementModule],
  controllers: [DocumentsController, DocumentRequirementsController, DocumentPacketsController],
  providers: [
    PrismaService,
    DocumentIdempotencyService,
    DocumentsRepository,
    TemplatesRepository,
    RequirementsRepository,
    // DOC-TEMPLATE-LIB-1 T-2 — the Aramo template variable catalog.
    TemplateVariablesRepository,
    // TEMPLATE-PRODUCT-1 §4.3 — Platform Admin document types (platform controller only).
    PlatformDocumentTypesRepository,
  ],
  exports: [
    DocumentsRepository,
    DocumentIdempotencyService,
    TemplatesRepository,
    RequirementsRepository,
    TemplateVariablesRepository,
    // TEMPLATE-PRODUCT-1 §4.3 — Platform Admin document types (platform controller only).
    PlatformDocumentTypesRepository,
  ],
  // NOTE (DOC-2): the rendering capability (DocumentRenderingPort +
  // PdfLibDocumentRenderingAdapter + SafePdfPipeline + RenderService) is
  // implemented in @aramo/documents-rendering + render.service.ts and proven by
  // direct-instantiation integration tests. Its apps/ats-service composition-root wiring
  // (which needs DOCUMENT_STORAGE_PORT, bound at the root) lands with the render
  // HTTP endpoint in DOC-3 — deferred here to avoid an unrouted eager provider
  // depending cross-scope on DOCUMENT_STORAGE_PORT.
})
export class DocumentsModule {}
