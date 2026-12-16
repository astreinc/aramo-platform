import { Module } from '@nestjs/common';
import {
  DocumentTemplateLibraryController,
  DocumentTemplatesController,
  PrismaService as DocumentsPrismaService,
  TEMPLATE_AUDIT,
  TEMPLATE_CAPABILITIES,
  TEMPLATE_TENANT_BRANDING,
  TEMPLATE_TENANT_LOGO,
  TemplatesRepository,
  type TemplateAuditPort,
  type TemplateCapabilitiesPort,
  type TemplateTenantBrandingPort,
  type TemplateTenantLogoPort,
} from '@aramo/documents';
import { COMMERCE_PLAN_ACCESS, type CommercePlanAccess, CommercePlanAccessModule } from '@aramo/commerce-contracts';
import { AramoError } from '@aramo/common';
import { ORG_IDENTITY_DIRECTORY, OrgIdentityDirectoryHttpClient, type OrgIdentityDirectory } from '@aramo/org-connections';
import { EsignServiceRequestGuard, ORG_TENANT_STATUS_READER, type OrgTenantStatusReader } from '@aramo/documents-runtime';

import { DocumentsEsignTemplateGalleryController, DocumentsEsignTemplateStudioController } from './documents-esign-template-studio.controller.js';
import { SignTemplateStudioService } from './sign-template-studio.service.js';

// Aramo-TEMPLATE-PRODUCT-1 Implementation Directive v1.0 (LOCKED) §8.3 / §8.5 — the Aramo Sign
// template Studio + "Use as it is" seam module. SELF-CONTAINED like DocumentsEsignTemplatesModule:
// its own documents Prisma + TemplatesRepository (STRING tokens, no bare-class collision with the
// root composition). The tenant template logic is NOT copied: the existing
// DocumentTemplatesController / DocumentTemplateLibraryController classes are constructed here
// as plain objects (not mounted as routes) with the same ports the Org Home routes receive —
// TEMPLATE_CAPABILITIES, TEMPLATE_AUDIT, TEMPLATE_TENANT_LOGO and TEMPLATE_TENANT_BRANDING from
// the @Global TemplateCapabilitiesModule — and driven by SignTemplateStudioService.
// TEMPLATE-PRODUCT-1 §6.3 (TP-5 × TP-7 integration) — the SAME entitlement store (E) the Org
// Home routes receive is passed in too, so the library / preview / adopt entitlement filter is
// enforced here exactly as in Org Home (never bypassed by direct construction). The Sign
// surface then narrows to defaults tagged `sign` (SignTemplateStudioService): one filter,
// products ∩ E ≠ ∅ AND tagged sign (a sign session already implies sign ∈ E).
// Documents Amendment A3 (LOCKED) A3-9 / D-8 — tenant existence and kind come from org-service's
// tenant-status contract (ORG_TENANT_STATUS_READER, @Global TemplateCapabilitiesModule). D-7(b) R-3 /
// S2 — the person's live role grants come from org-service's memberships contract
// (ORG_IDENTITY_DIRECTORY, caller documents; a failed read is 503 ORG_SERVICE_UNAVAILABLE). No
// identity import is left here.
const TP7_PRISMA = 'TP7_DOCS_PRISMA';
const TP7_TEMPLATES = 'TP7_TEMPLATES_REPO';

@Module({
  imports: [CommercePlanAccessModule],
  controllers: [DocumentsEsignTemplateGalleryController, DocumentsEsignTemplateStudioController],
  providers: [
    {
      provide: ORG_IDENTITY_DIRECTORY,
      useFactory: (): OrgIdentityDirectory =>
        new OrgIdentityDirectoryHttpClient({
          caller: 'documents',
          unavailable: (reason, requestId) =>
            new AramoError('ORG_SERVICE_UNAVAILABLE', 'The organization details could not be read. Try again in a moment.', 503, { requestId, details: { reason } }),
        }),
    },
    { provide: TP7_PRISMA, useFactory: (): DocumentsPrismaService => new DocumentsPrismaService() },
    {
      provide: TP7_TEMPLATES,
      useFactory: (prisma: DocumentsPrismaService): TemplatesRepository => new TemplatesRepository(prisma),
      inject: [TP7_PRISMA],
    },
    {
      provide: SignTemplateStudioService,
      useFactory: (
        templates: TemplatesRepository,
        tenants: OrgTenantStatusReader,
        roles: OrgIdentityDirectory,
        caps: TemplateCapabilitiesPort | undefined,
        audit: TemplateAuditPort | undefined,
        tenantLogo: TemplateTenantLogoPort | undefined,
        branding: TemplateTenantBrandingPort | undefined,
        entitlements: CommercePlanAccess,
      ): SignTemplateStudioService =>
        new SignTemplateStudioService({
          templates,
          tenantTemplates: new DocumentTemplatesController(templates, caps ?? undefined, audit ?? undefined, tenantLogo ?? undefined, entitlements),
          library: new DocumentTemplateLibraryController(templates, caps ?? undefined, branding ?? undefined, audit ?? undefined, entitlements),
          tenants,
          roles,
        }),
      inject: [
        TP7_TEMPLATES,
        ORG_TENANT_STATUS_READER,
        ORG_IDENTITY_DIRECTORY,
        { token: TEMPLATE_CAPABILITIES, optional: true },
        { token: TEMPLATE_AUDIT, optional: true },
        { token: TEMPLATE_TENANT_LOGO, optional: true },
        { token: TEMPLATE_TENANT_BRANDING, optional: true },
        COMMERCE_PLAN_ACCESS,
      ],
    },
    EsignServiceRequestGuard,
  ],
})
export class DocumentsEsignTemplateStudioModule {}
