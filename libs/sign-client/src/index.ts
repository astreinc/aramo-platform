// @aramo/sign-client — the Sign rules that must run on the device
// (Aramo-Sign-Client-Rule-Consolidation-Directive-v1_0-LOCKED §1 G-3, §4 C2).
//
// Pure TypeScript ESM: no React, no React Native, no DOM, no `node:*`, no Buffer, no
// Prisma, no Nest, and no npm dependency (nx module boundary: type:client-shared). One
// copy, imported by apps/sign-web, mobile/sign and libs/sign (the server). Its one repo
// import is @aramo/sign-fields, the field catalog (FIELD-PARITY-1 P1-1).
//
// Relative imports carry the `.js` suffix (the repo's nodenext rule). Metro resolves them
// to the `.ts` source through mobile/sign/metro.config.js; Jest through moduleNameMapper.

export {
  SIGN_DATE_FORMATS,
  DEFAULT_SIGN_DATE_FORMAT,
  SIGN_DATE_FALLBACK_TIME_ZONE,
  SIGN_DATE_PREVIEW_NOTE,
  formatSignDate,
  resolveSignerTimeZone,
  localTimeZone,
  signDatePreview,
  type SignDateFormat,
} from './lib/sign-date.js';
export {
  SIGNER_NAME_MODES,
  CHECKBOX_GROUP_RULES,
  CHECK_FIELD_TYPES,
  PAYMENT_FIELD_TYPE,
  PROFILE_TEXT_FIELD_TYPES,
  PROFILE_TEXT_MAX,
  isProfileTextField,
  profileTextValueRefusal,
  isPaymentField,
  isServerFilledName,
  evaluateSignerFieldRules,
  signerFieldUnits,
  checkboxGroupOf,
  radioChoiceClearable,
  isSignerLocked,
  type SignerFieldLike,
  type SignerFieldUnit,
  type SignerNameMode,
  type CheckboxGroupRule,
  type FieldRuleRow,
  type ProfileTextFieldType,
  type FieldRuleViolation,
} from './lib/field-rules.js';
// Field-test batch 1 SIG-11 (+A1) — profile values on the signing page (server, sign-web, app).
export {
  PROFILE_OFFER_COPY,
  SENDER_HELD_PREFILL_TYPES,
  profilePrefill,
  isPrefillTarget,
  profileOfferFor,
  profileOffers,
  senderHeldPrefills,
  type ProfilePrefill,
  type ProfilePrefillSource,
  type PrefillFieldLike,
  type PrefillMatch,
} from './lib/profile-prefill.js';
// SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — a signer's own earlier values on the same template
// (the server computes the offer; sign-web and the app render it).
export {
  REUSABLE_FIELD_TYPES,
  REUSE_OFFER_COPY,
  REUSE_VALUES_ROUTE,
  isReuseTarget,
  reuseValueAccepted,
  reusableValues,
  reuseOfferDate,
  pendingReuseValues,
  reuseBannerShown,
  isFromLastCopy,
  type ReusableFieldType,
  type ReuseSourceField,
  type ReuseTargetField,
  type ReusableValue,
  type ReuseOffer,
} from './lib/reuse-values.js';
// FINISH-LATER-1 (LOCKED) FL-6 — the recipient's Finish later words (web and app).
export { FINISH_LATER_COPY } from './lib/finish-later.js';
// TEXT-FIT-1 (LOCKED) TF-4 / TF-6 — the fit meter, edit rule and sender hint (web and app).
export { TEXT_FIT_COPY, textFitMeter, acceptTextEdit, textFitInputCap, boxFitHint, textFit, textFitFill, type TextFitMeter, type TextFitMeterField, type TextFitMeterState } from './lib/text-fit-meter.js';
// FIELD-PARITY-2 B-4 — the one visibility rule (server, sign-web and the app).
export {
  fieldConditionOf,
  conditionMetBy,
  shownFields,
  isFieldShown,
  hiddenFilledFields,
  type VisibilityFieldLike,
} from './lib/field-visibility.js';
export {
  RECIPIENT_KINDS,
  SIGNING_RECIPIENT_KINDS,
  COPY_DELIVERIES,
  MAX_COPY_RECIPIENTS,
  type RecipientKind,
  type CopyDelivery,
} from './lib/recipients.js';
export {
  ENVELOPE_TRANSITIONS,
  TERMINAL_ENVELOPE_STATUSES,
  SIGNABLE_ENVELOPE_STATUSES,
  isTerminalEnvelopeStatus,
  predecessorsOf,
  EXPIRING_SOON_DAYS,
  isExpiringSoon,
  expiresInLabel,
} from './lib/envelope-lifecycle.js';
export {
  EnvelopeRevisionMismatchError,
  ReminderLimitError,
  InboxSigningRefusedError,
  IdempotencyKeyReuseError,
  IdempotencyRequestInProgressError,
  SessionIssueRefusedError,
  AttestedNameRequiredError,
  type ReminderLimitReason,
  type InboxSigningRefusal,
  type SessionIssueRefusal,
} from './lib/envelope-contract-errors.js';
export {
  SENDER_ACTION_KEYS,
  INBOX_ACTION_KEYS,
  NO_SENDER_ACTIONS,
  NO_INBOX_ACTIONS,
  senderActionsOf,
  inboxActionsOf,
  type SenderActionKey,
  type SenderActions,
  type InboxActionKey,
  type InboxActions,
} from './lib/actions.js';
export {
  ENVELOPE_SUBJECT_MAX,
  ENVELOPE_MESSAGE_MAX,
  MAX_SIGNERS,
  SIGNERS_FULL_MESSAGE,
  EMAIL_PATTERN,
  EMAIL_MAX,
  isValidEmail,
  ACCESS_CODE_MIN_LENGTH,
  ACCESS_CODE_MAX_LENGTH,
  normalizeAccessCode,
  isValidAccessCode,
  E164_PATTERN,
  isE164,
  PHONE_HINT,
  CHECKBOX_LABEL_MAX,
  CHECKBOX_GROUP_KEY_MAX,
  VOID_REASON_MAX,
  VOID_REASON_COPY,
  voidReasonProblem,
  isValidDeclineReason,
  DELEGATE_NAME_MAX,
  DELEGATE_REASON_MAX,
  isValidDelegate,
  type ReasonProblem,
  type DelegateInput,
} from './lib/validation.js';
export {
  MAX_PDF_BYTES,
  MAX_WORD_BYTES,
  WORD_COPY,
  NOT_PDF_REFUSAL,
  TOO_LARGE_REFUSAL,
  PDF_PICKER_TYPES,
  PICKER_TYPES,
  wordUploadEnabled,
  looksLikePdf,
  convertibleWordName,
  checkPickedFile,
  titleFromFilename,
  type FileCheck,
} from './lib/file-rules.js';
export {
  SENDER_FIELD_TYPES,
  ALL_FIELD_TYPES,
  FIELD_DEFAULTS,
  FIELD_SIZE_SCALE,
  isSenderFieldType,
  placeableFieldTypes,
  sizeScale,
  type SenderFieldType,
  type AnyFieldType,
  type FieldDefaults,
  type FieldSizeKey,
} from './lib/field-types.js';
// FIELD-PARITY-1 P1-1 (ruling R-4) — the one field catalog lives in @aramo/sign-fields
// (scope:shared); re-exported here so the Sign clients keep importing one library. The
// Sign-scoped FIELD_DEFAULTS above is the catalog's table for the types an envelope stores.
export {
  FIELD_CATALOG,
  FIELD_SURFACES,
  FIELD_TYPE_KEYS,
  WHEN_PAYMENTS_AVAILABLE,
  fieldTypesFor,
  isFieldTypeOn,
  isFieldTypeKey,
  isPaymentsGatedOn,
  fieldSettingsOf,
  // FIELD-PARITY-2 Phase B — the condition shape, the cross-field rule and its reasons (web and app).
  FIELD_CONDITION_WHENS,
  CONDITION_TRIGGER_TYPES,
  CONDITION_DEPTH_MAX,
  FIELD_CONDITION_REFUSAL_REASONS,
  parseFieldCondition,
  fieldConditionIssues,
  // B-7 — the editors' trigger list, starting rule and delete / retype clear (web and app).
  startingCondition,
  usableTriggerIndexes,
  CONDITION_ONE_OF_COPY,
  toggleOneOfValue,
  orphanedConditionIndexes,
  type FieldCondition,
  type FieldConditionWhen,
  type FieldConditionIssue,
  type FieldConditionRefusalReason,
  type ConditionalFieldLike,
  // FIELD-PARITY-2 A-7 — the editors' settings projection (web and app).
  editableFieldSettings,
  senderEditorSettings,
  // FIELD-PARITY-1 P3 §6 — the settings rule, the value rules and how a value prints (one copy
  // for the server and both Sign apps).
  isCircleMark,
  parseFieldSettings,
  fieldValueRefusal,
  fieldValueDisplay,
  formatChosenDate,
  formatNumberValue,
  hasFieldValue,
  isIsoDate,
  FIELD_VALIDATIONS,
  VALIDATIONS_BY_TYPE,
  OPTION_KEYS_BY_TYPE,
  NUMBER_FORMATS,
  // FIELD-PARITY-1 P3 — the app's settings sheet (NUMBER money defaults, decimals limit).
  DEFAULT_MONEY_CURRENCY,
  DEFAULT_MONEY_DECIMALS,
  NUMBER_DECIMALS_MAX,
  FIELD_TOOLTIP_MAX,
  FIELD_PLACEHOLDER_MAX,
  FIELD_FONT_SIZE_MIN,
  FIELD_FONT_SIZE_MAX,
  FIELD_DATA_NAME_PATTERN,
  DROPDOWN_CHOICES_MAX,
  MULTILINE_TEXT_MAX,
  FIELD_SETTING_REFUSAL_REASONS,
  FIELD_VALUE_REFUSAL_REASONS,
  type FieldSettings,
  type FieldOptions,
  type DropdownChoice,
  type FieldValidation,
  type FieldSettingRefusalReason,
  type FieldValueRefusalReason,
  type FieldSurface,
  type FieldCatalogEntry,
  type FieldTypeKey,
  type FieldTypeOn,
  type FieldTypeOnWhenAvailable,
  type FieldValueKind,
  type FieldFiller,
  type FieldSetting,
  type SurfaceGate,
  // FIELD-PARITY-1 P2-4 — the editors' pending-suggestion rule and reason words (web and app);
  // P2-5 / P2-6 — the upload options' words and the import-result copy.
  DETECT_LIMIT,
  pendingSuggestions,
  suggestionReasonText,
  isSuggestedFieldType,
  UPLOAD_OPTION_COPY,
  FIELD_IMPORT_WARNING_COPY,
  TEXT_TAG_HELP,
  fieldImportWarningText,
  fieldImportSummary,
  PDF_PROBLEM_COPY,
  PDF_REFUSED_FALLBACK,
  PDF_SCRIPTS_WITH_IMPORT_COPY,
  attachmentsRemovedNotice,
  pdfProblemText,
  type SuggestedFieldType,
  type PendingSuggestionLike,
  type PlacedBoxLike,
  // TEMPLATES-PARITY-1 item 6 — a field label's size inside its box (both field editors);
  // item 7a (L-4) — the PDF text-in-a-box rule the signer views follow on screen.
  FIELD_LABEL_FONT_MAX,
  FIELD_LABEL_FONT_MIN,
  fieldLabelFontSize,
  TEXT_BOX_MAX_SIZE,
  TEXT_BOX_MIN_SIZE,
  fieldTextWraps,
  signerTextFit,
  type ScreenTextFit,
} from '@aramo/sign-fields';
export {
  ROLE_LABELS,
  roleLabel,
  isWitnessable,
  witnessTargets,
  danglingWitness,
  duplicateWitness,
  type WitnessRow,
} from './lib/roles.js';
export {
  templateAccess,
  sendFeaturesOf,
  messagingOffered,
  NO_SEND_FEATURES,
  ENVELOPE_ALLOWANCE_KEY,
  STORAGE_CAPACITY_KEY,
  TEMPLATES_CAPACITY_KEY,
  planFacts,
  storageLabel,
  allowanceTermsLine,
  limitReachedCopy,
  isDailyAllowance,
  ARRANGED_PURCHASE_BLOCKED,
  ARRANGED_PURCHASE_REFUSALS,
  isArrangedPlan,
  arrangedPlanLabel,
  arrangedPurchaseRefusal,
  type TemplateAccess,
  type SendFeatures,
  type CatalogPlanLike,
  type PlanFacts,
  type LimitCopy,
} from './lib/plan.js';
export {
  FALLBACK_MESSAGE,
  ENVELOPE_CHANGED,
  ENVELOPE_NOT_AVAILABLE,
  INBOX_ITEM_CHANGED,
  SELF_SIGN_NO_REMINDERS,
  NO_PERMISSION,
  STORAGE_FULL,
  RECIPIENT_COPY,
  REFUSAL_COPY,
  SEAT_LIMIT_REASON,
  seatLimitMessage,
  reminderLimitMessage,
  isReminderStale,
  refusalMessage,
  YOUNG_ACCOUNT_LIMIT_COPY,
  type RefusalInput,
  type RefusalFormat,
} from './lib/refusal-messages.js';
// SIGN-FREE-PARITY-1 S2 — the sender's own phone step-up (copy + code rule, web and app).
export {
  PHONE_STEP_UP_REASON,
  STEP_UP_CODE_LENGTH,
  PHONE_STEP_UP_COPY,
  PHONE_STEP_UP_REFUSAL_COPY,
  offersPhoneStepUp,
  normalizeStepUpCode,
  isStepUpCode,
  type PhoneStepUpStatus,
} from './lib/phone-step-up.js';
export {
  recipientKindOf,
  isWitness,
  witnessReady,
  isSigningRecipient,
  isCopyRecipient,
  isLinkSigner,
  signingRecipients,
  copyRecipients,
  allSigningRecipientsSigned,
  currentTurnOf,
  mayActNow,
  REMOVED_SIGNER_STATUS,
  isRemovedRecipient,
  type KindRow,
  type TurnRow,
} from './lib/turn-rules.js';
// SIGN-CORRECT-1 (LOCKED 6cb97ccd) — correct a sent envelope's recipients.
export {
  MAX_CORRECTION_OPERATIONS,
  CORRECTION_REFUSAL_COPY,
  planCorrection,
  recipientMayBeCorrected,
  correctionStateRefusal,
  type CorrectionRow,
  type CorrectionEnvelope,
  type CorrectionOperation,
  type CorrectionPlan,
  type CorrectionRefusal,
  type CorrectionRefusalReason,
  type NewRecipientInput,
  CORRECTION_PAUSE_MINUTES,
  CORRECTION_HEARTBEAT_SECONDS,
  CORRECTION_EXPIRY_GRACE_HOURS,
  correctionPauseEnd,
  expiryAfterCorrection,
  CORRECTION_IN_PROGRESS_COPY,
  correctionPausedByOtherCopy,
} from './lib/correction.js';
export {
  isDraftEditable,
  PURGE_ELIGIBLE_STATUSES,
  PARTY_DELETABLE_STATUSES,
  isPurgeEligible,
  isPartyDeletable,
  isPurgeExecuted,
  isPurgeQueued,
  PENDING_SIGNER_STATUSES,
  signerMayStillSign,
  envelopeOpenForSigning,
  remindableSigners,
  sessionIssueRefusal,
  hostedSessionRefusal,
  selfSignTarget,
  type SessionIssueRefusalReason,
} from './lib/locked-rules.js';
// FIELD-PARITY-1 P3 §6 — the signer's input rules and words (sign-web guest page and the app).
export {
  SIGNER_FIELD_VALUE_COPY,
  SIGNER_FIELD_VALUE_FALLBACK,
  signerInputKind,
  isSignerEditorKind,
  signerFieldCaption,
  signerFieldTooltip,
  signerFieldPlaceholder,
  isSenderValueField,
  dropdownChoicesOf,
  fieldInputLimit,
  fieldInputHint,
  dateBoundsOf,
  numberPrefixOf,
  normalizeSignerInput,
  fieldValueRefusalText,
  isFieldValueRefusalReason,
  signerValueProblem,
  signerClearRefusal,
  signerUnitMessage,
  incompleteReasonMessage,
  type SignerInputField,
  type SignerInputKind,
  type SignerClearField,
} from './lib/signer-field-input.js';
// One wording for "you may skip this field" (web signing page and the Aramo Sign app).
export { optionalMark, withOptionalMark, optionalSuffix } from './lib/optional-mark.js';
// One rule for an envelope's email subject ("Please sign: …") on web, the app and the emails.
export {
  SIGN_SUBJECT_PREFIX,
  UNTITLED_ENVELOPE,
  defaultEnvelopeSubject,
  subjectAtSend,
  followDocumentsSubject,
  isAutoSubject,
  subjectDocumentTitle,
  signatureRequestSubject,
} from './lib/envelope-subject.js';
// UAT SND-14 — who a reminder reaches now and when the next one can go (web and the app).
export {
  remindableNow,
  nextReminderAt,
  // SIGN-FREE-PARITY-1 S4 — automatic reminders: the one cadence (server and both apps) and copy.
  AUTO_REMINDER_DAY_MS,
  AUTO_REMINDER_CADENCE,
  AUTO_REMINDER_SETTABLE_STATUSES,
  AUTO_REMINDER_COPY,
  canSetAutoReminders,
  autoReminderDueAt,
  autoReminderAfterSent,
  autoReminderOnEnable,
  autoReminderStatusLine,
  type ReminderRow,
  type AutoRemindersView,
} from './lib/reminders.js';
// SIGN-FREE-PARITY-1 S7 — a user's own folders (name rule, cap and copy; web and the app).
export {
  FOLDER_NAME_MAX,
  FOLDERS_PER_USER_MAX,
  DELETED_FOLDER,
  FOLDER_COPY,
  folderMovedMessage,
  normalizeFolderName,
  folderNameRefusal,
  canCreateFolder,
  isUserFolderId,
  type FolderNameRefusal,
  type FolderCopyKey,
} from './lib/folders.js';
// APP-DELETED-1 — the sender's Deleted folder: delete / restore copy and routes (web and the app).
export {
  ENVELOPE_DELETE_COPY,
  envelopeDeleteRoute,
  envelopeRestoreRoute,
  type EnvelopeDeleteCopyKey,
} from './lib/envelope-delete.js';
// APP-DELETED-1 A2 — the envelope purge: levels, confirm word, copy, banner line and routes.
export {
  PURGE_LEVELS,
  PURGE_CONFIRM_WORD,
  PURGE_COPY,
  purgeLevelLabel,
  purgeConfirmed,
  purgeBannerLine,
  envelopePurgeRoute,
  envelopeDequeuePurgeRoute,
  type PurgeLevel,
  type PurgeStateView,
} from './lib/purge.js';
// LIST-SELF-SIGN-1 — how Sign on a sent-envelope list row starts signing (web and the app).
export { listSignRoute, type ListSignRoute, type ListSignRow } from './lib/list-sign-route.js';
// SIGN-FREE-PARITY-1 S3 — the signer's one-time code (SMS or email): copy, routes, refusals.
export {
  EMAIL_CODE_OPTION,
  SIGNER_CODE_COPY,
  SIGNER_CODE_LOCKED,
  SIGNER_CODE_ROUTE,
  signerCodeMethodOf,
  signerCodeSendRefusal,
  signerCodeVerifyRefusal,
  type SignerCodeCopy,
  type SignerCodeMethod,
} from './lib/signer-code.js';
// SIGN-FREE-PARITY-1 S6 — cloud storage import and export (providers, names, copy).
export {
  CLOUD_PROVIDERS,
  CLOUD_PROVIDER_LABELS,
  CLOUD_PROVIDER_FEATURE_KEYS,
  CLOUD_EXPORT_FOLDER,
  CLOUD_STORAGE_COPY,
  CLOUD_STORAGE_REFUSAL_COPY,
  isCloudProvider,
  cloudProvidersOf,
  cloudConnectResultOf,
  signedCopyName,
  type CloudProviderId,
  type CloudConnectResult,
} from './lib/cloud-storage.js';
// SMS-CONSENT-1 — consent for texts to signers: the wording and its versions, the signer code
// text, the API shapes, the refusal copy and the send-flow rule (server, sign-web and the app).
export { SIGNER_VERIFIED_NUMBER_LABEL, SIGNER_VERIFIED_NUMBER_DESTINATION } from './lib/sms-consent.js';
export {
  SMS_CERTIFICATION_WORDING_VERSION,
  SMS_CERTIFICATION_WORDING,
  SMS_CONSENT_WORDING_VERSION,
  SMS_CONSENT_WORDING,
  SIGNER_SMS_CODE_TEXT,
  signerSmsCodeText,
  SMS_CONSENT_CHANNELS,
  isSmsConsentChannel,
  SMS_NOT_IN_PLAN_REASON,
  SMS_CONSENT_NOT_CERTIFIED_REASON,
  SMS_NOT_CERTIFIED_NOTE,
  SMS_CONSENT_REFUSAL_COPY,
  SMS_CONSENT_COPY,
  smsSendOptionsState,
  type SmsConsentChannel,
  type SmsCertificationView,
  type UserSmsConsentView,
  type UserSmsCodeSent,
  type SenderSmsCertification,
} from './lib/sms-consent.js';

// FIXED-PREVIEW-1 — the fixed-form preview wording (web + app).
export {
  FIXED_FORM_PREVIEW_NOTE,
  isFixedFormPreview,
  // TEMPLATES-PARITY-1 item 1 (L-1) — the one template grouping rule (server, web and app).
  TEMPLATE_SECTION_LABELS,
  templateSection,
  type TemplateSection,
} from './lib/template-preview.js';

// WEB-DELETED-1 WD-3 — the Deleted page's two groups (web + app).
export { DELETED_GROUPS_COPY, type DeletedGroupsCopyKey } from './lib/deleted-groups.js';

// WEB-AGREEMENTS-1 WA-1 — the ONE Agreements list rule (web + app).
export {
  CHIP_FILTERS,
  DEFAULT_RANGE,
  EMPTY_STATE,
  FILTERS,
  FILTER_HEADING,
  FILTER_LABEL,
  RANGES,
  RANGE_LABEL,
  SORTS,
  SORT_LABEL,
  asListFilter,
  asListRange,
  awaitingYou,
  countFor,
  filterAgreements,
  filterFromLegacyTab,
  inRange,
  inboxItemToSign,
  isUpcomingItem,
  listHeading,
  matchesFilter,
  matchesSearch,
  mergeAgreements,
  needsMe,
  needsSignatureSummary,
  pillFor,
  secondaryLine,
  receivedStatusText,
  selfSignNow,
  sortAgreements,
  statusIcon,
  tileTone,
  upcoming,
  type AgreementInboxInput,
  type AgreementLocalDraftInput,
  type AgreementReceivedInput,
  type AgreementRow,
  type AgreementSentInput,
  type ListFilter,
  type ListRange,
  type ListSort,
  type StatusIcon,
} from './lib/agreements.js';

// WEB-DELETED-1 A2 — why Delete is not offered (web + app).
export { SIGN_SOURCE_APPLICATION, deleteBlockMessage, deleteBlockReason, type DeleteBlockReason } from './lib/envelope-delete.js';
// UAT Ap-493 (SIGN-CORRECT-1 UAT correction) — one activity wording for web and app.
export { EVENT_LABELS, eventLabel } from './lib/event-labels.js';
// P0-HONESTY-1 — the one true wording for settings and privacy screens (web + app).
export {
  recipientVerificationCopy,
  NOTIFICATIONS_EMAIL_COPY,
  NOTIFICATIONS_PUSH_IN_APP_COPY,
  PUSH_UNAVAILABLE_COPY,
  AUDIT_COPY,
  PRIVACY_REPLY_COPY,
  PRIVACY_STATUS_COPY,
} from './lib/honesty-copy.js';
