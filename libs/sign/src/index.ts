// @aramo/sign — the ATS-neutral Native E-Sign domain core (DOC-3).
// References Documents only by opaque UUID. Public surface for apps/sign-service.
export const ESIGN_SCHEMA = 'sign' as const;

export { PrismaService } from './lib/prisma/prisma.service.js';
export { EsignModule } from './lib/esign.module.js';
export {
  EsignSenderRepository,
  type SenderEnvelopeListFilter,
  type SenderRecipientInput,
  type SenderFieldInput,
  type TemplateRecipientInput,
  type TemplateFieldInput,
  type SenderDocumentRow,
  type DocumentPageSize,
  type FieldOptionsJson,
  type FieldConditionJson,
  DELETED_DRAFT_SUBJECT,
  // FIELD-PARITY-1 P3 S-5 — the ledger event of the sender's values; the setting columns.
  SENDER_FIELD_VALUES_SET_EVENT,
  fieldSettingColumns,
  // Documents Amendment A3-4 — an ATS envelope is recognised by its provenance.
  ATS_APPLICATION,
  isAtsEnvelope,
} from './lib/sender-workspace.repository.js';
// Feature-Parity Program §1.13 — read-only organization reports.
export {
  SignReportRepository,
  type ReportPeriod,
  type ReportGroup,
  type ReportRange,
  type CohortStats,
  type GroupedCohortStats,
  type VolumeBucket,
  type AuditEnvelopeRow,
} from './lib/sign-report.repository.js';
export {
  EsignRepository,
  type CreateEnvelopeInput,
  type AddDocumentInput,
  type AddSignerInput,
  type AddFieldInput,
  type AppendEventInput,
} from './lib/esign.repository.js';
export {
  EsignService,
  type IssuedSession,
  type SessionContext,
  type SignerFieldView,
  type SignerDocumentMeta,
  type SignerDocumentView,
  type CompletedByOthersFieldView,
  type SignerSourceDescriptor,
  type SignerPaymentField,
  ENVELOPE_TTL_DAYS_DEFAULT,
  envelopeExpiresAt,
} from './lib/esign.service.js';
export {
  SIGNING_NOTIFICATION_PORT,
  type SigningNotificationPort,
  type SigningNotification,
  type SigningNotificationKind,
  type SigningNotificationAudience,
  type SigningNotificationResult,
} from './lib/ports/signing-notification.port.js';
export {
  DOCUMENT_SOURCE_PROVIDER_PORT,
  type DocumentSourceProviderPort,
  type DocumentSourceRequest,
  type EnvelopeDocumentSourceMode,
} from './lib/ports/document-source-provider.port.js';
export {
  DOCUMENT_STORAGE_PORT,
  type DocumentStoragePort,
  type PutOwnedSourceInput,
  type PutOwnedSourceResult,
} from './lib/ports/document-storage.port.js';
export {
  EXECUTION_PRODUCER_PORT,
  type ExecutionProducerPort,
  type ExecutedProductionResult,
} from './lib/ports/execution-producer.port.js';
export { ExecutionService } from './lib/execution.service.js';
// M-A13 R-1b — read-only inventory + append-only corrected reissue of executed documents.
export {
  findReissueInventory,
  ExecutedDocumentReissueRefusedError,
  REISSUE_CAUSES,
  type ReissueCause,
  REISSUE_MARK_FIELD_TYPES,
  type AffectedExecutedDocument,
  type ReissueInventory,
  type ReissueOutcome,
  type ReissuedDocument,
  type ReissueRefusalReason,
} from './lib/executed-document-reissue.js';
// FORM-FLATTEN-1 FF-4 — the read-only rows of the form-covered re-issue list.
export { findFormCoveredRows, type FormCoveredRow } from './lib/form-covered-inventory.js';
// Feature-Parity Directive v1.0 §1.15 — the PAdES document seal (dark unless a provider is bound).
export {
  DOCUMENT_SEAL_SIGNING_PROVIDER,
  DOCUMENT_SEAL_TIMESTAMP_SOURCE,
  type DocumentSealIdentity,
  type DocumentSealSigningProvider,
  type DocumentSealTimestampSource,
} from './lib/ports/document-seal.port.js';
export {
  DocumentSealService,
  EXECUTED_DOCUMENT_SEALED,
  MAX_SEAL_ATTEMPTS,
  sealedPdfBytes,
  type DocumentSealStatus,
  type DocumentSealSummary,
  type ExecutedDocumentSealedPayload,
} from './lib/document-seal/document-seal.service.js';
export { sealPdf, DocumentSealPdfError, type PadesLevel, type PadesSealResult } from './lib/document-seal/pades.js';
export { certificateFacts, DocumentSealCmsError, signatureFromVendorCms } from './lib/document-seal/cms.js';
export {
  EXECUTED_ARTIFACT_CUSTODY_PORT,
  EXECUTED_ARTIFACT_CUSTODY_EVENT_TYPE,
  type ExecutedArtifactCustodyPort,
} from './lib/ports/executed-artifact-custody.port.js';
export {
  SignArtifactCustodyRepository,
  type CustodyArtifactKind,
  type CustodyColumns,
  type CustodyValidationRows,
  type ExecutedArtifactSummary,
  type PendingCertificateArtifact,
  type PendingExecutedArtifact,
} from './lib/artifact-custody.repository.js';
export {
  SIGNER_ATTESTED_NAME_PORT,
  type SignerAttestedNamePort,
  type SignerAttestedNameQuery,
} from './lib/ports/signer-attested-name.port.js';
// M-A6 §2.2 × M-A5 §3.4 — default binding: HOSTED attested name from the disclosure acceptance.
export { PrismaSignerAttestedNameAdapter } from './lib/prisma-signer-attested-name.adapter.js';
export {
  CHECKBOX_GROUP_RULES,
  SIGNER_NAME_MODES,
  evaluateSignerFieldRules,
  isPaymentField,
  isServerFilledName,
  PAYMENT_FIELD_TYPE,
  PROFILE_TEXT_FIELD_TYPES,
  PROFILE_TEXT_MAX,
  isProfileTextField,
  profileTextValueRefusal,
  type ProfileTextFieldType,
  type CheckboxGroupRule,
  type SignerNameMode,
  type FieldRuleRow,
  type FieldRuleViolation,
} from './lib/domain/field-rules.js';
export {
  EVENT_PUBLISHER_PORT,
  LocalEventPublisher,
  type EventPublisherPort,
  type EsignDomainEvent,
} from './lib/ports/event-publisher.port.js';
export { OutboxService } from './lib/outbox.service.js';
export { OutboxDeliveryService, type DeliveryBatchResult } from './lib/outbox-delivery.service.js';
export { backoffMs } from './lib/outbox-backoff.js';
export {
  ESIGN_LIFECYCLE_EVENT_VERSION,
  toLifecycleEvent,
  type EsignLifecycleEvent,
  type EsignLifecycleEventArtifactRefs,
  type OutboxRowForLifecycleEvent,
} from './lib/ports/lifecycle-event.js';
export {
  WEBHOOK_DELIVERY_PORT,
  type WebhookDeliveryPort,
  type WebhookDeliveryResult,
} from './lib/ports/webhook-delivery.port.js';
export {
  EVIDENCE_MANIFEST_SIGNER_PORT,
  SoftwareEvidenceManifestSigner,
  KMS_SIGNATURE_ALGORITHM_PREFIX,
  canonicalEvidenceManifestBytes,
  isKmsEvidenceSigningAlgorithm,
  kmsEvidenceAlgorithmHash,
  verifyKmsEvidenceSignatureWithPublicKey,
  type EvidenceManifestSignerPort,
  type EvidenceManifest,
  type EvidenceArtifactHash,
  type EvidenceArtifactHashSource,
  type KmsEvidenceSigningAlgorithm,
  type SignedEvidenceManifest,
} from './lib/ports/evidence-manifest-signer.port.js';
// SX-1 — insert-only executed artifacts + their independent ledger hash record.
export {
  EXECUTED_DOCUMENT_RECORDED,
  EXECUTION_CERTIFICATE_RECORDED,
  EXECUTED_ARTIFACT_INTEGRITY_CONFLICT,
  EXECUTED_DOCUMENT_REISSUED,
  EXECUTION_CERTIFICATE_REISSUED,
  ExecutedArtifactIntegrityConflictError,
  ExecutedArtifactLedgerMismatchError,
  type ExecutedArtifactKind,
  type ExecutedArtifactLedgerMismatchReason,
} from './lib/domain/executed-artifact-integrity.js';
export {
  generateSigningToken,
  hashSigningToken,
  signingSessionExpiresAt,
  SIGNING_TOKEN_BYTES,
  SIGNING_SESSION_TTL_MS,
} from './lib/signing-token.js';
export { computeEventHash, verifyEventChain, type EventHashInput, type ChainEventRow, type ChainRedactionRow, type ChainVerification } from './lib/hash-chain.js';
export {
  EnvelopeNotFoundError,
  EnvelopeIllegalTransitionError,
  EnvelopeAlreadyExecutedError,
  SignerNotFoundError,
  SigningSessionInvalidError,
  SigningSessionExpiredError,
  DisclosureNotAcceptedError,
  SignatureFieldIncompleteError,
  SignatureFieldValueRefusedError,
  SenderFieldPassthroughRefusedError,
  EsignIdempotencyConflictError,
  EnvelopeAmbiguousError,
  ReminderNotAllowedError,
  SignerNotYetEligibleError,
  DisclosureVersionInvalidError,
  SignerAccessCodeRequiredError,
  SignerAccessCodeLockedError,
  DelegationRefusedError,
  type DelegationRefusal,
  EnvelopeCorrectionInProgressError,
} from './lib/domain/errors.js';
// Feature-Parity directive (2bd74ca5) §1.9 — the per-recipient access code.
export {
  ACCESS_CODE_MIN_LENGTH,
  ACCESS_CODE_MAX_LENGTH,
  MAX_ACCESS_CODE_ATTEMPTS,
  ACCESS_CODE_VERIFIED_EVENT,
  ACCESS_CODE_FAILED_EVENT,
  ACCESS_CODE_LOCKED_EVENT,
  normalizeAccessCode,
  hashAccessCode,
  verifyAccessCode,
} from './lib/domain/access-code.js';
// Aramo Sign launch — server-held disclosure, lifecycle notifications, sender lookup.
export {
  CURRENT_DISCLOSURE_VERSION,
  currentDisclosure,
  findDisclosure,
  listDisclosures,
  DISCLOSURE_V2_TEXT,
  type DisclosureVersion,
} from './lib/domain/disclosure.js';
export {
  EnvelopeNotificationService,
  ENVELOPE_NOTIFICATION_SERVICE,
  EXECUTED_ACCESS_TTL_DAYS_DEFAULT,
} from './lib/envelope-notification.service.js';
export { SENDER_DIRECTORY_PORT, type SenderDirectoryPort, type SenderContact } from './lib/ports/sender-directory.port.js';
// D-7(b) (LOCKED) R-6 / S5 — the organization facts and the verified-email facts libs/sign reads through ports
// (bound in sign-service: org-service contracts; the verified-email port's interim in-process adapter).
export { SIGN_ORG_FACTS_PORT, type SignOrgFactsPort, type SignTenantUser, type SignConvenienceLifecycle } from './lib/ports/sign-org-facts.port.js';
export { SIGN_VERIFIED_EMAIL_PORT, type SignVerifiedEmailPort } from './lib/ports/sign-verified-email.port.js';
export { STORAGE_ACCOUNTING_PORT, type StorageAccountingPort } from './lib/ports/storage-accounting.port.js';

// Sign Unified Product S-2 — the one Sign base-URL setting.
export { signBaseUrl, DEFAULT_SIGN_BASE_URL } from './lib/sign-base-url.js';
// Sign Unified Product S-4 — the Sign-owned application registry and installations.
export {
  SignIntegrationRepository,
  type InstallationGrant,
  type SignApplicationRow,
  type SignInstallationRow,
  type SignCredentialRow,
  type SignAccessTokenRow,
  type SignRoleMappingRow,
  type InstallationWithApp,
  type InstallationFull,
  type InstallationListed,
  SignWebhookRepository,
  type SignWebhookSubscriptionRow,
  type SignWebhookDeliveryRow,
  // Public API Phase 1 (R-2) — user grants, authorization codes, refresh tokens.
  SignUserGrantRepository,
  SignApiRateRepository,
  SignAgentRepository,
  type SignAgentConfirmationRow,
  type SignAgentDownloadLinkRow,
  deleteUserGrantsIn,
  type SignUserGrantRow,
  type UserGrantWithApp,
  type SignAuthorizationCodeRow,
  type SignRefreshTokenRow,
  type CodeRedemption,
  type RefreshRotation,
} from './lib/integration.repository.js';
// Sign Unified Product S-7 — the recipient inbox (refinement B).
export { RecipientInboxRepository, RECIPIENT_SESSION_TTL_MS, RECIPIENT_COPY_TTL_MS, type RecipientInboxRow } from './lib/recipient-inbox.repository.js';
// Aramo Sign W2 — inbox discovery (verified current email) and the opaque discovered-item handle.
export {
  type RecipientInboxEntry,
  type VerifiedEmailProof,
} from './lib/recipient-inbox.repository.js';
export {
  INBOX_HANDLE_KEY_ENV,
  INBOX_HANDLE_TTL_MS,
  inboxHandleKey,
  isUuid,
  mintInboxHandle,
  openInboxHandle,
  type InboxHandleClaims,
} from './lib/inbox-handle.js';
export { canonicalSignEventType } from './lib/event-type.js';
export { SigningInvitationService, SIGNING_INVITATION_MAX_ATTEMPTS } from './lib/signing-invitation.service.js';
// Aramo-Sign-Personal-Free-Launch-Directive-v1_1-LOCKED §6.4 — abuse reports.
export {
  AbuseReportService,
  ABUSE_REPORT_NOTE_MAX,
  ABUSE_REPORT_OUTCOMES,
  ABUSE_REPORT_REASONS,
  DEFAULT_ABUSE_REPORT_CONFIG,
  abuseReportConfig,
  abuseReporterKey,
  emailDomainOf,
  isAbuseReportReason,
  weighReport,
  type AbuseReportConfig,
  type AbuseReportContext,
  type AbuseReportOutcome,
  type AbuseReportReason,
  type AbuseReportView,
  type AbuseReportWeight,
  type RecordAbuseReportResult,
} from './lib/abuse-report.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5 (S4b) — the Personal risk state is Sign's:
// PersonalRiskService (moved from @aramo/identity), its send gate, and the audit port sign-service binds.
export {
  PersonalRiskService,
  PERSONAL_RISK_AUDIT,
  PERSONAL_RISK_EVENT_TYPES,
  type PersonalRiskAudit,
  type PersonalRiskAuditEvent,
  type PersonalRiskEventType,
  TENANT_RISK_STATES,
  evaluatePersonalSend,
  stepUpOutstanding,
  type PhoneStepUpCodeStart,
  type PhoneStepUpCodeCheck,
  restrictionInForce,
  sendLocation,
  SEND_LOCATION_YOUNG_ACCOUNT_DAYS,
  type SendLocation,
  type TenantRiskStateValue,
  type TenantRiskStateView,
  type PersonalSendRefusal,
  type PersonalSendVerdict,
} from './lib/personal/personal-risk.service.js';

// Aramo Sign Mobile — notification feed, devices, preferences, push (M-A3 §1, §2, §9).
export * from './lib/notifications/index.js';

// SIGN-FREE-PARITY-1 S6 — connected cloud storage accounts and pending OAuth connects.
export {
  SignCloudStorageRepository,
  type CloudOwner,
  type CloudConnectionRow,
  type CloudOAuthStateRow,
  type CloudTokenWrite,
  type CloudAutoSaveRow,
  type CloudAutoSaveStatus,
  type CloudSavedBy,
  type CloudSavedCopyRow,
  type CloudSavedCopyWrite,
} from './lib/cloud-storage/sign-cloud-storage.repository.js';

// Org Microsoft SharePoint Phase 3 R-7 — the organization's SharePoint filing (tenant level).
export {
  SignSharePointRepository,
  MAX_SHAREPOINT_FILING_ATTEMPTS,
  type SharePointFilingStatus,
  type SharePointFilingRow,
  type SharePointFilingWrite,
  type SharePointFilingJobRow,
  type SharePointFiledCopyRow,
  type SharePointFiledCopyWrite,
} from './lib/cloud-storage/sign-sharepoint.repository.js';

// Aramo Sign Mobile — envelope contracts: revision preconditions, reminder limits,
// request idempotency, inbox revalidation, saved signatures, contacts (M-A2 §2.2, M-A3 §3–§9).
export {
  EnvelopeRevisionMismatchError,
  ReminderLimitError,
  InboxSigningRefusedError,
  IdempotencyKeyReuseError,
  IdempotencyRequestInProgressError,
  type ReminderLimitReason,
  type InboxSigningRefusal,
  SessionIssueRefusedError,
  AttestedNameRequiredError,
  type SessionIssueRefusal,
} from './lib/domain/envelope-contract-errors.js';
// Aramo-Sign-Unified-Product-Amendment-M-A5 — recipient kinds and the shared
// signing-recipient / current-turn rule.
export {
  RECIPIENT_KINDS,
  SIGNING_RECIPIENT_KINDS,
  COPY_DELIVERIES,
  MAX_COPY_RECIPIENTS,
  HOSTED_SESSION_TTL_MS,
  SELF_SIGN_SESSION_TTL_MS,
  COPY_DELIVERY_ISSUED_EVENT,
  HOSTED_SESSION_STARTED_EVENT,
  SELF_SIGN_SESSION_ISSUED_EVENT,
  WITNESS_ATTESTED_EVENT,
  SIGNER_DELEGATED_EVENT,
  SIGNING_RECIPIENT_WHERE,
  isWitness,
  witnessReady,
  pendingWitnessesOf,
  recipientKindOf,
  isSigningRecipient,
  isCopyRecipient,
  isLinkSigner,
  signingRecipients,
  copyRecipients,
  allSigningRecipientsSigned,
  currentTurnOf,
  currentTurnSignerId,
  mayActNow,
  awaitingYou,
  awaitingYouSteps,
  invitedAtSend,
  type RecipientKind,
  type CopyDelivery,
  type SessionOrigin,
} from './lib/domain/recipients.js';
export {
  SIGN_REMINDER_LIMITS,
  applyReminderLimits,
  envelopeReminderAvailableAt,
  nextReminderAt,
  reminderHistory,
  type ReminderLimits,
  type ReminderHistoryEntry,
} from './lib/reminder-limits.js';
// SIGN-FREE-PARITY-1 S4 — automatic reminders (cadence from @aramo/sign-client, the send verdict).
export {
  AUTO_REMINDER_CADENCE,
  SEND_RISK_VERDICTS,
  autoReminderDueAt,
  autoReminderAfterSent,
  autoReminderOnEnable,
  autoReminderVerdictAllows,
  type SendRiskVerdict,
  type AutoReminderOutcome,
} from './lib/auto-reminders.js';
export {
  SignIdempotencyRepository,
  SIGN_IDEMPOTENCY_TTL_MS,
  SIGN_IDEMPOTENCY_KEY_MAX,
  idempotencyRequestHash,
  type SignIdempotencyScope,
  type SignIdempotencyBegin,
} from './lib/sign-idempotency.repository.js';
// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — a signer's own earlier values on the same template.
export {
  SignerReuseValuesRepository,
  REUSE_SOURCE_RECIPIENT_KINDS,
  reuseSignerMatch,
  reuseSourceWhere,
  type ReuseSourceRead,
} from './lib/signer-reuse-values.repository.js';
export {
  SIGNER_VALUES_REUSED_EVENT,
  signerValuesReusedPayload,
  reusedValuesCertificateLine,
  type SignerValuesReusedPayload,
} from './lib/domain/reuse-values.js';
// M-A15 — saved signature on the web signing page (whose marks a session may use).
export {
  GuestSavedMarksRepository,
  type SavedMarksBinding,
} from './lib/guest-saved-marks.repository.js';
export {
  SignSavedSignatureRepository,
  type SavedSignatureSlot,
  type SavedSignatureKind,
  type SavedSignatureValue,
  type SavedSignatureRow,
} from './lib/sign-saved-signature.repository.js';
export { SignContactRepository, SignContactDuplicateError, contactEmailKey, type SignContactRow } from './lib/sign-contact.repository.js';
// FORMS-1 (Aramo-Sign-Forms-1-Directive-v1_0-LOCKED) — Sign Forms: the rules and the tables.
export * from './lib/forms/form-rules.js';
export { SignFormRepository, type SignFormRow, type SignFormCreate, type SignFormSettings, type SignFormResponseRow, type SignFormChallengeRow } from './lib/forms/sign-form.repository.js';
// Aramo Sign Mobile M-A12 W1-E / W1-F — the user's Sign profile, settings, app-issue
// metadata and template favorites.
export {
  SignUserProfileRepository,
  SIGN_DATE_FORMATS,
  DEFAULT_SIGN_DATE_FORMAT,
  SIGN_FIELD_SIZES,
  DEFAULT_SIGN_FIELD_SIZE,
  formatSignDate,
  resolveSignerTimeZone,
  SIGN_DATE_FALLBACK_TIME_ZONE,
  type SignDateFormat,
  type SignFieldSize,
  type SignUserProfileValue,
  type SignUserProfileRow,
  type SignUserSettingsValue,
  type SignUserSettingsWrite,
  type SignUserDataCounts,
} from './lib/sign-user-profile.repository.js';
// SIGN-FREE-PARITY-1 S7 — a user's own folders for envelopes.
export { SignUserFolderRepository, SignFolderNameTakenError, type SignFolderItemKind, type SignUserFolderRow } from './lib/sign-user-folder.repository.js';
export { RECIPIENT_INBOX_SESSION_EVENT, type IssuedRecipientSession } from './lib/recipient-inbox.repository.js';
// Privacy Notice 1.1 remediation (E-1 to E-4) — retention cleanup.
export * from './lib/retention/sign-retention.repository.js';
// Aramo-Sign-Mobile-Amendment-M-A7 §3.2 — privacy-request inventory and Sign-side execution reads/writes.
export * from './lib/privacy/sign-privacy.repository.js';
// Aramo-Sign-Domain-Isolation-Reconciliation-V1 §2 R-3 — the Sign-owned talent-erasure contract.
export * from './lib/privacy/sign-talent-erasure.repository.js';
// Documents Amendment A4-1 — Sign's archive of the pre-A2 render records (privacy paths only).
export * from './lib/privacy/sign-legacy-render-archive.repository.js';
export * from './lib/privacy/sign-legacy-render-erasure.js';
// Retention and Purge directive (ebd41d99) R-14/LD-8 — the purge lifecycle event.
export {
  SIGN_ENVELOPE_PURGE_EVENT_TYPE,
  type EsignPurgeEventFields,
  type EsignPurgeReason,
  type EsignPurgeState,
} from './lib/ports/event-publisher.port.js';

// Retention and Purge directive (ebd41d99) — DocuSign-parity retention and purge.
export {
  SignPurgeRepository,
  PURGE_LEVELS,
  PURGE_ELIGIBLE_STATUSES,
  PURGE_QUEUE_DAYS,
  RETENTION_DAYS_MIN,
  RETENTION_DAYS_MAX,
  PII_PAYLOAD_KEYS,
  PURGED_EVENT,
  // Feature-Parity §1.13 — the reports' audit export masks a purged subject with it.
  PURGED_TEXT,
  PURGE_QUEUED_EVENT,
  PURGE_DEQUEUED_EVENT,
  isPurgeLevel,
  purgeStateFor,
  type PurgeLevel,
  type RetentionPolicy,
  type EnvelopePurgeStatus,
  type QueueOutcome,
  type DueEnvelope,
  type PurgeObjectsReport,
  type ExecuteOutcome,
} from './lib/retention/sign-purge.repository.js';
// Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.10 — per-organization branding
// (storage, validation and the certificate branding port).
export {
  SignBrandingRepository,
  type StoredBranding,
  type StoredBrandingLogo,
  type BrandingLogoBytes,
  type BrandingSettingsInput,
} from './lib/branding/sign-branding.repository.js';
export {
  BRANDING_DISPLAY_NAME_MAX,
  BRANDING_LOGO_MAX_BYTES,
  BRANDING_LOGO_MAX_PIXELS,
  BRANDING_LOGO_MIN_PIXELS,
  normalizeBrandColor,
  normalizeDisplayName,
  readableTextOn,
  sniffBrandingImage,
  validateBrandingLogo,
  type BrandingLogoType,
  type LogoRejection,
  type SniffedImage,
} from './lib/branding/branding-validation.js';
export { SIGN_BRANDING_PORT, type CertificateBranding, type SignBrandingPort } from './lib/ports/sign-branding.port.js';
// Feature-Parity Directive v1.0 §1.18 — RFC 3161 trusted timestamps.
export {
  TRUSTED_TIMESTAMP_PORT,
  type TrustedTimestampPort,
  type TrustedTimestampToken,
} from './lib/ports/trusted-timestamp.port.js';
export {
  TrustedTimestampService,
  type TrustedTimestampStatus,
  type TrustedTimestampSubjectKind,
  type TrustedTimestampView,
} from './lib/trusted-timestamp/trusted-timestamp.service.js';
export {
  OID_SHA256,
  Rfc3161Error,
  buildTimeStampRequest,
  nonceValue,
  verifyTimeStampResponse,
  type TimeStampRequestInput,
  type VerifiedTimeStamp,
  type VerifyExpectations,
} from './lib/trusted-timestamp/rfc3161.js';

// Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.7 / §1.8 / §1.9 (Amendment A1)
// — SMS and WhatsApp delivery and SMS one-time-code recipient verification (dark).
export {
  OUTBOUND_MESSAGING_PORT,
  MESSAGING_CHANNELS,
  type MessagingChannel,
  type MessagePurpose,
  type OutboundMessage,
  type OutboundMessageVariant,
  type OutboundMessagingPort,
  type OutboundSendResult,
} from './lib/ports/outbound-messaging.port.js';
export {
  NoopSignUsageRecorder,
  SIGN_ID_VERIFICATION_ATTEMPT_METER,
  SIGN_KBA_ATTEMPT_METER,
  SIGN_USAGE_RECORDER_PORT,
  SIGN_USAGE_UNITS,
  type SignUsageRecord,
  type SignUsageRecorderPort,
  type SignUsageUnit,
} from './lib/ports/usage-recorder.port.js';
export { SIGNER_LINK_MESSAGING_PORT, type SignerLinkMessage, type SignerLinkMessagingPort } from './lib/ports/signer-link-messaging.port.js';
export * from './lib/messaging/messaging-rules.js';
// PHONE-AT-SIGNUP-1 (LOCKED) B1 — the internal signup-SMS route contract (org-service → sign-service) moved to
// @aramo/identity-contracts (D-7(b) D-5: the caller is org-service, which may not import this Sign lib).
export {
  SignMessagingRepository,
  type DeliveryStatus,
  type LedgerAppend,
  type NewDelivery,
  type OtpChallengeStatus,
  type RecipientMessagingRow,
  type SuppressedReason,
} from './lib/messaging/sign-messaging.repository.js';
// SMS-CONSENT-1 — the organization certification, a user's own number and consent, their codes.
export {
  SignSmsConsentRepository,
  type SmsCertificationRow,
  type UserSmsConsentRow,
  type UserSmsCodeRow,
  type UserSmsCodeStatus,
} from './lib/messaging/sign-sms-consent.repository.js';
// Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.9 + Amendment A1 — recipient
// identity verification (government ID via Stripe Identity; KBA port, disabled). DARK.
export {
  IDENTITY_VERIFICATION_PORT,
  DisabledIdentityVerificationAdapter,
  IdentityVerificationUnavailableError,
  IdentityVerificationWebhookSignatureError,
  type IdentityVerificationPort,
  type IdentityVerificationProviderKey,
  type IdentityVerificationOutcome,
  type IdentityVerificationResult,
  type IdentityVerificationWebhookEvent,
  type IdentityVerificationWebhookRejection,
  type StartIdentityVerificationInput,
  type StartedIdentityVerification,
} from './lib/identity-verification/identity-verification.port.js';
export {
  StripeIdentityAdapter,
  STRIPE_IDENTITY_API_VERSION,
  stripeIdentityResult,
  verifyStripeIdentitySignature,
} from './lib/identity-verification/stripe-identity.adapter.js';
export {
  KBA_PORT,
  DisabledKbaAdapter,
  KbaUnavailableError,
  kbaProviderFromEnv,
  type KbaPort,
  type KbaQuestion,
  type KbaSubject,
  type KbaOutcome,
  type StartedKbaQuiz,
} from './lib/identity-verification/kba.port.js';
// Sign usage metering (Amendment A3): the identity-verification recorder shape was unified into
// the ONE SIGN_USAGE_RECORDER_PORT above (./lib/ports/usage-recorder.port.js).
export { nameTokens, verifiedNameMatches } from './lib/identity-verification/name-match.js';
export {
  IDENTITY_VERIFICATION_METHODS,
  IDENTITY_VERIFICATION_STARTED_EVENT,
  IDENTITY_VERIFIED_EVENT,
  IDENTITY_VERIFICATION_FAILED_EVENT,
  IDENTITY_VERIFICATION_CANCELLED_EVENT,
  IDENTITY_VERIFICATION_LOCKED_EVENT,
  ID_VERIFICATION_MAX_ATTEMPTS_DEFAULT,
  SignerIdentityVerificationLockedError,
  SignerIdentityVerificationRequiredError,
  assertIdentityVerificationCleared,
  idVerificationMaxAttempts,
  identityVerificationProviderFromEnv,
  type IdentityVerificationMethod,
} from './lib/identity-verification/identity-gate.js';
export {
  IdentityVerificationService,
  identityVerificationReturnUrl,
  type IdentityVerificationState,
  type IdentityVerificationStatusView,
  type IdentityVerificationStartView,
  type IdentityWebhookOutcome,
} from './lib/identity-verification/identity-verification.service.js';

// Aramo Sign 1.14 (Feature-Parity directive §1.14, R-6) — payment collection through Stripe
// Connect: the vendor-neutral port and the payment records. Dark until enabled.
export {
  SIGN_PAYMENT_PROVIDER_PORT,
  PaymentProviderRefusedError,
  PaymentProviderUnavailableError,
  PaymentWebhookSignatureError,
  type PaymentProviderPort,
  type PaymentAccountState,
  type PaymentCheckoutRequest,
  type PaymentCheckoutState,
  type PaymentRefundRequest,
  type PaymentRefundState,
  type PaymentChargeState,
  type VerifiedPaymentEvent,
} from './lib/ports/payment-provider.port.js';
export {
  SignPaymentRepository,
  SignPaymentStateError,
  PAYMENT_CHECKOUT_STARTED,
  PAYMENT_SUCCEEDED,
  PAYMENT_FAILED,
  PAYMENT_REFUND_REQUESTED,
  PAYMENT_REFUNDED,
  PAYMENT_REFUND_FAILED,
  PAYMENT_LEDGER_EVENT_TYPES,
  formatPaymentAmount,
  paymentReceiptText,
  type SignPaymentStatus,
  type SignPaymentAccountRow,
  type SignPaymentRow,
  type SignPaymentRefundRow,
} from './lib/payments/sign-payment.repository.js';
// Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.16 / §1.19 under Amendment A1 —
// vendor-neutral QES and India e-stamp ports and workflows (dark; disabled adapters only).
export {
  QES_SIGNING_PORT,
  QES_HASH_ALGORITHM_SHA256_OID,
  DisabledQesSigningAdapter,
  QesProviderError,
  QesProviderNotConfiguredError,
  type QesSigningPort,
  type QesSignerHint,
  type QesBeginIdentityInput,
  type QesCompleteIdentityInput,
  type QesCredential,
  type QesBeginSignatureInput,
  type QesSignHashInput,
  type QesSignatureResult,
} from './lib/ports/qes-signing.port.js';
export {
  ESTAMP_PORT,
  DisabledEstampAdapter,
  EstampProviderNotConfiguredError,
  type EstampPort,
  type EstampOrderInput,
  type EstampOrderResult,
  type EstampOrderStatus,
  type EstampCertificateResult,
} from './lib/ports/estamp.port.js';
export { RegulatedSigningStateError, RegulatedSigningValidationError } from './lib/regulated/regulated-errors.js';
export {
  RSA_SHA256_SIGNATURE_OID,
  certificateChainSha256,
  isParsableChain,
  qesSigningDigest,
  signerCertificateSummary,
  verifyQesSignature,
  type CertificateSummary,
} from './lib/regulated/qes-evidence.js';
export { assertQesSatisfied } from './lib/regulated/qes-guard.js';
export {
  QesWorkflowService,
  QES_EVENT,
  QES_SIGNATURE_LEVELS,
  QES_STATES,
  qesView,
  type QesSignatureLevel,
  type QesState,
  type QesSignatureView,
  type QesStepResult,
  type QesSessionRef,
} from './lib/regulated/qes-workflow.service.js';
export {
  EstampWorkflowService,
  ESTAMP_EVENT,
  ESTAMP_STATES,
  INDIA_STATE_CODES,
  estampView,
  parseEstampRequest,
  type EstampState,
  type EstampRequestInput,
  type EstampOrderView,
  type EstampPollResult,
  type StoredEstampCertificate,
} from './lib/regulated/estamp-workflow.service.js';
// SIGN-CORRECT-1 (LOCKED 6cb97ccd) — correct a sent envelope's recipients.
export { CorrectionRefusedError, RECIPIENT_CORRECTED_EVENT, RECIPIENT_REMOVED_EVENT, RECIPIENT_ADDED_EVENT, type CorrectionFieldInput, type CorrectionInputOperation, type CorrectionResult } from './lib/envelope-correction.js';
// SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — the correction pause.
export { CorrectionPausedByOtherError, CorrectionPauseEndedError, CorrectionNotAllowedError, CORRECTION_STARTED_EVENT, CORRECTION_CANCELLED_EVENT, CORRECTION_PAUSE_ENDED_EVENT, CORRECTION_FINISHED_EVENT, EXPIRY_EXTENDED_AFTER_CORRECTION_EVENT, type PauseView } from './lib/correction-pause.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-4 — the webhook event catalog and public payload.
export {
  LEGACY_WEBHOOK_EVENT_TYPES,
  PROGRESS_WEBHOOK_EVENT_TYPES,
  ALL_WEBHOOK_EVENT_TYPES,
  subscriptionWants,
  writeProgressEvent,
  toPublicWebhookPayload,
  type PublicWebhookPayloadV1,
  type WebhookPayloadVersion,
} from './lib/public-events.js';
// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-6 — who an action came through.
export { runAsIntegration, currentIntegrationActor, type IntegrationActor } from './lib/integration-actor.js';
