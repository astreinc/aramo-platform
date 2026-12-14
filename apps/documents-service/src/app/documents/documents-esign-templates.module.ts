import { Module } from '@nestjs/common';
import {
  FixedFormsRepository,
  PrismaService as DocumentsPrismaService,
  TEMPLATE_CAPABILITIES,
  TemplateVariablesRepository,
  TemplatesRepository,
  type DocumentStoragePort,
  type TemplateCapabilitiesPort,
} from '@aramo/documents';
import { ObjectStorageModule, ObjectStorageService } from '@aramo/object-storage';
import {
  EsignServiceRequestGuard,
  ORG_BRANDING_READER,
  ORG_TENANT_STATUS_READER,
  RtrTemplateResolverService,
  AramoS3DocumentStorageAdapter,
  type OrgBrandingReader,
  type OrgTenantStatusReader,
} from '@aramo/documents-runtime';
import { TemplateProvidedBindingService } from '@aramo/template-fill';

import { DocumentsEsignTemplatesController } from './documents-esign-templates.controller.js';
import { SignTemplateLibraryService } from './sign-template-library.service.js';
import { FixedFormService } from './fixed-form.service.js';
import { SignFixedFormsService } from './sign-fixed-forms.service.js';

// DOC-TEMPLATE-LIB-1 T-5 (§7) — the Aramo Sign template-library seam module. SELF-CONTAINED
// like DocumentsEsignModule / RtrModule: its own documents Prisma, storage, rendering,
// repositories and the RTR content resolver + binding, wired by STRING-token factories (no
// bare-class-token collision with the root composition). TEMPLATE_CAPABILITIES and
// TEMPLATE_TENANT_LOGO come from the @Global TemplateCapabilitiesModule.
// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a) — the binding is the Sign /
// organization half (TemplateProvidedBindingService: tenant profile + identity only), so the
// talent-record / requisition / company modules the ATS binding constructor needed are gone —
// the Sign path never read ATS data.
// Documents-Service Amendment A1 (LOCKED) A1-3 — the tenant branding comes from org-service
// (ORG_BRANDING_READER, @Global TemplateCapabilitiesModule). Documents Amendment A3 (LOCKED) A3-9 / D-8 —
// the tenant existence check reads org-service's tenant-status contract (ORG_TENANT_STATUS_READER,
// same @Global module); this module reads no identity table.
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-6 — the fill routes
// are gone: no Document / revision / render / idempotency writes here. SignTemplateLibraryService is
// exported for the approved-template contract's extension (A2-1: Sign's chosen template, its details,
// a fixed form's PDF). The binding is the closed-catalog used-key rule only.
const T5_PRISMA = 'DOCLIB_T5_DOCS_PRISMA';
const T5_STORAGE = 'DOCLIB_T5_DOCS_STORAGE';
const T5_TEMPLATES = 'DOCLIB_T5_TEMPLATES_REPO';

@Module({
  imports: [ObjectStorageModule],
  controllers: [DocumentsEsignTemplatesController],
  providers: [
    { provide: T5_PRISMA, useFactory: (): DocumentsPrismaService => new DocumentsPrismaService() },
    {
      provide: T5_STORAGE,
      useFactory: (storage: ObjectStorageService): DocumentStoragePort => new AramoS3DocumentStorageAdapter(storage),
      inject: [ObjectStorageService],
    },
    {
      provide: T5_TEMPLATES,
      useFactory: (prisma: DocumentsPrismaService): TemplatesRepository => new TemplatesRepository(prisma),
      inject: [T5_PRISMA],
    },
    {
      provide: SignTemplateLibraryService,
      useFactory: (
        prisma: DocumentsPrismaService,
        storage: DocumentStoragePort,
        templates: TemplatesRepository,
        tenants: OrgTenantStatusReader,
        branding: OrgBrandingReader,
        caps: TemplateCapabilitiesPort | undefined,
      ): SignTemplateLibraryService => {
        // TEMPLATE-PRODUCT-1 §7.4 — Aramo fixed forms tagged `sign` (own PDF path, read-only).
        const forms = new FixedFormsRepository(prisma);
        const fixedForms = new SignFixedFormsService({
          forms,
          service: new FixedFormService(forms, templates, new TemplateVariablesRepository(prisma), storage),
          templates,
        });
        return new SignTemplateLibraryService({
          templates,
          resolver: new RtrTemplateResolverService(templates),
          binding: new TemplateProvidedBindingService(branding),
          tenants,
          fixedForms,
          ...(caps !== undefined && caps !== null ? { caps } : {}),
        });
      },
      inject: [T5_PRISMA, T5_STORAGE, T5_TEMPLATES, ORG_TENANT_STATUS_READER, ORG_BRANDING_READER, { token: TEMPLATE_CAPABILITIES, optional: true }],
    },
    EsignServiceRequestGuard,
  ],
  exports: [SignTemplateLibraryService],
})
export class DocumentsEsignTemplatesModule {}
