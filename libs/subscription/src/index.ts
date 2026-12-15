export { SubscriptionModule } from './lib/subscription.module.js';
// D-7(b) (LOCKED) R-6 + R-7 — the organization facts the commercial services read through the hosting app's binding.
export {
  COMMERCIAL_ORG_DIRECTORY,
  CommercialOrgDirectoryMethodUnavailableError,
  CommercialOrgDirectoryUnboundError,
  commercialTenant,
  commercialTenantNames,
  requireCommercialOrg,
  requirePlatformRoles,
  type CommercialOperatorRoles,
  type CommercialOrgDirectory,
  type CommercialPlatformRoles,
  type CommercialPlatformRoleWrite,
  type CommercialPlatformSubject,
  type CommercialTenantFacts,
  type CommercialUserFacts,
} from './lib/commercial/commercial-org-directory.port.js';
// CCP-A4 (MP-A2 N-6, N-10, N-11) — the closed product registry and the explicit product context.
export {
  BASE_COMPOSITION,
  PRODUCT_KEYS,
  ProductContextError,
  PRODUCT_CAPABILITIES,
  SIGN_PRODUCT_KEY,
  assertProductKey,
  isProductKey,
  productOfMeteredKey,
  type CompositionRole,
  type ProductKey,
} from './lib/product-registry.js';
export {
  AllowanceService,
  thresholdOf,
  type AllowanceReadResult,
  type AllowanceStatus,
  type AllowanceThreshold,
  type AllowanceUnavailableReason,
  type AllowanceWindowStatus,
  DAY_WINDOW_MS,
  type ReserveResult,
  type UnsubscribedState,
  subscriptionSends,
} from './lib/allowance.service.js';
// Aramo Sign launch — subscription lifecycle + billing provider.
export {
  BILLING_PROVIDER_COMMAND_PORT,
  BILLING_PROVIDER_PORT,
  type BillingAccountDetails,
  type BillingProviderCommandPort,
  type ProviderCheckoutSessionState,
  BillingProviderUnavailableError,
  BillingWebhookSignatureError,
  type BillingProviderPort,
  type CheckoutSessionRequest,
  type ProviderSubscriptionState,
  type VerifiedBillingEvent,
} from './lib/billing/billing-provider.port.js';
export {
  StripeBillingProvider,
  STRIPE_API_VERSION,
  stripeCheckoutSessionState,
  stripeEventCheckoutSessionRef,
  stripeEventSubscriptionRef,
  stripeSubscriptionState,
  verifyStripeSignature,
} from './lib/billing/stripe-billing.provider.js';
// Stripe API Upgrade directive v1.0 §4 Q2 — the explicit live-billing switch.
export { SIGN_STRIPE_LIVE_BILLING_FLAG, liveStripeBillingEnabled, liveStripeBillingHeld } from './lib/billing/live-billing-switch.js';
// CCP-C3 — the read-only provider port, its GET-only Stripe adapter and the read-through status service.
export {
  BILLING_PROVIDER_ADJUSTMENT_PORT,
  type BillingProviderAdjustmentPort,
  type ProviderAdjustmentEffect,
  type ProviderAdjustmentOperation,
  type ProviderAdjustmentRequest,
} from './lib/billing/billing-provider.port.js';
export {
  BILLING_PROVIDER_READ_PORT,
  type BillingProviderReadPort,
  type ProviderInvoiceState,
  type ProviderPortalConfigurationState,
} from './lib/billing/billing-provider.port.js';
export { STRIPE_READ_ADAPTER_METHODS, StripeBillingReadAdapter } from './lib/billing/stripe-billing-read.adapter.js';
export {
  BILLING_STATUS_AVAILABILITY,
  BILLING_STATUS_DEFAULT_INVOICE_LIMIT,
  BILLING_STATUS_MAX_INVOICE_LIMIT,
  BillingStatusQueryError,
  BillingStatusReadService,
  INVOICE_PAYMENT_STATES,
  PORTAL_CONFIGURATION_STATES,
  invoicePaymentState,
  type BillingPortalConfigurationStatus,
  type BillingStatusAvailability,
  type BillingStatusInvoice,
  type InvoicePaymentState,
  type PortalConfigurationState,
  type TenantBillingStatus,
} from './lib/billing/billing-status-read.service.js';
// CCP-R3 (CCP-A1 Amendment A1, LOCKED) — field authorization of tenant-specific monetary figures.
export {
  BILLING_READ_SCOPE,
  FINANCE_AMOUNT_SCOPE,
  FINANCE_AMOUNT_WITHHELD,
  INVOICE_AMOUNT_FIELDS,
  INVOICE_AMOUNT_LINK_FIELDS,
  MONETARY_ACTION_TYPES,
  PAYMENT_DUE_STATES,
  PAYMENT_OVERDUE_STATES,
  TENANT_AMOUNT_KEYS,
  financeAmountAccess,
  paymentFlags,
  withholdAuditPayloadAmounts,
  withholdChangeRequestAmounts,
  withholdMonetaryAmounts,
  withholdTenantAmounts,
  type FinanceAmountWithheld,
  // CCP-R3-W (Architect W-2 / W-3; the C4 refusal-detail residual) — the same projection boundary.
  CONTRACT_TERMS_BLOCK_KEYS,
  CONTRACT_TERMS_KEYS,
  FINANCIAL_EVIDENCE_KEYS,
  FINANCIAL_NOTE_KEYS,
  FINANCIAL_REQUEST_ACTION_TYPES,
  PROVIDER_TEXT_KEYS,
  evidenceVisible,
  isFinancialCommandKind,
  isFinancialRequestAction,
  projectApprovalNotes,
  projectChangeRequestFinance,
  withholdContractTerms,
  withholdContractTermsDeep,
  withholdEvidence,
  withholdProviderText,
  type ChangeRequestFinanceProjection,
  type ChangeRequestProjectionInput,
  type FinanceReader,
} from './lib/billing/finance-amount-withholding.js';
// CCP-R3 (TD-A7-5) — the one entitlement-without-subscription rule (C6 report and D3 alert).
export {
  RESIDUAL_AUTHORITY_SQL,
  entitlementGapSubject,
  entitlementGaps,
  type EntitlementGap,
  type EntitlementGapInput,
  type ResidualAuthorityKind,
} from './lib/billing/entitlement-subscription-gap.js';
// CCP-C5 — tax is a designed disabled state until Stripe Tax registration (no flag enables it).
export { TAX_NOT_ENABLED_REASON, taxAvailability, type TaxAvailability } from './lib/billing/tax-availability.js';
// CCP-C1 — the Stripe command outbox and the webhook inbox.
export {
  ADJUSTMENT_PARAM_KEYS,
  BILLING_COMMAND_ACTIONS,
  BILLING_COMMAND_KINDS,
  BILLING_COMMAND_KINDS_BY_ACTION,
  C4_ADJUSTMENT_COMMAND_KINDS,
  isAdjustmentCommandKind,
  type AdjustmentCommandKind,
  type AdjustmentCommandParams,
  BILLING_COMMAND_MAX_ATTEMPTS,
  BILLING_COMMAND_STATES,
  BILLING_COMMAND_TRANSITIONS,
  BILLING_COMMAND_UNCONFIRMED_STATES,
  SUBSCRIPTION_CANCEL_MODES,
  billingCommandIdempotencyKey,
  selfServiceCommandIdempotencyKey,
  canTransitionBillingCommand,
  type BillingCommandConfirmation,
  type BillingCommandKind,
  type BillingCommandState,
  type SubscriptionCancelMode,
} from './lib/billing/billing-provider-command.js';
export {
  BillingCommandError,
  BillingCommandService,
  type BillingCommandErrorCode,
  type BillingCommandListQuery,
  type BillingCommandRow,
  type DispatchTally,
  type EnqueueBillingCommandInput,
  type ReconcileTally,
} from './lib/billing/billing-command.service.js';
// CCP-C7 — tenant self-service visibility and the owner's cancel / upgrade (gated by APPROVED terms).
export {
  COMMITMENT_TERM_DETAIL,
  PRICE_CHANGE_UNDEFINED_DETAIL,
  SELF_SERVICE_ACTIONS,
  SELF_SERVICE_CANCEL_STEP,
  SELF_SERVICE_PRODUCTS,
  SELF_SERVICE_PRODUCT_REGISTRY,
  SelfServiceBillingService,
  SelfServiceRefusedError,
  type SelfServiceAction,
  type SelfServiceActionState,
  type SelfServiceCancelResult,
  type SelfServicePendingChange,
  type SelfServiceProductEntry,
  type SelfServiceRefusal,
  type SelfServiceView,
} from './lib/billing/self-service-billing.service.js';
export {
  BILLING_WEBHOOK_INBOX_STATUSES,
  BillingWebhookInboxQueryError,
  BillingWebhookInboxService,
  INBOX_MAX_AUTOMATIC_ATTEMPTS,
  type BillingWebhookInboxRow,
  type BillingWebhookInboxStatus,
  type DrainTally,
} from './lib/billing/billing-webhook-inbox.service.js';
// CCP-B3 — the read-only Subscriptions workbench and tenant Commercial tab reads (no money).
export {
  CommercialSubscriptionReadService,
  OVERVIEW_PRODUCT_KEYS,
  type EntitlementState,
  type OverviewFlag,
  type OverviewOpenRequest,
  type OverviewProduct,
  type OverviewProductKey,
  type ProductEntitlement,
  type TenantCommercialOverview,
  type WorkbenchResult,
  type WorkbenchRow,
  type WorkbenchSubscription,
} from './lib/commercial/commercial-subscription-read.service.js';
// CCP-C6 — the read-only Finance reports (renewals, outstanding payments, reconciliation).
export {
  BillingFinanceReportService,
  FINANCE_CURRENCY,
  FINANCE_SOURCES,
  INVOICE_READ_NOT_DELIVERED,
  OUTSTANDING_STATUSES,
  RENEWAL_HORIZON_DEFAULT_DAYS,
  RENEWAL_HORIZON_MAX_DAYS,
  daysUntil,
  formatReconciliationReport,
  graceStateAt,
  priceFigure,
  type DiscrepancyCode,
  type EntitledWithoutSubscription,
  type FinanceFilter,
  type GraceState,
  type HeldActivation,
  type ListPrice,
  type OtherOpenFlag,
  type OutstandingItem,
  type OutstandingReport,
  type PriceFigure,
  type ReconciledSubscription,
  type ReconciliationReport,
  type RenewalItem,
  type RenewalKind,
  type RenewalsReport,
  type UnpricedReason,
} from './lib/billing/billing-finance-report.service.js';
// CCP-D2 — revenue reporting (MRR / ARR / renewal pipeline) derived from commercial records; no ledger.
export {
  ARR_MONTHS,
  BillingRevenueReportService,
  REVENUE_BASIS,
  REVENUE_BEARING_STATUSES,
  REVENUE_BILLING_INTERVAL,
  REVENUE_EXCLUSION_REASONS,
  REVENUE_PIPELINE_DEFAULT_MONTHS,
  REVENUE_PIPELINE_MAX_MONTHS,
  classifyRevenueRow,
  computeRevenue,
  formatRevenueReport,
  monthKey,
  type RenewalBucket,
  type RevenueExclusion,
  type RevenueExclusionReason,
  type RevenueLine,
  type RevenueOptions,
  type RevenueProductLine,
  type RevenueReport,
  type RevenueSourceRow,
} from './lib/billing/billing-revenue-report.service.js';
export {
  SubscriptionLifecycleService,
  BillingRefusedError,
  BILLING_COUNTRY_NOT_SUPPORTED,
  DOMAIN_NOT_AUTHORITATIVE,
  billingCountrySupported,
  // India Billing Regions + Razorpay (directive v1.0 §4.4, §4.9, Q6) — routing and the activation guard.
  webActivationCountryOk,
  billingSegmentOf,
  type CheckoutRoute,
  checkoutTermsDocument,
  personalCheckoutDisclosure,
  businessCheckoutDisclosure,
  CHECKOUT_SUBMIT_MESSAGE_MAX,
  planMatchesTenantKind,
  PAST_DUE_GRACE_DAYS_DEFAULT,
  mapProviderStatus,
  parsePlanPrices,
  type AccountView,
  type ApplyResult,
  type BillingRefusal,
  type CatalogPlanView,
  STORAGE_CAPACITY_KEY,
  postTerminationExportDays,
  type SubscriptionView,
  type WebhookResult,
  TENANT_ACTIVATION_PENDING_MESSAGE,
  type TenantActivationState,
} from './lib/billing/subscription-lifecycle.service.js';
export { addMonthsClamped, billingPeriodAt, type BillingPeriod } from './lib/billing-period.js';
export { AramoSignStandardBusinessPlanKey, AramoSignStandardProfessionalPlanKey, AramoSignIncludedPlanKey, assertNotProduction, openDevelopmentSubscription } from './lib/development-subscription.js';
export { PrismaService as SubscriptionPrismaService } from './lib/prisma/prisma.service.js';

/** The Aramo Sign envelope allowance and the usage-stream event it writes. */
export const ESIGN_ENVELOPE_ALLOWANCE = 'sign.envelopes';
export const ESIGN_ENVELOPE_SENT_EVENT = 'sign.envelope.sent';
// Commercial Plans Amendment A1 — capacity (storage), eligibility, legal registry.
export { CapacityService, type CapacityStatus, type CapacityRefusal, type CapacityReserveResult } from './lib/capacity.service.js';
export { PLAN_ELIGIBILITY_PORT, type PlanEligibilityPort, type PlanEligibilityRule } from './lib/billing/plan-eligibility.port.js';
export {
  LEGAL_CLOCK,
  LEGAL_DOCUMENTS,
  LEGAL_DOCUMENT_REGISTRY,
  LEGAL_DOCUMENT_TITLES,
  BUSINESS_LEGAL_DOCUMENT_KEYS,
  PERSONAL_LEGAL_DOCUMENT_KEYS,
  PERSONAL_LEGAL_PREDECESSORS,
  approvedLegalDocument,
  effectiveLegalDocument,
  effectivePersonalLegalDocument,
  legalEffectiveFrom,
  legalRef,
  legalVersionStatus,
  systemLegalClock,
  type LegalClock,
  type LegalDocumentKey,
  type LegalDocumentVersion,
  type LegalVersionState,
  type LegalVersionStatus,
} from './lib/legal/legal-documents.js';
export { LegalAcceptanceService, inAppContextRef } from './lib/legal/legal-acceptance.service.js';
// Privacy Notice 1.1 remediation E-6 — account-holder change notice and delivery evidence.
export {
  LEGAL_CHANGE_CONTACT,
  LEGAL_CHANGE_MIN_NOTICE_DAYS,
  LEGAL_CHANGE_NOTICE_TEMPLATE,
  LEGAL_CHANGE_SUMMARIES,
  LegalChangeNoticeRefusedError,
  assertTemplateSendable,
  calendarDaysUntil,
  describeLegalChange,
  formatNoticeDate,
  legalChangeAudience,
  parseCalendarDate,
  renderLegalChangeNotice,
  resolveLegalChangeNotice,
  templateSha256,
  type LegalChangeLinks,
  type LegalChangeNoticeSubject,
  type LegalChangeNoticeTemplate,
  type RenderedLegalChangeNotice,
} from './lib/legal/legal-change-notice.template.js';
export {
  LegalChangeNoticeRepository,
  type EmailClaim,
  type LegalNoticeChannel,
  type LegalNoticeDeliveryStatus,
  type LegalNoticeRunCounts,
} from './lib/legal/legal-change-notice.repository.js';
export {
  LegalChangeNoticeService,
  sendErrorCode,
  type AccountHolder,
  type AccountHolderSource,
  type LegalChangeNoticeDeps,
  type LegalChangeNoticeRunOptions,
  type LegalChangeNoticeRunResult,
  type LegalNoticeMailer,
} from './lib/legal/legal-change-notice.service.js';
export {
  StaticUpcomingLegalChangeSource,
  RegistryUpcomingLegalChangeSource,
  UPCOMING_LEGAL_CHANGES,
  UPCOMING_LEGAL_CHANGE_SOURCE,
  upcomingLegalNotices,
  type UpcomingLegalChange,
  type UpcomingLegalChangeSource,
  type UpcomingLegalNotice,
} from './lib/legal/upcoming-legal-changes.js';
export { FEATURE_AVAILABILITY, FEATURE_PREVIEW, isFeatureAvailable, type FeatureAvailability } from './lib/feature-availability.js';
// COMING-SOON-1 (LOCKED d81df592) — the one "coming soon" list and the one set of feature names.
export {
  SIGN_ROADMAP,
  SIGN_FEATURE_LABELS,
  advertisingHeld,
  featureLabel,
  signComingSoon,
  type ComingSoonItem,
  type RoadmapTenantKind,
  type SignRoadmapEntry,
} from './lib/sign-roadmap.js';
// Sign Signup Amendment A1 (Organization Details, US only) §2.6 — the organization billing profile port.
export {
  ORGANIZATION_BILLING_PROFILE_PORT,
  type OrganizationBillingAddress,
  type OrganizationBillingProfile,
  type OrganizationBillingProfilePort,
  type OrganizationProfileRefusal,
} from './lib/billing/organization-billing-profile.port.js';
// Aramo-Sign-Personal-Free-Launch-Directive-v1_1-LOCKED §4 — the FREE subscription.
export {
  FreePersonalSubscriptionService,
  FreePersonalPlanKey,
  openFreePersonalInTx,
  FREE_SUBSCRIPTION_SOURCE,
  personalSignupMode,
  type EnsureFreeResult,
  type FreeSubscriptionRefusal,
  type PersonalSignupMode,
} from './lib/free-personal-subscription.js';
// CCP-A2 (Aramo-CCP-Program-Build-Directive-v1_0-LOCKED §5.1 row A2) — the commercial audit
// stream, the versioned commercial policy (fail-closed parser) and its pure boundary checks.
export {
  COMMERCIAL_POLICY_FORMAT_VERSION,
  COMMERCIAL_POLICY_KEYS,
  CommercialPolicyUnavailableError,
  canonicalJson,
  commercialPolicyChecksum,
  parseActiveCommercialPolicy,
  parseCommercialPolicyContent,
  type CommercialPolicy,
  type CommercialPolicyContent,
  type CommercialPolicyUnavailableReason,
  type CommercialPolicyVersionRecord,
} from './lib/commercial/commercial-policy.js';
export {
  CommercialPolicyInputError,
  approvalExpiresAt,
  checkSupportExtension,
  creditEscalation,
  discountEscalates,
  isApprovalExpired,
  isWithinPastDueGrace,
  pastDueGraceUntil,
  type AppliedSupportExtension,
  type CreditEscalation,
  type SupportExtensionBreach,
  type SupportExtensionCheck,
} from './lib/commercial/commercial-policy-boundaries.js';
export {
  CommercialPolicyRepository,
  type CommercialPolicyActor,
  type CommercialPolicyStatus,
  type CommercialPolicyVersionRow,
} from './lib/commercial/commercial-policy.repository.js';
export {
  COMMERCIAL_AUDIT_DEFAULT_LIMIT,
  COMMERCIAL_AUDIT_EVENT_TYPE_PATTERN,
  COMMERCIAL_AUDIT_MAX_LIMIT,
  CommercialAuditCursorError,
  CommercialAuditRepository,
  type AppendCommercialAuditEventInput,
  type CommercialAuditEventRow,
  type CommercialAuditPage,
  type CommercialAuditQuery,
} from './lib/commercial/commercial-audit.repository.js';
// CCP-A3 (PBD §5.1 row A3) — change request, approval, eligibility; the D9 attestation store.
export {
  A6_APPLICABLE_ACTIONS,
  B2_CATALOG_APPLY_ACTIONS,
  isCatalogApplicable,
  COMMERCIAL_A3_TRANSITIONS,
  COMMERCIAL_TRANSITIONS,
  COMMERCIAL_ACTIONS,
  COMMERCIAL_ACTION_TYPES,
  COMMERCIAL_CHANGE_REQUEST_KINDS,
  COMMERCIAL_CHANGE_REQUEST_STATES,
  COMMERCIAL_OPEN_STATES,
  COMMERCIAL_A6_APPLY_TRANSITIONS,
  COMMERCIAL_A9_ROLE_APPLY_TRANSITIONS,
  COMMERCIAL_C2_CONVERSION_TRANSITIONS,
  COMMERCIAL_C4_ADJUSTMENT_TRANSITIONS,
  C4_BILLING_ADJUSTMENT_ACTIONS,
  isBillingAdjustmentAction,
  type C4BillingAdjustmentAction,
  COMMERCIAL_B5R_POLICY_APPLY_TRANSITIONS,
  COMMERCIAL_ACC1_POLICY_WITHDRAW_TRANSITIONS,
  APPLY_EXPIRABLE_ACTIONS,
  isApplyExpirable,
  COMMERCIAL_REQUEST_PRODUCT_KEYS,
  COMMERCIAL_ROLE_CHANGE_ACTIONS,
  COMMERCIAL_ROLE_CHANGE_ROLE_KEYS,
  COMMERCIAL_TERMINAL_STATES,
  PLAN_TARGET_CHECKSUM_KEY,
  POLICY_TARGET_CHECKSUM_KEY,
  CommercialChangeRequestIntegrityError,
  CommercialPayloadError,
  PLAN_VERSION_ID_REQUIRED,
  // CCP-PERSONAL-ARRANGED-1 — the arrangement marker and the creation-time refusal reasons (P-4).
  ARRANGEMENT_REQUIRED_REASON,
  COMP_NOT_PERSONAL_REASON,
  FREE_REPLACEMENT_NOT_PERSONAL_REASON,
  PLAN_TENANT_KIND_MISMATCH_REASON,
  subscriptionOpenRefusal,
  type SubscriptionOpenRefusalReason,
  SUBSCRIPTION_ARRANGEMENTS,
  EXTERNAL_REF_MAX_LENGTH,
  arrangementPayloadErrors,
  isSubscriptionArrangement,
  type SubscriptionArrangement,
  canTransition,
  canTransitionFor,
  isA6Applicable,
  APPLY_SERVICE_ACTIONS,
  COMMERCIAL_A8_EXCEPTION_TRANSITIONS,
  boundedExceptionChain,
  isApplyServiceAction,
  parseRequiredChain,
  payloadChecksum,
  resolveRequiredChain,
  subjectUserOf,
  validatePayload,
  type A6ApplicableAction,
  type CommercialActionDefinition,
  type CommercialActionType,
  type CommercialChainRule,
  type CommercialChainStep,
  type CommercialChangeRequestKind,
  type CommercialChangeRequestState,
  type CommercialDomain,
  type CommercialRequiredChain,
} from './lib/commercial/commercial-change-request.js';
export {
  APPROVAL_REFUSALS,
  CommercialApplyRefusedError,
  actorSatisfiesStep,
  assertChainStillSatisfiableAtApply,
  checkApprovalEligibility,
  checkChainSatisfiable,
  type ApplyCheckRequest,
  type ApplyRefusalReason,
  type ApprovalRefusal,
  type ChainSatisfiability,
  type EligibilityActor,
  type EligibilityApproval,
  type EligibilityRequest,
  type EligibilityResult,
  type RosterEntry,
} from './lib/commercial/commercial-approval-eligibility.js';
export {
  CommercialOperatorRepository,
  D9_STATEMENT_VERSION,
  type CommercialOperatorAttestationRow,
  type LiveOperator,
} from './lib/commercial/commercial-operator.repository.js';
export {
  COMMERCIAL_CLOCK,
  CommercialApprovalRefusedError,
  CommercialChangeRequestCursorError,
  CommercialChangeRequestError,
  CommercialChangeRequestService,
  CommercialNotBootstrappedError,
  type ChangeRequestView,
  type CommercialActor,
  type CommercialApprovalRow,
  type CommercialCallContext,
  type CommercialChangeRequestErrorCode,
  type CommercialChangeRequestRow,
  type CommercialClock,
  type CreateChangeRequestInput,
  type ListChangeRequestsQuery,
  type RoleChangeApplyOutcome,
  type StepView,
} from './lib/commercial/commercial-change-request.service.js';
// CCP-A6 (PBD §5.1 row A6; Conversion Rule C-21…C-24) — the transactional apply and the shared
// billing lock / governed-subscription predicate.
export {
  COMMERCIAL_APPLY_FAULT_HOOK,
  CommercialApplyFailedError,
  CommercialApplyService,
  type CommercialApplyFailureCode,
  type CommercialApplyFaultHook,
  type CommercialApplyFaultPoint,
  type BoundedExceptionEvidence,
  type CommercialApplyResult,
  type CommercialChangeApplicationRow,
} from './lib/commercial/commercial-apply.service.js';
// CCP-A6-R — the shared apply refusal / failure records (stable codes + operator explanations).
export { APPLY_EXPLANATIONS, explanationOf } from './lib/commercial/commercial-apply-records.js';
// CCP-B2-backend — the governed catalog publish / retire apply.
export {
  COMMERCIAL_CATALOG_APPLY_FAULT_HOOK,
  CommercialCatalogApplyService,
  type CommercialCatalogApplicationRow,
  type CommercialCatalogApplyFaultHook,
  type CommercialCatalogApplyResult,
} from './lib/commercial/commercial-catalog-apply.service.js';
// CCP-B5-R (TD-B5-1) — the governed POLICY_ACTIVATE apply (requester-only; APPROVED → APPLYING → APPLIED).
export {
  COMMERCIAL_POLICY_APPLY_FAULT_HOOK,
  CommercialPolicyApplyService,
  POLICY_APPLY_FAILURE_CODES,
  type CommercialPolicyApplyFaultHook,
  type CommercialPolicyApplyResult,
} from './lib/commercial/commercial-policy-apply.service.js';
// India Billing Regions + Razorpay (ruling Q3, §4.10) — the governed BILLING_REGION_CHANGE apply and the
// console reads behind Commercial › Billing regions.
export {
  BILLING_REGION_APPLY_FAILURE_CODES,
  COMMERCIAL_BILLING_REGION_APPLY_FAULT_HOOK,
  CommercialBillingRegionApplyService,
  CommercialBillingRegionReadService,
  isBillingRegionApplicable,
  type BillingRegionConsoleDetail,
  type BillingRegionConsoleView,
  type CommercialBillingRegionApplyFaultHook,
  type CommercialBillingRegionApplyResult,
} from './lib/commercial/commercial-billing-region-apply.service.js';
// CCP-B4 (PBD §5.3 row B4; MP-A2 N-3) — enterprise contract records (written only by the A6
// apply; state, plan and commitment read through TenantSubscription) and their read model.
export {
  CONTRACT_MAX_DOCUMENTS,
  CONTRACT_MAX_TERMS,
  CONTRACT_PAYLOAD_KEYS,
  CONTRACT_REF_PATTERN,
  changeCarriesContract,
  validateContractBlocks,
  type ContractAmendmentBlock,
  type ContractEndBlock,
  type ContractEvidenceDocument,
  type ContractRecordBlock,
} from './lib/commercial/commercial-contract.js';
export {
  CONTRACT_LIST_DEFAULT_LIMIT,
  CONTRACT_LIST_MAX_LIMIT,
  ContractRepository,
  type ContractAmendmentView,
  type ContractDetailView,
  type ContractDocumentView,
  type ContractPerson,
  type ContractStatus,
  type ContractSummaryView,
} from './lib/commercial/commercial-contract.repository.js';
// CCP-C8-PR (Aramo-CCP-Program-Build-Directive-Amendment-A2-Payment-Record-v1_0-LOCKED) — PAYMENT_RECORD:
// contract payment terms (PR-1), the receipt attestation and its PREPAID activation gate (PR-7, §4.3), and
// the derived payment status (PR-10).
export {
  BILLING_MODES,
  INITIAL_OBLIGATION_REF,
  OBLIGATION_PAYMENT_STATUSES,
  PAYMENT_CORRECTIONS,
  PAYMENT_METHODS,
  PAYMENT_PAYLOAD_CODES,
  PAYMENT_RECORD_OPERATIONS,
  addCalendarDays,
  calendarDateIn,
  isCalendarDate,
  isIanaTimeZone,
  obligationPaymentStatus,
  paymentRecordPayloadErrors,
  paymentStatusFlags,
  paymentTermsErrors,
  type BillingMode,
  type ObligationPaymentStatus,
  type PaymentRecordPayload,
  type PaymentTermsBlock,
} from './lib/commercial/commercial-payment-terms.js';
export {
  COMMERCIAL_PAYMENT_CLOCK,
  ContractPaymentReadService,
  PAYMENT_RECORD_SCOPE,
  PAYMENT_REFUSAL_CODES,
  PaymentRecordRefusedError,
  resolvePaymentRecordChain,
  unlinkedReceipts,
  type ContractPaymentsView,
  type ObligationPaymentView,
  type PaymentReceiptView,
  type PaymentRefusalCode,
  type UnlinkedReceipt,
} from './lib/commercial/commercial-payment-record.js';
export { GOVERNED_SUBSCRIPTION_OPEN, billingLockKey, isGovernedSubscription, takeBillingLock } from './lib/billing/governed-subscription.js';
// CCP-C2 (PBD §5.2 row C2; Conversion Rule C-11…C-15, C-29) — governed manual ↔ self-service conversion.
export {
  CONVERSION_DIRECTIONS,
  CONVERSION_RELEASE_STATES,
  CONVERSION_RELEASE_TRANSITIONS,
  ConversionApplyFailedError,
  conversionPayloadErrors,
  effectiveReleaseState,
  type ConversionDirection,
  type ConversionFailureCode,
  type ConversionPayload,
  type ConversionReleaseState,
} from './lib/commercial/commercial-conversion.js';
export { CommercialConversionLedger, type ConversionReleaseRow } from './lib/commercial/commercial-conversion.ledger.js';
export { CommercialConversionService, type ConversionApplyResult, type ConversionStatus, type ConversionView } from './lib/commercial/commercial-conversion.service.js';
// CCP-C4 — credits, discounts and refunds (Stripe test mode; NOT DELIVERED until the refund policy).
export {
  ADJUSTMENT_STEP,
  BillingAdjustmentFailure,
  type BillingAdjustmentFailureCode,
  type BillingAdjustmentOperation,
  BillingAdjustmentRefusedError,
  type BillingAdjustmentRefusalCode,
  REFUND_EXECUTION_FLAG,
  REFUND_POLICY_NOT_APPROVED,
  adjustmentOperationOf,
  discountCouponRef,
  refundExecutionEnabled,
} from './lib/commercial/commercial-billing-adjustment.js';
export { CommercialBillingAdjustmentLedger, type AdjustmentConfirmOutcome, type CommercialBillingAdjustmentRow } from './lib/commercial/commercial-billing-adjustment.ledger.js';
// CCP-DG — the refund dual gate (Charter Amendment A2 RX-5…RX-9).
export {
  REFUND_DISPATCH_REFUSED_EVENT,
  REFUND_EXECUTION_NOT_RELEASED,
  decideRefundExecution,
  enabledRefundPolicyIdentity,
  evaluateRefundExecution,
  refundPolicyGate,
  refundPolicyRefBindingError,
  type RefundExecutionDecision,
  type RefundExecutionRefusal,
  type RefundPolicyGateBasis,
  type RefundPolicyIdentity,
} from './lib/commercial/refund-execution-gate.js';
// CCP-C4-P — the refundable remainder (Amendment A1 RF-3…RF-5) and the refund report.
export {
  REFUND_REMAINDER_REFUSALS,
  assessRefundAmount,
  refundableRemainder,
  type LocalRefundReservation,
  type RefundRemainderRefusal,
  type RefundRemainderResult,
} from './lib/commercial/refund-remainder.js';
export {
  REFUNDABLE_PAYMENTS_INVOICE_LIMIT,
  RefundablePaymentsService,
  refundablePaymentRow,
  type RefundablePayment,
  type RefundablePayments,
  type RefundablePaymentsAvailability,
} from './lib/commercial/refundable-payments.service.js';
export { REFUND_OUTSTANDING_STATES, RefundRemainderGate, RefundRemainderRefusedError, refundBindingOf, refundReservations } from './lib/commercial/refund-remainder.gate.js';
export {
  CommercialRefundReportService,
  REFUND_REPORT_STATES,
  RefundReportQueryError,
  accountingPeriodOf,
  refundReportState,
  type RefundReportQuery,
  type RefundReportRow,
  type RefundReportState,
} from './lib/commercial/commercial-refund-report.service.js';
export { REFUND_CATEGORIES, REFUND_PAYLOAD_CODES, REFUND_POLICY_REF, type RefundCategory } from './lib/commercial/commercial-change-request.js';
export { type ProviderPaymentPicture } from './lib/billing/billing-provider.port.js';
export {
  CommercialBillingAdjustmentService,
  type BillingAdjustmentApplyResult,
  type BillingAdjustmentStatus,
  type BillingAdjustmentView,
} from './lib/commercial/commercial-billing-adjustment.service.js';
// CCP-A8 (PBD §5.1 row A8; DDR v1.2 §3.2(5)) — the support exception overlay.
export {
  SUPPORT_EXTENSION_INELIGIBLE,
  SUPPORT_EXTENSION_INELIGIBLE_EVENT,
  SUPPORT_EXTENSION_SCOPE,
  SupportExtensionService,
  type RequestSupportExtensionInput,
  type SupportExtensionContext,
  type SupportExtensionOutcome,
  type SupportExtensionOverview,
  type SupportExtensionRow,
  type SupportExtensionSubscriptionRow,
} from './lib/commercial/support-extension.service.js';
export {
  decideSupportExtension,
  overlayCovers,
  supportExtensionWindow,
  type SupportExtensionDecision,
  type SupportExtensionEligibilityReason,
  type SupportExtensionOutcomeBreach,
} from './lib/commercial/support-extension.js';
export { C16_QUERY_A, checkoutCutoverReport, formatCheckoutCutoverReport, type CheckoutCutoverReport } from './lib/billing/checkout-cutover-check.js';
// CCP-B5 (PBD §5.3 row B5; TD-A9-16) — the POLICY_ACTIVATE apply (NC-5 snapshot re-check),
// policy drafts, the read-only audit export and the operator roster with chain state.
export {
  POLICY_LOCK_SQL,
  PolicyActivationRefusedError,
  activatePolicyVersionInTx,
  type PolicyActivationRefusalReason,
  type PolicyActivationResult,
  type PolicyActivationSnapshot,
} from './lib/commercial/commercial-policy-activation.js';
export {
  CommercialPolicyGovernanceService,
  POLICY_AUTHOR_ROLES,
  POLICY_EDITABLE_KEYS,
  POLICY_EDIT_RANGES,
  policyRangeErrors,
  type PolicyListView,
  type PolicyVersionView,
} from './lib/commercial/commercial-policy-governance.service.js';
export {
  COMMERCIAL_AUDIT_EXPORT_COLUMNS,
  COMMERCIAL_AUDIT_EXPORT_MAX_ROWS,
  CommercialAuditExportService,
  CommercialAuditExportTooLargeError,
  buildAuditCsv,
  csvField,
  type AuditExportNames,
  type CommercialAuditExportQuery,
  type CommercialAuditExportResult,
} from './lib/commercial/commercial-audit-export.service.js';
export {
  COMMERCIAL_CHAIN_PANEL,
  CommercialOperatorRosterService,
  chainFulfillability,
  type ChainFulfillability,
  type CommercialChainKey,
  type CommercialRosterView,
  type RosterOperatorView,
} from './lib/commercial/commercial-operator-roster.service.js';
// CCP-A5 (PBD §5.1 row A5; MP-A2 N-15…N-19; Charter D3) — plan versions, the provider price
// pinned to the version, and the read-only cutover parity check. Publishing and retiring are
// repository methods applied by CCP-A6 from approved change requests.
export {
  PIN_REASON_CHANGE_REQUEST,
  PIN_REASON_PROVIDER_PLAN_CHANGE,
  PLAN_VERSION_CONTENT_FORMAT,
  PLAN_VERSION_STATUSES,
  PlanVersionContentError,
  parsePlanVersionContent,
  planVersionChecksum,
  planVersionContentFromRows,
  planVersionTerms,
  MAX_UNIT_PRICE_MINOR,
  unitPriceOf,
  withUnitPrices,
  type PlanVersionUnitPriceTerm,
  type LivePlanRows,
  type PlanVersionAllowance,
  type PlanVersionAllowanceWindow,
  type PlanVersionCapacity,
  type PlanVersionContent,
  type PlanVersionFeature,
  type PlanVersionPlanTerms,
  type PlanVersionStatus,
} from './lib/plan-version.js';
export { PlanVersionDraftExistsError, PlanVersionRepository, PlanVersionStateError, currentPublishedVersion, type PlanVersionRow } from './lib/plan-version.repository.js';
// CCP-B2 (PBD §5.3 row B2) — the product and plan catalog read, and the DRAFT-only catalog writes
// (publish and retire are change requests applied by CCP-A6).
export {
  CATALOG_ENVELOPE_ALLOWANCE_KEY,
  CATALOG_STORAGE_CAPACITY_KEY,
  CATALOG_V1_BILLING_INTERVAL,
  CATALOG_V1_CURRENCY,
  CatalogDraftEditError,
  applyCatalogDraftEdits,
  catalogTermsOf,
  isContractPriced,
  type CatalogConflictReason,
  type CatalogDraftEdits,
  type CatalogVersionTerms,
} from './lib/commercial/commercial-catalog.js';
export {
  CATALOG_ACTION_TYPES,
  CATALOG_DRAFT_SCOPE,
  CATALOG_RENAME_SCOPE,
  PLAN_NAME_MAX,
  planNameRefusal,
  CommercialCatalogError,
  CommercialCatalogService,
  type CatalogActionType,
  type CatalogChainPreview,
  type CatalogOpenRequest,
  type CatalogPendingPlanCreate,
  type CatalogPinnedTenant,
  type CatalogPlanCreateView,
  type CatalogPlanView as CommercialCatalogPlanView,
  type CatalogProductView,
  type CatalogVersionDetail,
  type CatalogVersionSummary,
  type CatalogView,
  type CommercialCatalogErrorCode,
  type CreateDraftInput as CatalogCreateDraftInput,
  type UpdateDraftInput as CatalogUpdateDraftInput,
} from './lib/commercial/commercial-catalog.service.js';
// CCP PLAN_CREATE (catalog row 17) — the pure plan-creation model.
export {
  PLAN_CREATE_ALLOWANCE_PERIOD,
  PLAN_CREATE_BILLING_INTERVAL,
  PLAN_CREATE_CURRENCY,
  PLAN_CREATE_LIMITS,
  PLAN_CREATE_MAX_DISPLAY_ORDER,
  PLAN_CREATE_OPEN,
  PLAN_CREATE_PAYLOAD_KEYS,
  PLAN_CREATE_SALES_MODELS,
  PLAN_CREATE_TENANT_KINDS,
  PLAN_KEY_PATTERN,
  PLAN_KEY_TAKEN,
  planCreateAvailableKeys,
  planCreateContent,
  planCreatePayloadErrors,
  planRowOf,
  type PlanCreatePayload,
} from './lib/commercial/commercial-plan-create.js';
export {
  BILLING_PRICE_PROVIDER,
  checkProviderPriceParity,
  effectiveProviderPrice,
  resolvePriceToVersion,
  type BillingPriceProvider,
  type EffectivePrice,
  type PriceParityEntry,
  type PriceParityReport,
  type PriceParityStatus,
  type PriceResolution,
} from './lib/billing/provider-price.js';
// CCP-A9 (PBD §5.1 row A9) — governed role change (identity writes), the last-owner marker
// and the one-time D7 platform-owner bootstrap command.
export {
  PLATFORM_LAST_OWNER_DB_MARKER,
  PLATFORM_OWNER_ROLE_KEY,
  RoleChangeApplyError,
  effectivePlatformOwners,
  isPlatformLastOwnerViolation,
  readPlatformSubject,
  type PlatformSubjectFacts,
  type RoleChangeApplyReason,
} from './lib/commercial/commercial-role-change.js';
export {
  BOOTSTRAP_CLI_FLAGS,
  BOOTSTRAP_PLATFORM_TENANT_ID,
  BOOTSTRAP_TARGET_EMAIL,
  PLATFORM_OWNER_BOOTSTRAP_EVENT,
  PlatformOwnerBootstrapRefusedError,
  assertBootstrapArguments,
  parseBootstrapArgs,
  runPlatformOwnerBootstrap,
  type PlatformOwnerBootstrapInput,
  type PlatformOwnerBootstrapRefusal,
  type PlatformOwnerBootstrapResult,
} from './lib/commercial/commercial-platform-owner-bootstrap.js';
// D-7(b) (LOCKED) R-6 + PO ruling H2 — the port the governed role-change apply reaches org-service's command through.
export {
  COMMERCIAL_ROLE_CHANGE_COMMAND,
  type CommercialRoleChangeCommand,
  type CommercialRoleChangeCommandResult,
} from './lib/commercial/commercial-role-change.command.js';
// CCP-D1 (PBD §5.4 row D1) — the usage metric registry, the watermark roll-up worker, the
// reconciliation check and the read side (read-only until reconciled; no pricing).
export {
  USAGE_METRICS,
  USAGE_METRIC_SOURCES,
  usageMetricOf,
  usageMetricsOf,
  type UsageMetricDefinition,
  type UsageMetricSource,
} from './lib/usage/usage-metrics.js';
export {
  USAGE_PERIODS_DEFAULT_LIMIT,
  USAGE_PERIODS_MAX_LIMIT,
  USAGE_RECONCILIATION_MISMATCH_LIMIT,
  USAGE_ROLLUP_LOCK_KEY,
  UsageRollupService,
  type UsageCounts,
  type UsageMetricReconciliation,
  type UsageMetricRunResult,
  type UsageMismatch,
  type UsagePeriodRow,
  type UsagePeriodsQuery,
  type UsagePeriodsResult,
  type UsageReconciliation,
  type UsageReconciliationStatus,
  type UsageRollupMode,
  type UsageRollupRunOptions,
  type UsageRollupRunResult,
} from './lib/usage/usage-rollup.service.js';
// CCP-D3 — observability: the operational alert register (exception management), the alert
// scanner and the billing / approval counts-and-states metrics.
export {
  CCP_ALERT_APPROVAL_EXPIRY_LEAD_MINUTES_DEFAULT,
  CCP_ALERT_PENDING_PROVIDER_STUCK_MINUTES_DEFAULT,
  CCP_ALERT_RAISED_EVENT,
  CCP_ALERT_RESOLVED_EVENT,
  CCP_ALERT_SCAN_EVENT,
  CCP_ALERT_THRESHOLD_MAX_MINUTES,
  COMMERCIAL_ALERT_DEFINITIONS,
  COMMERCIAL_ALERT_FAMILIES,
  COMMERCIAL_ALERT_STATUSES,
  COMMERCIAL_ALERT_TYPES,
  commercialAlertThresholds,
  commercialAlertTypesOf,
  diffAlerts,
  type CommercialAlertFamily,
  type CommercialAlertStatus,
  type CommercialAlertThresholds,
  type CommercialAlertType,
  type DetectedCondition,
} from './lib/observability/commercial-alert.js';
export {
  COMMERCIAL_ALERT_SCAN_LOCK,
  COMMERCIAL_ALERT_SOURCE_CAP,
  CommercialAlertQueryError,
  CommercialAlertService,
  type ApprovalOperationsMetrics,
  type BillingOperationsMetrics,
  type CommercialAlertListQuery,
  type CommercialAlertRow,
  type CommercialAlertScanTally,
  type CommercialAlertSourceState,
} from './lib/observability/commercial-alert.service.js';

// Sign usage / metered billing (Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §3 item 2,
// §5 D-2; Amendment A1 §A1.1) — the metered-unit registry, the UsageRecorder port every metered
// feature calls (bound to MeteredUsageService under USAGE_RECORDER), the period aggregation and the
// provider reporting outbox (Stripe Billing Meter Events) behind SIGN_USAGE_BILLING_ENABLED.
export {
  METERED_UNIT_KEYS,
  SIGN_USAGE_BILLING_FLAG,
  isMeteredUnitKey,
  meterEventNameOf,
  productOfMeteredUnit,
  usageBillingEnabled,
  type MeteredUnitKey,
} from './lib/usage/metered-units.js';
export {
  USAGE_RECORDER,
  type UsageCheckInput,
  type UsageCheckResult,
  type UsageRecordInput,
  type UsageRecordResult,
  type UsageRecorder,
  type UsageRefusal,
  type UsageRefusalReason,
} from './lib/usage/usage-recorder.port.js';
export {
  METERED_USAGE_OPTIONS,
  MeteredUsageService,
  USAGE_MAX_AGE_MS,
  USAGE_MAX_FUTURE_MS,
  USAGE_MAX_QUANTITY,
  USAGE_PERIOD_CLOSE_GRACE_MS,
  planVersionEffectiveAt,
  validateRecordInput,
  validateUsageInput,
  type MeteredUsageOptions,
  type UsageSummary,
  type UsageSummaryUnit,
} from './lib/usage/metered-usage.service.js';
export {
  USAGE_REPORT_BATCH,
  USAGE_REPORT_LEASE_MS,
  USAGE_REPORT_MAX_ATTEMPTS,
  UsageProviderReportService,
  usageReportBackoffMs,
  type UsageReportHold,
  type UsageReportTick,
} from './lib/usage/usage-provider-report.service.js';
export { USAGE_METER_REPORT_PORT, type MeterEventReport, type UsageMeterReportPort } from './lib/billing/usage-meter.port.js';
// Amendment A3 — the idempotent billing-period reconciliation (ledger totals against the provider invoice).
export {
  aggregateLedger,
  normalizeUsageLines,
  periodSegments,
  reconcileUsageLines,
  type LedgerAggregate,
  type PeriodSegmentRow,
  type PeriodSegments,
  type UsageDiscrepancy,
  type UsageLine,
  type UsageReconciliationResult,
} from './lib/usage/usage-reconciliation.js';
export {
  UsagePeriodReconciliationService,
  UsageReconciliationError,
  type ProviderUsageInvoice,
  type UsagePeriodReconciliationView,
  type UsageReconciliationRefusal,
} from './lib/usage/usage-period-reconciliation.service.js';
// Aramo Sign Feature-Parity 1.1 — whether the Sign plan includes templates (P-6: Free never).
export {
  SignTemplateEntitlementService,
  type SignTemplateEntitlement,
} from './lib/sign-template-entitlement.service.js';
// Remaining-Work Consolidated Directive (32e5e3e1) A3 — the Aramo renewal notice (dark unless
// SIGN_RENEWAL_NOTICES_ENABLED=1; the sign-service worker runs it).
export {
  RenewalNoticeRepository,
  RenewalNoticeService,
  RENEWAL_NOTICE_DEFAULT_DAYS,
  RENEWAL_NOTICE_MAX_ATTEMPTS,
  RENEWAL_NOTICE_TEMPLATE,
  billingSettingsUrl,
  renderRenewalNotice,
  renewalNoticeLeadDays,
  renewalNoticesEnabled,
  type RenewalNoticeMailer,
  type RenewalNoticeRecipientPort,
  type RenewalNoticeRunCounts,
} from './lib/billing/renewal-notice.js';

// Aramo Sign Mobile M-A12 W1-G with Amendment A1 — in-app store billing (App Store, Google Play),
// regional list prices (A1-3) and the store price reconciliation.
export { STORE_BILLING_PROVIDERS, isStoreBillingProvider, type StoreBillingProviderKey } from './lib/billing/billing-provider.port.js';
// India Billing Regions + Razorpay Directive v1.0 (LOCKED) §4.2 — the web billing providers (Stripe, Razorpay).
export { WEB_BILLING_PROVIDERS, isWebBillingProvider, type WebBillingProviderKey } from './lib/billing/billing-provider.port.js';
export {
  StoreBillingService,
  StoreBillingRefusedError,
  TENANT_MEMBERSHIP_PORT,
  storePurchaseBlock,
  storeProviderOf,
  type StoreAccountView,
  type StoreCaller,
  type StorePlanOffer,
  type StorePlatform,
  type StorePurchaseBlockReason,
  type StoreRefusalReason,
  type TenantMembershipPort,
} from './lib/billing/store/store-billing.service.js';
export {
  APPLE_APP_STORE_PORT,
  GOOGLE_PLAY_PORT,
  STORE_SUBSCRIPTION_READER,
  StoreSubscriptionRegistry,
  StoreVerificationError,
  type StoreFetch,
  type StoreSubscriptionPort,
  type StoreSubscriptionReader,
} from './lib/billing/store/store-billing.port.js';
export { AppleAppStoreAdapter, APPLE_SERVER_API_BASE, type AppleVerifiedTransaction } from './lib/billing/store/apple-app-store.adapter.js';
export { AppleJwsError, AppleJwsVerifier, type AppleJwsFailure } from './lib/billing/store/apple-jws.verifier.js';
export { APPLE_ROOT_CA_G3_PEM, APPLE_ROOT_CA_G3_SHA256 } from './lib/billing/store/apple-root-ca.js';
export { GooglePlayAdapter, googleMoneyMinor, type PlayStoreRegionalPrice } from './lib/billing/store/google-play.adapter.js';
export {
  APPLE_MANAGE_SUBSCRIPTIONS_URL,
  appleStoreConfig,
  googlePlayConfig,
  googlePlayManageUrl,
  storeBillingEnabled,
  type AppleStoreConfig,
  type GooglePlayConfig,
} from './lib/billing/store/store-billing.config.js';
export { appleSubscriptionState, playSubscriptionState, type PlaySubscriptionPurchaseV2 } from './lib/billing/store/store-state.js';
export { reconcileStorePrices, type StorePriceReconciliationEntry, type StorePriceReconciliationStatus } from './lib/billing/store/store-price-reconciliation.js';
export { resolveStoreProductToVersion, storePinInterval, storeProductsOfVersion } from './lib/billing/provider-price.js';
export {
  MAX_REGIONAL_PRICE_MINOR,
  MAX_REGIONAL_PRICES,
  regionalPricesOf,
  withRegionalPrices,
  type PlanVersionRegionalPriceTerm,
} from './lib/plan-version.js';
export { applyRegionalPriceEdits, type CatalogRegionalPriceEdit } from './lib/commercial/commercial-catalog.js';
export { STORE_PRODUCT_ID, storeProductPinErrors, type StoreProductPin } from './lib/commercial/commercial-change-request.js';

// Aramo Sign Business Per-Seat Pricing (Implementation Directive v1.0 LOCKED, Amendment A1) — the version
// price unit, the seat limit and seat changes.
export { PLAN_PRICE_UNITS, priceUnitOf, seatPriceUnitRefusal, withPriceUnit, type PlanPriceUnit } from './lib/plan-version.js';
export { applyPriceUnitEdit } from './lib/commercial/commercial-catalog.js';
export { BILLING_PROVIDER_SEAT_PORT, type BillingProviderSeatPort, type SeatProrationBehavior } from './lib/billing/billing-provider.port.js';
export { MAX_SEATS, seatColumnsAfterProviderState, validSeatCount } from './lib/billing/subscription-lifecycle.service.js';
export {
  SeatBillingService,
  SeatChangeRefusedError,
  effectivePurchasedSeats,
  type SeatChangeRefusal,
  type SeatChangeResult,
  type SeatState,
} from './lib/billing/seat-billing.service.js';
// CCP Billing Products, One Catalog Across Web and Apps, Directive v1.0 (LOCKED) — the console-managed
// billing products (Stripe / App Store / Google Play) and their post-apply sync.
export {
  BILLING_PRODUCTS_KEY,
  BILLING_PROVIDERS,
  billingProductsShapeErrors,
  defaultProductId,
  eligibleProviders,
  isWebProvider,
  STORE_LISTING_LIMITS,
  storeListingErrors,
  type BillingInterval,
  type BillingProductLink,
  type StoreListing,
  type BillingProductsPayload,
  type BillingProvider,
} from './lib/billing/sync/billing-product.js';
export {
  BILLING_SYNC_TIMING,
  BillingProductsError,
  BillingProductsService,
  type BillingProductView,
  type BillingSyncStatus,
  type MismatchEntry,
} from './lib/billing/sync/billing-products.service.js';
export { REVIEW_SCREENSHOT_SIZES } from './lib/billing/sync/review-screenshot.js';
// India Billing Regions + Razorpay (§4.6) — the Razorpay catalog writer (one plan per published version).
export { BillingNotSellableError, RazorpayCatalogWriter, RAZORPAY_COUNTRY, RAZORPAY_CURRENCY, razorpayTargetPrice } from './lib/billing/sync/razorpay-catalog.writer.js';

// Aramo India Billing Regions + Razorpay Directive v1.0 (LOCKED) §4.1, §4.4, §5, §6 — the billing region
// model (regions, selling entities, the fail-closed sell decision, the G-3 guard) and the country port.
export {
  BILLING_COUNTRY_PORT,
  BILLING_GATEWAY_CONFIGURED,
  BillingRegionChangeError,
  BillingRegionIntegrityError,
  BillingRegionService,
  GSTIN_PATTERN,
  PAN_PATTERN,
  PRICE_TAX_MODES,
  SELLING_ENTITY_REGISTRATION_KEYS,
  billingRegionChangeErrors,
  regionEnableRefusal,
  registrationErrors,
  type BillingCountryPort,
  type BillingGatewayConfigured,
  type BillingRegionChange,
  type BillingRegionView,
  type BillingSegment,
  type PriceTaxMode,
  type RegionEnableRefusal,
  type RegionSellRefusal,
  type SellingEntityRegistrationKey,
  type SellingEntityView,
} from './lib/billing/region/index.js';
// India Billing Regions + Razorpay (directive v1.0 LOCKED §4.3, §4.5, WS-B) — the web gateways, the
// gateway registry and the Razorpay adapter (dark until its credentials are set).
export {
  BILLING_GATEWAY_REGISTRY,
  StaticBillingGatewayRegistry,
  UnboundBillingGatewayError,
  type BillingGatewayBinding,
  type BillingGatewayRegistry,
} from './lib/billing/gateway-registry.js';
export {
  RAZORPAY_DEFAULT_API_BASE,
  RAZORPAY_STATUS_MAP,
  RAZORPAY_SUBSCRIPTION_TOTAL_COUNT,
  RazorpayBillingProvider,
  razorpayApiBase,
  razorpayCredentials,
  razorpayProviderStatus,
  razorpaySubscriptionState,
  verifyRazorpaySignature,
  type RazorpayFetch,
} from './lib/billing/razorpay-billing.provider.js';

// Aramo Sign Monthly and Annual-Commitment Pricing Directive v1.0 (LOCKED 2026-11-15) — the billing terms of a
// plan version (MONTHLY, ANNUAL_COMMIT), the term a subscription is on, the switching rule (Q4) and the
// post-commitment move to the MONTHLY price (Q2).
export {
  ANNUAL_COMMIT_MONTHS,
  BILLING_TERMS,
  MAX_TERM_PRICE_MINOR,
  billingTermOf,
  billingTermsRefusal,
  defaultBillingTerm,
  hasExplicitTerms,
  isBillingTerm,
  versionTerms,
  withBillingTerms,
  type BillingTerm,
  type PlanVersionBillingTerm,
} from './lib/plan-version.js';
export { applyAnnualCommitPriceEdit } from './lib/commercial/commercial-catalog.js';
export {
  checkoutDisclosureTerms,
  subscriptionCommitmentMonths,
  subscriptionTerm,
  subscriptionTermPrice,
  termSwitchRefusal,
  type CatalogTermView,
  type TermSwitchRefusal,
} from './lib/billing/subscription-lifecycle.service.js';
export { findWebPin, pinTermFor, type PinTerm } from './lib/billing/provider-price.js';
export { postCommitmentMonthlyPrice } from './lib/billing/renewal-notice.js';
export { BillingTermRolloverService, rolloverVersion, termRolloverDue, type TermRolloverCounts, type TermRolloverRow } from './lib/billing/term-rollover.service.js';
// D-7(b) (LOCKED) PO ruling H2 — TEST SUPPORT ONLY: COMMERCIAL_ROLE_CHANGE_COMMAND answered in-process for the
// gated DB specs (one database for both sides; production binds the signed org-service client). Interim; S7 replaces it.
export { changeRequestsWithInProcessRoleChange, inProcessRoleChangeCommandOf } from './lib/commercial/in-process-role-change.testing.js';
