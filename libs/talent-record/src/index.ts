export { TalentRecordModule } from './lib/talent-record.module.js';
export { TalentRecordController } from './lib/talent-record.controller.js';
export {
  TalentRecordRepository,
  talentDuplicateError,
  validateTalentCreateInput,
} from './lib/talent-record.repository.js';
export type { TalentContactFields, ActiveTalentDuplicate } from './lib/talent-record.repository.js';
// ATI-SEP-1 A2 — the cell-phone dedupe key.
export { normalizePhoneForDedupe } from './lib/talent-phone.js';
// ATI-SEP-1 A3 — the ATS talent outbox (business-fact events, ADR-0036 §3).
export {
  TalentEventOutboxRepository,
  buildTalentEventRow,
  TALENT_EVENT_CREATED,
  TALENT_EVENT_PROFILE_UPDATED,
  TALENT_EVENT_ERASED,
  TALENT_EVENT_DELETED,
  TALENT_EVENT_VERSION,
  TALENT_EVENT_SOURCE,
  TALENT_EVENT_SUBJECT_TYPE,
  type TalentEventType,
  type TalentEventPayload,
  type TalentEventInput,
  type TalentEventOutboxClaimRow,
} from './lib/talent-events/talent-event-outbox.js';
export {
  TalentRecordReconcileRepository,
  type EnrichmentPatch,
  type FieldProvenanceRow,
  type PendingContradictionRow,
  type PendingContradictionForResolution,
  // TALENT-INTEL-1 TI-1D-A — per-field control state (explicit-clear / HOLD).
  type TalentProfileFieldStateRow,
  type TalentProfileValueState,
  type TalentProfileSourceType,
  type TalentProfileProjectionPolicy,
} from './lib/talent-record-reconcile.repository.js';
export {
  INTELLIGENCE_SOURCE_KIND,
  INTELLIGENCE_WRITABLE_COLUMNS,
  TalentIntelligenceRepository,
  intelligenceReferenceId,
  type AdmissibleTalentRecord,
  type InboundEventRow,
  type InboundEventStatus,
  type IntelligenceWritableColumn,
  type SyncPolicyMode,
} from './lib/talent-intelligence/talent-intelligence.repository.js';
export { TalentRecordService } from './lib/talent-record.service.js';
export type { PortalProfileProjection } from './lib/dto/portal-profile-projection.dto.js';
export {
  TalentDuplicateAdvisoryRepository,
  DUPLICATE_ADVISORY_STATUSES,
  DUPLICATE_ADVISORY_BASES,
  type DuplicateAdvisoryStatus,
  type DuplicateAdvisoryBasis,
  type DuplicateAdvisoryRow,
  type DuplicateAdvisoryMergeState,
  type SourcedArrivalLinkRow,
  type SourcedArrivalLinkKind,
  type DuplicateSharedKind,
  type RecordContactKeys,
  phoneLookupForms,
  arrivalPhoneKey,
} from './lib/duplicate-advisory/talent-duplicate-advisory.repository.js';
export { PrismaService as TalentRecordPrismaService } from './lib/prisma/prisma.service.js';

// Segment 4 — server-side faceted-search contract.
export type {
  TalentSearchQuery,
  TalentSearchPage,
  TalentSortKey,
  SortDir,
  SkillMatch,
  NativeFacets,
  NativeFacetBucket,
} from './lib/dto/talent-search.dto.js';
// Segment 4b — cross-schema facet-counts result shape (composed in apps/ats-service).
export type { CrossFacets } from './lib/dto/talent-cross-facets.port.js';

// Search PR-2 — resume full-text surfaces.
export { ResumeTextService } from './lib/resume-text/resume-text.service.js';
export type {
  EnqueueReindexInput,
  DrainResult,
} from './lib/resume-text/resume-text.service.js';
export { redactResumeText } from './lib/resume-text/redaction.js';
export { ResumeReindexModule } from './lib/resume-text/resume-reindex.module.js';
export { ResumeReindexProcessor } from './lib/resume-text/resume-reindex.processor.js';
export {
  RESUME_REINDEX_QUEUE_NAME,
  RESUME_REINDEX_BATCH_SIZE,
} from './lib/resume-text/resume-reindex.queue.constants.js';
// TALENT-INTEL-1 (TI-1F-A) — the resume-extraction-draft worker (apps/ats-service-only).
export { ResumeExtractionDraftWorkerModule } from './lib/resume-extraction-draft/resume-extraction-draft.module.js';
export { ResumeExtractionDraftProcessor } from './lib/resume-extraction-draft/resume-extraction-draft.processor.js';
export {
  RESUME_EXTRACTION_DRAFT_QUEUE_NAME,
  RESUME_EXTRACTION_DRAFT_BATCH_SIZE,
} from './lib/resume-extraction-draft/resume-extraction-draft.queue.constants.js';
// Durable Async Talent Intake — canonical event identities (ADR-0033).
export {
  TALENT_INTAKE_EXTRACTION_REQUESTED_EVENT,
  TALENT_INTAKE_SOURCE_TYPE_RESUME_UPLOAD,
  TALENT_INTAKE_EVENT_SOURCE,
  TALENT_INTAKE_EVENT_VERSION,
  TALENT_INTAKE_SUBJECT_TYPE,
} from './lib/talent-intake/talent-intake.constants.js';
// ADR-0033 — runtime-neutral extraction service + message handler + processing port.
export { TalentIntakeExtractionService } from './lib/talent-intake/talent-intake-extraction.service.js';
export {
  TalentIntakeMessageHandler,
  type TalentIntakeHandleOutcome,
} from './lib/talent-intake/talent-intake-message.handler.js';
export {
  TALENT_INTAKE_PROCESSING_PORT,
  type TalentIntakeProcessingPort,
} from './lib/talent-intake/talent-intake-processing.port.js';

export type {
  TalentRecordView,
  CreateTalentRecordRequestDto,
  UpdateTalentRecordRequestDto,
  ProfileHydrationValue,
  ProfileHydrationItem,
  ProfileHydrationResponse,
} from './lib/dto/index.js';
export {
  composeProfileHydration,
  PROFILE_HYDRATION_FIELDS,
  type ProfileHydrationInputRecord,
} from './lib/profile-hydration.js';

// TALENT-INTEL-1 (TI-1B) — the shared resume-extraction orchestrator + its
// authorization seam, and the dependency-inversion PORT for the ATTACHMENT
// (EDIT/re-extraction) source form. `libs/attachment` (which already depends on
// talent-record) implements ResumeAttachmentResolver and binds it to the
// RESUME_ATTACHMENT_RESOLVER token; talent-record never imports attachment.
export { ResumeExtractionOrchestrator } from './lib/resume-extraction/resume-extraction.orchestrator.js';
export { ResumeSourceAuthorizer } from './lib/resume-extraction/resume-source-authorizer.js';
export {
  RESUME_ATTACHMENT_RESOLVER,
  type ResumeAttachmentResolver,
  type ResumeExtractionSource,
  type AuthorizedExtractionContext,
} from './lib/resume-extraction/resume-source.types.js';

// CONSENT-RECRUITER-CREATE-DEFAULT-1 — the at-create contact-consent default
// PORT (string token). apps/ats-service binds it to a ConsentService adapter; talent-record
// never imports @aramo/consent (no new nx edge, Amendment §6).
export {
  RECRUITER_CREATE_CONSENT_DEFAULT,
  applyRecruiterCreateConsentDefault,
  type RecruiterCreateConsentDefaultPort,
} from './lib/recruiter-create-consent-default.port.js';
