import { Module } from '@nestjs/common';
import { AuthModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { CommercePlanAccessModule } from '@aramo/commerce-contracts';

import { DocumentsController } from './documents.controller.js';
import { DocumentPacketsController, DocumentRequirementsController } from './document-requirements-packets.controller.js';
import { DocumentsRepository } from './documents.repository.js';
import { RequirementsRepository } from './requirements.repository.js';
import { DocumentPacketsRepository } from './packets.repository.js';
import { DocumentIdempotencyService } from './idempotency.service.js';
import { DOCUMENT_TYPE_REF_READER } from './document-type-ref.port.js';
import { DocumentTypeRefHttpClient } from './document-type-ref.http-client.js';
import { PrismaService } from './prisma/prisma.service.js';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the ATS's documents
// module (replaces libs/documents DocumentsModule in ats-service): the routes /v1/documents,
// /v1/document-requirements and /v1/document-packets over the ATS's own schema, ats_documents. Same
// guard-dependency modules as before (AuthModule → JwtAuthGuard, AuthorizationModule → RolesGuard,
// CommercePlanAccessModule → EntitlementGuard). The DOCUMENT_STORAGE_PORT binding stays at the ats-service
// composition root. DOCUMENT_TYPE_REF_READER = documents-service's document-type contract (specs
// override it).
@Module({
  imports: [AuthModule, AuthorizationModule, CommercePlanAccessModule],
  controllers: [DocumentsController, DocumentRequirementsController, DocumentPacketsController],
  providers: [
    PrismaService,
    DocumentIdempotencyService,
    DocumentsRepository,
    RequirementsRepository,
    DocumentPacketsRepository,
    { provide: DOCUMENT_TYPE_REF_READER, useFactory: () => new DocumentTypeRefHttpClient() },
  ],
  exports: [DocumentsRepository, DocumentIdempotencyService, RequirementsRepository, DocumentPacketsRepository, DOCUMENT_TYPE_REF_READER],
})
export class AtsDocumentsModule {}
