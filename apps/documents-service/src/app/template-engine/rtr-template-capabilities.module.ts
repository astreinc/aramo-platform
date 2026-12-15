import { Global, Module } from '@nestjs/common';
import {
  DocumentTemplatesModule,
  TemplateAuditRepository,
  TEMPLATE_AUDIT,
  TEMPLATE_CAPABILITIES,
  TEMPLATE_TENANT_BRANDING,
  TEMPLATE_TENANT_LOGO,
  type TemplateAuditPort,
} from '@aramo/documents';
import { ObjectStorageModule, ObjectStorageService } from '@aramo/object-storage';
import {
  AramoS3DocumentStorageAdapter,
  ORG_AUDIT_EVENT_WRITER,
  ORG_BRANDING_READER,
  ORG_TENANT_STATUS_READER,
  OrgAuditEventHttpClient,
  OrgBrandingHttpClient,
  OrgTenantStatusHttpClient,
  RtrTemplateTenantLogoService,
  type OrgAuditEventWriter,
  type OrgBrandingReader,
} from '@aramo/documents-runtime';

import { RtrTemplateCapabilities } from './rtr-template-capabilities.service.js';
import { RtrTemplateTenantBrandingService } from './rtr-template-tenant-branding.service.js';

// DOC-TEMPLATE-ADMIN-RTR-1 — provides the RTR template-content capability (catalog +
// closed-binding validation + fixed-sample preview) under the generic TEMPLATE_CAPABILITIES
// token. @Global so the generic DocumentTemplatesController (declared in @aramo/documents'
// DocumentsModule) can resolve it by token without forRoot restructuring. No renderer;
// DOC-TEMPLATE-LIB-1 T-2: reads the TemplateVariable catalog (one read-only repository).
//
// Amendment A1 §1 — also binds TEMPLATE_AUDIT (Discard draft MUST write a template audit
// event) with a NON-swallowing writer, so a failed audit write fails the discard.
//
// Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a) — moved to documents-service with the
// template routes. Template audit now has its OWN store (documents."TemplateAuditEvent",
// TemplateAuditRepository): EVERY event below is written there, event names unchanged. An event
// an ORGANIZATION sees (tenant-scoped: draft discarded, governance, fixed form hide / show) is ALSO
// recorded in the organization audit ledger Org Home's audit log reads. Documents Amendment A3
// (LOCKED) A3-9 / D-8 closes the Phase 4a exception: that record goes through org-service's
// organization audit-event contract (ORG_AUDIT_EVENT_WRITER, POST /internal/org/audit-events,
// aramo-org-s2s-v2, fail closed) — documents-service writes NO identity table. Global events
// (tenant_id NULL: Aramo default withdrawal / import / publish / delete, Platform Admin document
// types) are written to the own store only. Both writes are non-swallowing; the organization write
// goes FIRST, so org-service's event-type / tenant-mapping checks refuse exactly as before.
type TemplateAuditWrite = {
  event_type: string;
  actor_type: 'user' | 'system';
  actor_id: string | null;
  tenant_id: string | null;
  subject_id: string;
  event_payload: Record<string, unknown>;
  requestId: string;
};

export function templateAuditFromStores(
  own: Pick<TemplateAuditRepository, 'writeEvent'>,
  org: OrgAuditEventWriter,
): TemplateAuditPort {
  const repo = {
    async writeEvent(e: TemplateAuditWrite): Promise<void> {
      if (e.tenant_id !== null) {
        const { requestId, ...event } = e;
        await org.write({ ...event, tenant_id: e.tenant_id }, requestId);
      }
      await own.writeEvent(e);
    },
  };
  return {
    async recordDraftDiscarded(e) {
      await repo.writeEvent({
        event_type: 'identity.document_template.draft_discarded',
        actor_type: 'user',
        actor_id: e.actor_id,
        tenant_id: e.tenant_id,
        subject_id: e.version_id,
        event_payload: { template_id: e.template_id, version_id: e.version_id, version_number: e.version_number },
        requestId: e.requestId,
      });
    },
    // DOC-TEMPLATE-LIB-1 T-6 (§9) — Aramo default withdrawal published / cancelled. GLOBAL
    // event (tenant_id NULL — a PLATFORM template belongs to no tenant); actor = the
    // platform operator. Non-swallowing: a failed write fails the withdrawal.
    async recordPlatformWithdrawal(e) {
      await repo.writeEvent({
        event_type:
          e.action === 'published'
            ? 'identity.document_template.withdrawal_published'
            : 'identity.document_template.withdrawal_cancelled',
        actor_type: 'user',
        actor_id: e.actor_id,
        tenant_id: null,
        subject_id: e.template_id,
        event_payload: {
          template_id: e.template_id,
          document_type_id: e.document_type_id,
          withdraw_notice_at: e.withdraw_notice_at,
          withdraw_effective_at: e.withdraw_effective_at,
          ...(e.notice_days !== undefined ? { notice_days: e.notice_days } : {}),
          ...(e.reason !== undefined && e.reason !== null ? { reason: e.reason } : {}),
        },
        requestId: e.requestId,
      });
    },
    // TEMPLATE-PRODUCT-1 §3.3 — an Aramo default's DRAFT discarded / a never-published
    // Aramo default deleted. GLOBAL (tenant_id NULL); written BEFORE the delete through the
    // same non-swallowing writer as withdrawal, so a failed write refuses the delete.
    // TEMPLATE-IMPORT-1 W-8 — a Word import created a PLATFORM draft. GLOBAL; written through the
    // same non-swallowing writer; file facts and counts only, never the document text.
    async recordPlatformImport(e) {
      await repo.writeEvent({
        event_type: 'identity.document_template.platform_imported',
        actor_type: 'user',
        actor_id: e.actor_id,
        tenant_id: null,
        subject_id: e.version_id,
        event_payload: {
          template_id: e.template_id,
          document_type_id: e.document_type_id,
          source_filename: e.source_filename,
          source_sha256: e.source_sha256,
          source_bytes: e.source_bytes,
          content_bytes: e.content_bytes,
          counts: { ...e.counts },
        },
        requestId: e.requestId,
      });
    },
    // TEMPLATE-SYNC-1 S-13 — a version of an Aramo default was published. GLOBAL (tenant_id
    // NULL); subject = the published version; written AFTER the publish (non-swallowing).
    async recordPlatformPublished(e) {
      await repo.writeEvent({
        event_type: 'identity.document_template.platform_published',
        actor_type: 'user',
        actor_id: e.actor_id,
        tenant_id: null,
        subject_id: e.version_id,
        event_payload: {
          template_id: e.template_id,
          document_type_id: e.document_type_id,
          version_id: e.version_id,
          version_number: e.version_number,
        },
        requestId: e.requestId,
      });
    },
    async recordPlatformDeletion(e) {
      await repo.writeEvent({
        event_type:
          e.action === 'draft_discarded'
            ? 'identity.document_template.platform_draft_discarded'
            : 'identity.document_template.platform_template_deleted',
        actor_type: 'user',
        actor_id: e.actor_id,
        tenant_id: null,
        subject_id: e.version_id ?? e.template_id,
        event_payload: {
          template_id: e.template_id,
          document_type_id: e.document_type_id,
          name: e.name,
          ...(e.version_id !== null ? { version_id: e.version_id } : {}),
          ...(e.version_number !== null ? { version_number: e.version_number } : {}),
        },
        requestId: e.requestId,
      });
    },
    // TEMPLATE-PRODUCT-1 §4.3 — Platform Admin document type change. GLOBAL, written BEFORE
    // the change through the same non-swallowing writer; field names only, never values.
    async recordPlatformDocumentType(e) {
      await repo.writeEvent({
        event_type: `identity.document_type.${e.action}`,
        actor_type: 'user',
        actor_id: e.actor_id,
        tenant_id: null,
        subject_id: e.document_type_id,
        event_payload: {
          key: e.key,
          name: e.name,
          ...(e.changed_fields !== undefined ? { changed_fields: [...e.changed_fields] } : {}),
        },
        requestId: e.requestId,
      });
    },
    // ORG-UX-1 §5.4 — Org template governance (adopt / create / approve / select / clear).
    // TEMPLATE-SYNC-1 S-13 — + draft_from_master / master_version_kept (tenant-scoped).
    async recordGovernance(e) {
      await repo.writeEvent({
        event_type: `identity.document_template.${e.action}`,
        actor_type: 'user',
        actor_id: e.actor_id,
        tenant_id: e.tenant_id,
        subject_id: e.subject_id,
        event_payload: { ...e.payload },
        requestId: e.requestId,
      });
    },
  };
}

@Global()
@Module({
  // DOC-TEMPLATE-LIB-1 T-2 — DocumentTemplatesModule exports TemplateVariablesRepository (the
  // Aramo variable catalog the capability reads its allowed bindings from) and, Phase 4a R-2, the
  // own template audit store.
  imports: [ObjectStorageModule, DocumentTemplatesModule],
  providers: [
    RtrTemplateCapabilities,
    { provide: TEMPLATE_CAPABILITIES, useExisting: RtrTemplateCapabilities },
    // A3-9 / D-8 — org-service's organization audit-event contract (ORG_SERVICE_URL, aramo-org-s2s-v2).
    { provide: ORG_AUDIT_EVENT_WRITER, useFactory: (): OrgAuditEventWriter => new OrgAuditEventHttpClient('documents') },
    // A3-9 / D-8 — org-service's tenant-status contract: tenant existence and kind (Sign template library /
    // Studio) and the tenant write freeze (AppModule's TenantWriteFreezeInterceptor). Fail closed.
    { provide: ORG_TENANT_STATUS_READER, useFactory: (): OrgTenantStatusHttpClient => new OrgTenantStatusHttpClient('documents') },
    { provide: TEMPLATE_AUDIT, useFactory: templateAuditFromStores, inject: [TemplateAuditRepository, ORG_AUDIT_EVENT_WRITER] },
    // Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-3 / A1-4 — the
    // tenant branding (names, logo URL, address, the Personal holder's name) is read ONLY through
    // org-service's organization-branding contract (ORG_SERVICE_URL, aramo-org-s2s-v2 with the
    // caller key ORG_S2S_KEY_DOCUMENTS), never from identity tables. Fails closed (ORG_SERVICE_UNAVAILABLE).
    { provide: ORG_BRANDING_READER, useFactory: (): OrgBrandingReader => new OrgBrandingHttpClient('documents') },
    // A1 §2.4 — tenant-profile logo capture/read over the documents object storage.
    {
      provide: TEMPLATE_TENANT_LOGO,
      useFactory: (branding: OrgBrandingReader, storage: ObjectStorageService) =>
        new RtrTemplateTenantLogoService(branding, new AramoS3DocumentStorageAdapter(storage)),
      inject: [ORG_BRANDING_READER, ObjectStorageService],
    },
    // DOC-TEMPLATE-LIB-1 T-4 — tenant branding for the Org Home Aramo-default preview.
    {
      provide: TEMPLATE_TENANT_BRANDING,
      useFactory: (branding: OrgBrandingReader) => new RtrTemplateTenantBrandingService(branding),
      inject: [ORG_BRANDING_READER],
    },
  ],
  exports: [TEMPLATE_CAPABILITIES, TEMPLATE_AUDIT, TEMPLATE_TENANT_LOGO, TEMPLATE_TENANT_BRANDING, ORG_BRANDING_READER, ORG_TENANT_STATUS_READER],
})
export class TemplateCapabilitiesModule {}
