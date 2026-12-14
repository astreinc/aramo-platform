import { Logger, Module } from '@nestjs/common';
import {
  PrismaService as DocumentsPrismaService,
  TEMPLATE_TENANT_LOGO,
  TemplatesRepository,
  type TemplateTenantLogoPort,
} from '@aramo/documents';
import { ObjectStorageModule, ObjectStorageService } from '@aramo/object-storage';
import { AramoS3DocumentStorageAdapter, ApprovedTemplateService } from '@aramo/documents-runtime';

import { ApprovedTemplateController } from './approved-template.controller.js';
import { TemplateContractGuard } from './template-contract.guard.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — the approved-
// template contract module. SELF-CONTAINED like the other documents-service seam modules (its own
// documents Prisma + TemplatesRepository + storage by STRING tokens); TEMPLATE_TENANT_LOGO (the
// tenant-profile logo, read through org-service's branding contract) comes from the @Global
// TemplateCapabilitiesModule.
const A1_PRISMA = 'A1_APPROVED_TEMPLATE_PRISMA';
const A1_TEMPLATES = 'A1_APPROVED_TEMPLATE_TEMPLATES_REPO';

@Module({
  imports: [ObjectStorageModule],
  controllers: [ApprovedTemplateController],
  providers: [
    { provide: A1_PRISMA, useFactory: (): DocumentsPrismaService => new DocumentsPrismaService() },
    {
      provide: A1_TEMPLATES,
      useFactory: (prisma: DocumentsPrismaService): TemplatesRepository => new TemplatesRepository(prisma),
      inject: [A1_PRISMA],
    },
    {
      provide: ApprovedTemplateService,
      useFactory: (templates: TemplatesRepository, storage: ObjectStorageService, tenantLogo: TemplateTenantLogoPort | undefined): ApprovedTemplateService =>
        new ApprovedTemplateService({
          templates,
          storage: new AramoS3DocumentStorageAdapter(storage),
          logger: new Logger(ApprovedTemplateService.name),
          ...(tenantLogo !== undefined && tenantLogo !== null ? { tenantLogo } : {}),
        }),
      inject: [A1_TEMPLATES, ObjectStorageService, { token: TEMPLATE_TENANT_LOGO, optional: true }],
    },
    TemplateContractGuard,
  ],
})
export class ApprovedTemplateModule {}
