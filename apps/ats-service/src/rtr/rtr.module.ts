import { Module } from '@nestjs/common';
import {
  DocumentIdempotencyService,
  DocumentsRepository,
  RenderService,
  PrismaService as DocumentsPrismaService,
  type DocumentStoragePort,
} from '@aramo/ats-documents';
import {
  PdfLibDocumentRenderingAdapter,
  type DocumentRenderingPort,
} from '@aramo/documents-rendering';
import { EntitlementModule } from '@aramo/entitlement';
import { ObjectStorageModule, ObjectStorageService } from '@aramo/object-storage';
import { TalentRecordModule, TalentRecordRepository } from '@aramo/talent-record';
// DOC-TEMPLATE-ADMIN-RTR-1 T2b — authoritative sources for the expanded RTR binding
// catalog (client.name / requisition.* / recruiter.display_name). IdentityCoreModule is the
// SHARED read surface (exports IdentityRepository — the sending recruiter's display name) — NOT
// forRoot-only IdentityModule (apps/ats-service-root exclusive). Amendment A1-3: the tenant's
// branding (organization.*, recruiting_company.name, the letterhead name) comes from org-service.
import { RequisitionModule, RequisitionRepository } from '@aramo/requisition';
import { PipelineModule, PipelineRepository } from '@aramo/pipeline';
import { CompanyModule, CompanyRepository } from '@aramo/company';
import { IdentityCoreModule, IdentityRepository } from '@aramo/identity';
import { AramoS3DocumentStorageAdapter, ORG_BRANDING_READER, OrgBrandingHttpClient, type OrgBrandingReader } from '@aramo/documents-runtime';

import { GovernedDocumentSigningService } from '../document-signing/governed-document-signing.service.js';
import { SignatureRoutingModule } from '../document-signing/signature-routing.module.js';
import { SignatureRoutingService } from '../document-signing/signature-routing.service.js';

import { DocumentsTemplateHttpClient, RTR_APPROVED_TEMPLATE_SOURCE, type ApprovedTemplateSource } from './documents-template.client.js';
import { RtrController } from './rtr.controller.js';
import { RtrOrchestratorService } from './rtr-orchestrator.service.js';
import { RtrTemplateBindingService } from './rtr-template-binding.service.js';

// DOC-5 (R-5-5) — the RTR composition module. SELF-CONTAINED (own documents
// Prisma + storage + rendering via factories, mirroring DocumentsEsignModule) so
// it wires without disturbing the root composition. STRING tokens for the
// module-local documents repo + render service avoid the bare-class-token
// non-strict-lookup collision. Imports TalentRecordModule (scope:ats — legal in
// untagged apps/ats-service) for authoritative signer resolution.
const RTR_DOCS_PRISMA = 'RTR_DOCS_PRISMA';
const RTR_DOCS_STORAGE = 'RTR_DOCS_STORAGE';
const RTR_DOCS_RENDERING = 'RTR_DOCS_RENDERING';
const RTR_DOCS_REPO = 'RTR_DOCS_REPO';
const RTR_RENDER_SERVICE = 'RTR_RENDER_SERVICE';
// Shared governed-document signing capability, wired module-locally from the SAME documents repo
// + render + signature instances (explicit STRING token — avoids the bare-class-token collision).
const RTR_SIGNING = 'RTR_SIGNING';
// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-1 … A1-4 — the RTR
// path reads NO template data from `documents` tables or template storage and NO tenant branding from
// identity tables: the approved template comes from documents-service's approved-template contract
// (RTR_APPROVED_TEMPLATE_SOURCE, DOCUMENTS_SERVICE_URL + DOCUMENTS_S2S_SIGNING_SECRET) and the
// branding from org-service's organization-branding contract (ORG_BRANDING_READER, ORG_SERVICE_URL +
// ORG_S2S_SIGNING_SECRET). The ATS fills, renders and stores the RTR itself (the shared fill-in
// libraries); the frozen copy and the signed record stay in `documents` until 4b (A1-5 T-1).
@Module({
  // EntitlementModule — EntitlementGuard for the RTR controller's `sign` capability
  // gate; SignatureRoutingModule — provider routing + availability for the send path.
  imports: [ObjectStorageModule, TalentRecordModule, RequisitionModule, CompanyModule, IdentityCoreModule, EntitlementModule, SignatureRoutingModule, PipelineModule],
  controllers: [RtrController],
  providers: [
    { provide: RTR_DOCS_PRISMA, useFactory: (): DocumentsPrismaService => new DocumentsPrismaService() },
    {
      provide: RTR_DOCS_STORAGE,
      useFactory: (storage: ObjectStorageService): DocumentStoragePort => new AramoS3DocumentStorageAdapter(storage),
      inject: [ObjectStorageService],
    },
    { provide: RTR_DOCS_RENDERING, useFactory: (): DocumentRenderingPort => new PdfLibDocumentRenderingAdapter() },
    {
      provide: RTR_DOCS_REPO,
      useFactory: (prisma: DocumentsPrismaService): DocumentsRepository =>
        new DocumentsRepository(prisma, new DocumentIdempotencyService(prisma)),
      inject: [RTR_DOCS_PRISMA],
    },
    {
      provide: RTR_RENDER_SERVICE,
      useFactory: (prisma: DocumentsPrismaService, rendering: DocumentRenderingPort, storage: DocumentStoragePort): RenderService =>
        new RenderService(prisma, rendering, storage),
      inject: [RTR_DOCS_PRISMA, RTR_DOCS_RENDERING, RTR_DOCS_STORAGE],
    },
    // Amendment A1-2 — the approved-template contract (documents-service).
    { provide: RTR_APPROVED_TEMPLATE_SOURCE, useFactory: (): ApprovedTemplateSource => new DocumentsTemplateHttpClient() },
    // Amendment A1-3 — the organization-branding contract (org-service).
    { provide: ORG_BRANDING_READER, useFactory: (): OrgBrandingReader => new OrgBrandingHttpClient() },
    {
      provide: RtrTemplateBindingService,
      useFactory: (
        talent: TalentRecordRepository,
        requisitions: RequisitionRepository,
        companies: CompanyRepository,
        branding: OrgBrandingReader,
        identity: IdentityRepository,
      ): RtrTemplateBindingService =>
        new RtrTemplateBindingService(talent, requisitions, companies, branding, identity),
      inject: [TalentRecordRepository, RequisitionRepository, CompanyRepository, ORG_BRANDING_READER, IdentityRepository],
    },
    {
      provide: RTR_SIGNING,
      useFactory: (
        documents: DocumentsRepository,
        render: RenderService,
        router: SignatureRoutingService,
      ): GovernedDocumentSigningService => new GovernedDocumentSigningService(documents, render, router),
      inject: [RTR_DOCS_REPO, RTR_RENDER_SERVICE, SignatureRoutingService],
    },
    {
      provide: RtrOrchestratorService,
      useFactory: (
        documents: DocumentsRepository,
        signing: GovernedDocumentSigningService,
        talent: TalentRecordRepository,
        templates: ApprovedTemplateSource,
        binding: RtrTemplateBindingService,
        storage: DocumentStoragePort,
        requisitions: RequisitionRepository,
        pipelines: PipelineRepository,
      ): RtrOrchestratorService =>
        new RtrOrchestratorService(documents, signing, talent, templates, binding, storage, requisitions, pipelines),
      inject: [
        RTR_DOCS_REPO,
        RTR_SIGNING,
        TalentRecordRepository,
        RTR_APPROVED_TEMPLATE_SOURCE,
        RtrTemplateBindingService,
        RTR_DOCS_STORAGE,
        RequisitionRepository,
        // Remediation Directive v1.0 R2 (DEF-7) — the RTR stage check reads the live episode.
        PipelineRepository,
      ],
    },
  ],
})
export class RtrModule {}
