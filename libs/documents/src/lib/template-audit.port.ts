// DOC-TEMPLATE-ADMIN-RTR-1 Amendment A1 §1 — Discard draft MUST write a template audit
// event (actor, version, time). The write is delegated through this port to the composition
// root. Aramo-Documents-Service-Directive-v1_0-LOCKED R-2 (Phase 4a): apps/documents-service binds it
// to its OWN store (documents."TemplateAuditEvent", TemplateAuditRepository) and, for the
// organization-visible (tenant-scoped) events only, ALSO to the identity audit ledger Org Home
// reads (a listed exception until org-service exposes an audit write contract). Keeps
// libs/documents free of an @aramo/identity edge.
//
// recordDraftDiscarded MUST throw if the event cannot be written: the controller writes
// the audit event BEFORE deleting, so a discard never happens without its audit record.

export const TEMPLATE_AUDIT = 'TEMPLATE_AUDIT';

export interface TemplateDraftDiscardedAudit {
  readonly tenant_id: string;
  readonly actor_id: string;
  readonly template_id: string;
  readonly version_id: string;
  readonly version_number: number;
  readonly requestId: string;
}

// DOC-TEMPLATE-LIB-1 T-6 (§9; ADR-0034 D10) — an Aramo (PLATFORM) default withdrawal
// was published or cancelled by a platform operator. A PLATFORM template belongs to no
// tenant, so the event is GLOBAL (no tenant_id). Written BEFORE the state change and
// MUST throw on failure, so a withdrawal never happens without its audit record.
export interface TemplatePlatformWithdrawalAudit {
  readonly action: 'published' | 'cancelled';
  readonly actor_id: string;
  readonly template_id: string;
  readonly document_type_id: string;
  // ISO-8601. For 'published': the new notice/effective dates. For 'cancelled': the
  // dates being cleared.
  readonly withdraw_notice_at: string | null;
  readonly withdraw_effective_at: string | null;
  readonly notice_days?: number;
  readonly reason?: string | null;
  readonly requestId: string;
}

// TEMPLATE-PRODUCT-1 (Implementation Directive v1.0 LOCKED) §3.3 — a platform operator
// discarded the DRAFT version of an Aramo (PLATFORM) default, or deleted a never-published
// Aramo default. GLOBAL (no tenant_id). Written BEFORE the delete and MUST throw on
// failure, so nothing is deleted without its audit record.
export interface TemplatePlatformDeletionAudit {
  readonly action: 'draft_discarded' | 'template_deleted';
  readonly actor_id: string;
  readonly template_id: string;
  readonly document_type_id: string;
  readonly name: string;
  // draft_discarded: the discarded version. template_deleted: null.
  readonly version_id: string | null;
  readonly version_number: number | null;
  readonly requestId: string;
}

// TEMPLATE-PRODUCT-1 §4.3 — Platform Admin created / updated / retired / deleted a SYSTEM
// document type. GLOBAL (no tenant_id). Written BEFORE the change and MUST throw on
// failure, so no document type change happens without its audit record.
export interface TemplateDocumentTypeAudit {
  readonly action: 'created' | 'updated' | 'retired' | 'deleted';
  readonly actor_id: string;
  readonly document_type_id: string;
  readonly key: string;
  readonly name: string;
  // updated: the field names that change (never values).
  readonly changed_fields?: readonly string[];
  readonly requestId: string;
}

// ORG-UX-1 (Directive v1.0 LOCKED §5.4) — Org template governance. Tenant-scoped. Written
// through the same non-swallowing seam AFTER the state change succeeds (the change is
// already committed; a failed write surfaces as an error to the caller, never silently).
// TEMPLATE-PRODUCT-1 §7.3 — + fixed_form_hidden / fixed_form_shown (a tenant hid or showed an
// Aramo fixed form; subject = the template).
// TEMPLATE-SYNC-1 S-13 — + draft_from_master (subject = the template; payload: the new version
// and the master version it came from) and master_version_kept (subject = the template;
// payload: the master version kept).
export type TemplateGovernanceAction =
  | 'adopted'
  | 'created'
  | 'version_activated'
  | 'selection_set'
  | 'selection_cleared'
  | 'fixed_form_hidden'
  | 'fixed_form_shown'
  | 'draft_from_master'
  | 'master_version_kept';
export interface TemplateGovernanceAudit {
  readonly action: TemplateGovernanceAction;
  readonly tenant_id: string;
  readonly actor_id: string;
  // The template (adopted / created / selection_set), the version (version_activated) or
  // the document type (selection_cleared).
  readonly subject_id: string;
  readonly payload: Readonly<Record<string, string | number | null>>;
  readonly requestId: string;
}

// TEMPLATE-IMPORT-1 (Directive v1.1 LOCKED) W-8 — a platform operator imported a Word file as
// the DRAFT of an Aramo (PLATFORM) default. GLOBAL (no tenant_id). Written AFTER the draft is
// created (the version id is its subject) through the non-swallowing writer; never the
// document text — only the file's name, sha256 and size and the summary counts.
export interface TemplatePlatformImportAudit {
  readonly actor_id: string;
  readonly template_id: string;
  readonly version_id: string;
  readonly document_type_id: string;
  readonly source_filename: string;
  readonly source_sha256: string;
  readonly source_bytes: number;
  readonly content_bytes: number;
  /** Block counts, warning counts (`warning:<code>`) and the unknown-placeholder count. */
  readonly counts: Readonly<Record<string, number>>;
  readonly requestId: string;
}

// TEMPLATE-SYNC-1 (Directive v1.0 LOCKED) S-13 (R-10) — a platform operator published a version
// of an Aramo (PLATFORM) default. GLOBAL (no tenant_id). Written AFTER the publish succeeds
// through the non-swallowing writer (a failed write surfaces as an error, never silently).
export interface TemplatePlatformPublishedAudit {
  readonly actor_id: string;
  readonly template_id: string;
  readonly document_type_id: string;
  readonly version_id: string;
  readonly version_number: number;
  readonly requestId: string;
}

export interface TemplateAuditPort {
  recordDraftDiscarded(event: TemplateDraftDiscardedAudit): Promise<void>;
  recordPlatformImport(event: TemplatePlatformImportAudit): Promise<void>;
  recordPlatformPublished(event: TemplatePlatformPublishedAudit): Promise<void>;
  recordPlatformWithdrawal(event: TemplatePlatformWithdrawalAudit): Promise<void>;
  recordPlatformDeletion(event: TemplatePlatformDeletionAudit): Promise<void>;
  recordPlatformDocumentType(event: TemplateDocumentTypeAudit): Promise<void>;
  recordGovernance(event: TemplateGovernanceAudit): Promise<void>;
}
