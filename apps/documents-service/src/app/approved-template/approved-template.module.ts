import { Logger, Module } from '@nestjs/common';
import {
  DocumentTypeCatalogRepository,
  PrismaService as DocumentsPrismaService,
  TEMPLATE_TENANT_LOGO,
  TemplatesRepository,
  type TemplateTenantLogoPort,
} from '@aramo/documents';
import { ObjectStorageModule, ObjectStorageService } from '@aramo/object-storage';
import { AramoS3DocumentStorageAdapter, ApprovedTemplateService } from '@aramo/documents-runtime';

import { DocumentsEsignTemplatesModule } from '../documents/documents-esign-templates.module.js';
import { SignTemplateLibraryService } from '../documents/sign-template-library.service.js';

import { ApprovedTemplateController } from './approved-template.controller.js';
import { DocumentTypeContractController } from './document-type-contract.controller.js';
import { TemplateContractGuard } from './template-contract.guard.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — the approved-
// template contract module. SELF-CONTAINED like the other documents-service seam modules (its own
// documents Prisma + TemplatesRepository + storage by STRING tokens); TEMPLATE_TENANT_LOGO (the
// tenant-profile logo, read through org-service's branding contract) comes from the @Global
// TemplateCapabilitiesModule.
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-1 — the extension
// (the product's chosen template, the type's catalog, the version's fields, a fixed form's PDF) is the
// SignTemplateLibraryService the template list already uses (same usability rules), read-only.
const A1_PRISMA = 'A1_APPROVED_TEMPLATE_PRISMA';
const A1_TEMPLATES = 'A1_APPROVED_TEMPLATE_TEMPLATES_REPO';

@Module({
  imports: [ObjectStorageModule, DocumentsEsignTemplatesModule],
  // Amendment A3-1 — plus the document-type read (id → key / name) of the same contract.
  controllers: [ApprovedTemplateController, DocumentTypeContractController],
  providers: [
    { provide: A1_PRISMA, useFactory: (): DocumentsPrismaService => new DocumentsPrismaService() },
    {
      provide: A1_TEMPLATES,
      useFactory: (prisma: DocumentsPrismaService): TemplatesRepository => new TemplatesRepository(prisma),
      inject: [A1_PRISMA],
    },
    {
      provide: DocumentTypeCatalogRepository,
      useFactory: (prisma: DocumentsPrismaService): DocumentTypeCatalogRepository => new DocumentTypeCatalogRepository(prisma),
      inject: [A1_PRISMA],
    },
    {
      provide: ApprovedTemplateService,
      useFactory: (
        templates: TemplatesRepository,
        storage: ObjectStorageService,
        library: SignTemplateLibraryService,
        tenantLogo: TemplateTenantLogoPort | undefined,
      ): ApprovedTemplateService =>
        new ApprovedTemplateService({
          templates,
          storage: new AramoS3DocumentStorageAdapter(storage),
          logger: new Logger(ApprovedTemplateService.name),
          extension: library,
          ...(tenantLogo !== undefined && tenantLogo !== null ? { tenantLogo } : {}),
        }),
      inject: [A1_TEMPLATES, ObjectStorageService, SignTemplateLibraryService, { token: TEMPLATE_TENANT_LOGO, optional: true }],
    },
    TemplateContractGuard,
  ],
})
export class ApprovedTemplateModule {}
