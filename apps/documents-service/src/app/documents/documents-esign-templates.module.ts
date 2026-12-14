import { Module } from '@nestjs/common';
import {
  DocumentIdempotencyService,
  DocumentsRepository,
  FixedFormsRepository,
  PrismaService as DocumentsPrismaService,
  RenderService,
  TEMPLATE_CAPABILITIES,
  TEMPLATE_TENANT_LOGO,
  TemplateVariablesRepository,
  TemplatesRepository,
  type DocumentStoragePort,
  type TemplateCapabilitiesPort,
  type TemplateTenantLogoPort,
} from '@aramo/documents';
import { PdfLibDocumentRenderingAdapter, type DocumentRenderingPort } from '@aramo/documents-rendering';
import { ObjectStorageModule, ObjectStorageService } from '@aramo/object-storage';
import { IdentityCoreModule, TenantRepository } from '@aramo/identity';
import {
  EsignServiceRequestGuard,
  ORG_BRANDING_READER,
  RtrTemplateResolverService,
  AramoS3DocumentStorageAdapter,
  type OrgBrandingReader,
} from '@aramo/documents-runtime';

import { TemplateProvidedBindingService } from '../template-engine/template-provided-binding.service.js';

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
// (ORG_BRANDING_READER, @Global TemplateCapabilitiesModule); TenantRepository stays for the tenant
// existence check only.
const T5_PRISMA = 'DOCLIB_T5_DOCS_PRISMA';
const T5_STORAGE = 'DOCLIB_T5_DOCS_STORAGE';
const T5_TEMPLATES = 'DOCLIB_T5_TEMPLATES_REPO';

@Module({
  imports: [ObjectStorageModule, IdentityCoreModule],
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
        tenants: TenantRepository,
        branding: OrgBrandingReader,
        caps: TemplateCapabilitiesPort | undefined,
        tenantLogo: TemplateTenantLogoPort | undefined,
      ): SignTemplateLibraryService => {
        const idempotency = new DocumentIdempotencyService(prisma);
        const rendering: DocumentRenderingPort = new PdfLibDocumentRenderingAdapter();
        const documents = new DocumentsRepository(prisma, idempotency);
        const binding = new TemplateProvidedBindingService(branding);
        // TEMPLATE-PRODUCT-1 §7.4 — Aramo fixed forms tagged `sign` (own PDF path).
        const forms = new FixedFormsRepository(prisma);
        const fixedForms = new SignFixedFormsService({
          forms,
          service: new FixedFormService(forms, templates, new TemplateVariablesRepository(prisma), storage),
          templates,
          documents,
          idempotency,
          storage,
          organizationValues: (tenant_id) => binding.organizationValues(tenant_id),
        });
        return new SignTemplateLibraryService({
          templates,
          documents,
          render: new RenderService(prisma, rendering, storage),
          idempotency,
          storage,
          resolver: new RtrTemplateResolverService(templates),
          binding,
          tenants,
          branding,
          fixedForms,
          ...(caps !== undefined && caps !== null ? { caps } : {}),
          ...(tenantLogo !== undefined && tenantLogo !== null ? { tenantLogo } : {}),
        });
      },
      inject: [
        T5_PRISMA,
        T5_STORAGE,
        T5_TEMPLATES,
        TenantRepository,
        ORG_BRANDING_READER,
        { token: TEMPLATE_CAPABILITIES, optional: true },
        { token: TEMPLATE_TENANT_LOGO, optional: true },
      ],
    },
    EsignServiceRequestGuard,
  ],
})
export class DocumentsEsignTemplatesModule {}
