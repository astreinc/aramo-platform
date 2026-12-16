import { Logger, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { CommonModule, RequestIdMiddleware } from '@aramo/common';
import { ORG_MICROSOFT_READER_V1, OrgEffectiveAuthorizationHttpClient } from '@aramo/org-connections';
import {
  DOCUMENT_SEAL_SIGNING_PROVIDER,
  DOCUMENT_SEAL_TIMESTAMP_SOURCE,
  DOCUMENT_SOURCE_PROVIDER_PORT,
  DOCUMENT_STORAGE_PORT,
  EVENT_PUBLISHER_PORT,
  EVIDENCE_MANIFEST_SIGNER_PORT,
  EXECUTED_ARTIFACT_CUSTODY_PORT,
  EXECUTION_PRODUCER_PORT,
  ENVELOPE_NOTIFICATION_SERVICE,
  EnvelopeNotificationService,
  EsignModule,
  ExecutionService,
  OUTBOUND_MESSAGING_PORT,
  SIGNER_LINK_MESSAGING_PORT,
  SignMessagingRepository,
  SignSmsConsentRepository,
  OutboxDeliveryService,
  OutboxService,
  PersonalRiskService,
  SENDER_DIRECTORY_PORT,
  SIGN_VERIFIED_EMAIL_PORT,
  SIGNING_NOTIFICATION_PORT,
  SIGN_PAYMENT_PROVIDER_PORT,
  STORAGE_ACCOUNTING_PORT,
  TRUSTED_TIMESTAMP_PORT,
  QES_SIGNING_PORT,
  ESTAMP_PORT,
  SignNotificationRepository,
  SignCloudStorageRepository,
  SignSharePointRepository,
  SignPrivacyRepository,
  SignArtifactCustodyRepository,
  SignPurgeRepository,
  SignBrandingRepository,
  SIGN_BRANDING_PORT,
  SignLegacyRenderArchiveRepository,
  SignTalentErasureRepository,
  SignRetentionRepository,
  WEBHOOK_DELIVERY_PORT,
  IDENTITY_VERIFICATION_PORT,
  IdentityVerificationService,
  KBA_PORT,
  SIGN_USAGE_RECORDER_PORT,
  identityVerificationProviderFromEnv,
  kbaProviderFromEnv,
} from '@aramo/sign';
import { DOCUMENT_RENDERING_PORT, PdfLibDocumentRenderingAdapter } from '@aramo/documents-rendering';
import {
  ORG_BRANDING_READER,
  ORG_USER_DISPLAY_NAME_READER,
  OrgBrandingHttpClient,
  OrgUserDisplayNameHttpClient,
  type OrgBrandingReader,
  type OrgUserDisplayNameReader,
} from '@aramo/template-fill';
import { MailerModule } from '@aramo/mailer';
import { BILLING_COUNTRY_PORT, ORGANIZATION_BILLING_PROFILE_PORT, PLAN_ELIGIBILITY_PORT, RegistryUpcomingLegalChangeSource, SubscriptionModule, TENANT_MEMBERSHIP_PORT, UPCOMING_LEGAL_CHANGE_SOURCE } from '@aramo/subscription';
import { AuthModule, EffectiveAuthorizationResolverModule } from '@aramo/auth';
import { AuthorizationModule } from '@aramo/authorization';
import { EntitlementModule } from '@aramo/entitlement';
// D-7(b) (LOCKED) R-7 — sign-service imports nothing of @aramo/identity: the identity schema is org-service's. The
// three database-free adapters sign-service injects (formerly provided through IdentityCoreModule) are bound below
// from @aramo/identity-contracts.
import {
  GEO_IP_PORT,
  IDENTITY_RETIREMENT_PORT,
  MaxmindGeoIpAdapter,
  SMS_VERIFICATION_PORT,
  identityRetirementFromEnv,
  ROBOT_CHECK_PORT,
  robotCheckAdapterFromEnv,
  smsVerificationAdapterFromEnv,
} from '@aramo/identity-contracts';

import { EsignProviderController, EsignSignerController } from './esign-http.controller.js';
import { SignIdentityVerificationController } from './identity-verification/sign-identity-verification.controller.js';
import { NativeAramoSignatureProvider } from './native-aramo-signature.provider.js';
import { AramoSignAllowanceGate } from './aramo-sign-allowance.gate.js';
import { MailerSigningNotificationAdapter } from './mailer-signing-notification.adapter.js';
import { resolveEvidenceManifestSigner } from './kms-evidence-manifest-signer.js';
import { EnvelopeDocumentSourceResolver } from './envelope-document-source.resolver.js';
import { EsignObjectStorageDocumentAdapter } from './esign-object-storage-document.adapter.js';
// Aramo-Sign-Executed-Artifact-Custody-and-Isolation-Directive-v1_0-LOCKED, SX-2 — the
// dedicated Sign artifact bucket. Documents Amendment A3-3 — required: sign-service refuses to
// boot without SIGN_ARTIFACT_BUCKET (every envelope file lives in the Sign bucket).
import { SignArtifactStore } from './custody/sign-artifact-store.js';
import { ExecutedArtifactCustodyService } from './custody/executed-artifact-custody.service.js';
import { SignArtifactReconcileWorker } from './custody/sign-artifact-reconcile.worker.js';
// Feature-Parity Directive v1.0 §1.15 — the PAdES document seal (vendor-neutral remote
// hash-signing adapter; dark unless SIGN_SEAL_PROVIDER is set AND sign.document_seal is AVAILABLE).
import { documentSealProviderFromEnv } from './document-seal/remote-hash-signing.provider.js';
import { DocumentSealRetryWorker } from './document-seal/document-seal-retry.worker.js';
import { eventPublisherFromEnv } from './sns-event-publisher.js';
import { HttpWebhookEventPublisher } from './webhook-event-publisher.js';
import { EsignDeliveryWorker } from './esign-delivery.worker.js';
import { EsignExpiryWorker } from './esign-expiry.worker.js';
// SIGN-FREE-PARITY-1 S4 — automatic reminders (default off: SIGN_AUTO_REMINDER_WORKER_ENABLED=1).
import { EsignAutoReminderWorker } from './esign-auto-reminder.worker.js';
import { SigningInvitationWorker } from './signing-invitation.worker.js';
// Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.18 — RFC 3161 trusted timestamps
// (dark: SIGN_TSA_URL unset or sign.trusted_timestamp NOT_AVAILABLE ⇒ no adapter, no worker).
import { trustedTimestampFromEnv } from './trusted-timestamp/rfc3161-tsa.adapter.js';
import { TrustedTimestampRetryWorker } from './trusted-timestamp/trusted-timestamp-retry.worker.js';
import { IdentitySenderDirectoryAdapter } from './identity-sender-directory.adapter.js';
import { SignOrgDirectoryModule } from './org-directory/sign-org-directory.js';
import { SignOrgFactsModule } from './org-directory/sign-org-facts.js';
import { ContractSignVerifiedEmailAdapter } from './org-directory/sign-verified-email.adapter.js';
import { EsignSenderController } from './sender/esign-sender.controller.js';
import { SenderContextService } from './sender/sender-context.service.js';
import { SenderEnvelopeService } from './sender/sender-envelope.service.js';
import { AgreementsService } from './sender/agreements.service.js';
import { WORD_CONVERSION_PORT } from './word-conversion/word-conversion.port.js';
import { wordConverterFromEnv } from './word-conversion/libreoffice-word-converter.adapter.js';
import { EsignBillingController } from './billing/esign-billing.controller.js';
import { EsignBillingReconcileWorker } from './billing/esign-billing-reconcile.worker.js';
import { EsignBillingCommandWorker } from './billing/esign-billing-command.worker.js';
import { SignMeteringUsageRecorder } from './billing/sign-metering-usage-recorder.js';
import { SignUsageReportWorker } from './billing/sign-usage-report.worker.js';
import { SignRenewalNoticeRecipients, SignRenewalNoticeWorker } from './billing/sign-renewal-notice.worker.js';
import { EsignOwnerActivationService } from './billing/esign-owner-activation.service.js';
import { AramoSignStorageGate } from './billing/aramo-sign-storage.gate.js';
import { AtsPlanEligibilityAdapter } from './billing/ats-plan-eligibility.adapter.js';
import { OrganizationBillingProfileAdapter } from './billing/organization-billing-profile.adapter.js';
import { BillingCountryAdapter } from './billing/billing-country.adapter.js';
import { TenantMembershipAdapter } from './billing/tenant-membership.adapter.js';
import { IntegrationAdminController } from './integrations/integration-admin.controller.js';
import { RecipientInboxController } from './inbox/recipient-inbox.controller.js';
import { RecipientInboxService } from './inbox/recipient-inbox.service.js';
import { SignFoldersController } from './folders/sign-folders.controller.js';
import { SignFoldersService } from './folders/sign-folders.service.js';
import { IntegrationAdminService } from './integrations/integration-admin.service.js';
import { SignApiController, SignOAuthController } from './integrations/sign-api.controller.js';
import { SignTalentErasureController, SignTalentErasureService } from './privacy/sign-talent-erasure.controller.js';
import { SignApiGuard } from './integrations/sign-api.guard.js';
import { SignApiService } from './integrations/sign-api.service.js';
import { SignTokenService } from './integrations/sign-token.service.js';
// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED — user authorization, switch and plan gate.
import { SignConnectedAppsController, SignOAuthAuthorizeController } from './integrations/oauth-authorize.controller.js';
import { SignOAuthAuthorizeService } from './integrations/oauth-authorize.service.js';
import { SignPublicApiGate } from './integrations/public-api.gate.js';
import { SignApiIdempotency } from './integrations/api-idempotency.js';
import { SignApiHousekeeping } from './integrations/housekeeping.js';
// Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED — the MCP server, discovery and signed-copy links.
import { SignAgentCopyController, SignMcpController, SignOAuthMetadataController } from './mcp/mcp.controller.js';
import { McpToolsService } from './mcp/mcp-tools.service.js';
import { SignClientMetadataResolver } from './mcp/client-metadata.js';
import { SignApiRateLimiter } from './integrations/rate-limit.js';
import { SignWebhookDisabledNotice } from './integrations/webhook-disabled-notice.js';
import { SIGN_CURRENT_AUTHORIZATION, SignUserGrantTokenService } from './integrations/user-grant-token.service.js';
import { SignWebhookDeliveryService } from './integrations/webhook-delivery.service.js';
import { DOCUMENT_TEMPLATES_CONTRACT, DOCUMENT_TEMPLATES_PORT, DocumentTemplatesHttpAdapter } from './document-templates-http.adapter.js';
// TEMPLATE-PRODUCT-1 §8.3 / §8.5 — the Studio + "Use as it is" calls (signed S2S to apps/ats-service).
import { DOCUMENT_TEMPLATE_STUDIO_PORT, DocumentTemplateStudioHttpAdapter } from './document-template-studio-http.adapter.js';
import { EsignSenderTemplateStudioController } from './sender/esign-sender-template-studio.controller.js';
import { SenderTemplateStudioService } from './sender/sender-template-studio.service.js';
import { SignFeatureGate } from './sign-feature.gate.js';
// SIGN-FREE-PARITY-1 S6 — cloud storage import and export (dark per provider).
import { SignCloudStorageController } from './cloud-storage/cloud-storage.controller.js';
import { SignCloudSaveBackWorker } from './cloud-storage/cloud-save-back.worker.js';
import { CloudStorageService } from './cloud-storage/cloud-storage.service.js';
import { OrgMicrosoftConnectionClient } from './sharepoint/org-microsoft-connection.client.js';
import { OrgMicrosoftTokenClient } from './sharepoint/org-microsoft-token.client.js';
import { SignSharePointController } from './sharepoint/sharepoint.controller.js';
import { SignSharePointFilingWorker } from './sharepoint/sharepoint-filing.worker.js';
import { SignSharePointService } from './sharepoint/sharepoint.service.js';
import { EsignSenderTemplatesController } from './sender/esign-sender-templates.controller.js';
import { qesSigningAdapterFromEnv } from './regulated/csc-qes-signing.adapter.js';
import { estampAdapterFromEnv } from './regulated/estamp-adapter.js';
import { RegulatedSigningService } from './regulated/regulated-signing.service.js';
import { EsignSenderRegulatedController } from './regulated/esign-sender-regulated.controller.js';
import { EsignSignerQesController } from './regulated/esign-signer-qes.controller.js';
import { SenderTemplatesService } from './sender/sender-templates.service.js';
import { EsignSenderFormsController } from './forms/esign-sender-forms.controller.js';
import { SignFormsPublicController } from './forms/sign-forms-public.controller.js';
import { SignFormsService } from './forms/sign-forms.service.js';
import { SignTemplateFillService } from './sender/sign-template-fill.service.js';
import { EsignSenderReportsController } from './sender/esign-sender-reports.controller.js';
import { SenderReportsService } from './sender/sender-reports.service.js';
import { PersonalSendGate } from './personal/personal-send.gate.js';
import { SenderPhoneStepUpController } from './personal/sender-phone-step-up.controller.js';
import { SenderPhoneStepUpService } from './personal/sender-phone-step-up.service.js';
// PHONE-AT-SIGNUP-1 (LOCKED) B1 — the one sender for signup codes (internal, signed route).
import { SignReportController } from './personal/sign-report.controller.js';
import { ReportBudget, SignReportService } from './personal/sign-report.service.js';
import { SignPersonalRiskInternalController, personalRiskAuditProviders } from './personal/personal-risk-internal.controller.js';
import { SignLegalController } from './legal/sign-legal.controller.js';
import { PersonalLegalStatusService } from './legal/personal-legal-status.service.js';
import { LegalChangeBannerService } from './legal/legal-change-banner.service.js';
import { SignAccountController } from './account/sign-account.controller.js';
import { SignAccountService } from './account/sign-account.service.js';
// Aramo Sign Mobile (M-A3 §4, §9) — saved signatures and the account-close purge of saved data.
import { SavedSignatureController } from './me/signature/saved-signature.controller.js';
import { SavedSignatureService } from './me/signature/saved-signature.service.js';
import { GuestSavedMarksService } from './signing/guest-saved-marks.service.js';
import { SignerProfilePrefillService } from './signing/signer-profile-prefill.service.js';
import { SignerReuseValuesService } from './signing/signer-reuse-values.service.js';
import { SavedDataPurgeService } from './me/signature/saved-data-purge.service.js';
import { DocumentTextLayerService } from './text-layer/document-text-layer.service.js';
import { FieldSuggestionsService } from './text-layer/field-suggestions.service.js';
import { SignMeProfileService } from './me/profile/sign-me-profile.service.js';
import { SignMeSigningStatsController } from './me/stats/sign-me-signing-stats.controller.js';
import { SignMeSigningStatsService } from './me/stats/sign-me-signing-stats.service.js';
// Aramo Sign Mobile (M-A3 §1, §2, §9) — notification feed, push devices, preferences, push delivery.
import { SignMeNotificationsController } from './me/notifications/sign-me-notifications.controller.js';
import { SignMeNotificationsService } from './me/notifications/sign-me-notifications.service.js';
// Apple Go-Live R-8 / W6 — Apple token revocation on account deletion (best effort).
import { SignAppleRevokeController } from './me/apple/sign-apple-revoke.controller.js';
import { SignAppleRevokeService } from './me/apple/sign-apple-revoke.service.js';
import { PUSH_DELIVERY_PORT } from './push/push-delivery.port.js';
import { pushDeliveryFromEnv } from './push/push-delivery.adapters.js';
import { AuthStorageDeviceSessionLiveness, DEVICE_SESSION_LIVENESS } from './push/device-session-liveness.js';
import { NotificationFanoutService } from './push/notification-fanout.service.js';
import { PushDeliveryService } from './push/push-delivery.service.js';
import { NotificationPushWorker } from './push/notification-push.worker.js';
import { ConvenienceDataPurgeService } from './push/convenience-data-purge.service.js';
// Privacy Notice 1.1 remediation (E-1 to E-4) — retention cleanup worker (default off).
import { SignRetentionService } from './retention/sign-retention.service.js';
import { SignRetentionWorker } from './retention/sign-retention.worker.js';
import { SignPurgeService, SignPurgeWorker } from './retention/sign-purge.service.js';
import { SignRetentionController } from './retention/sign-retention.controller.js';
// Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.10 — per-organization branding
// (DARK while `sign.branding` is NOT_AVAILABLE; applied only for an entitled plan).
import { SignBrandingService } from './branding/sign-branding.service.js';
import { SignBrandingController } from './branding/sign-branding.controller.js';
import { SignBrandingPublicController } from './branding/sign-branding-public.controller.js';
// Aramo Sign Feature-Parity §1.21 — custom roles and permissions (dark: sign.custom_roles).
import { SignCustomRolesController } from './custom-roles/sign-custom-roles.controller.js';
import { SIGN_PLAN_FEATURE_READER, SignCustomRolesGate, SubscriptionPlanFeatureReader } from './custom-roles/sign-custom-roles.gate.js';
// Aramo-Sign-Mobile-Amendment-M-A7 §3 — privacy requests (in-app, public web) and the
// staged deletion execution (OFF unless SIGN_PRIVACY_DELETION_EXECUTION_ENABLED=1).
import { SignPrivacyRequestController } from './privacy/sign-privacy-request.controller.js';
import { SignPrivacyPublicController } from './privacy/sign-privacy-public.controller.js';
import { PrivacyWebBudget, SignPrivacyRequestService } from './privacy/sign-privacy-request.service.js';
import { SignPrivacyExecutionService } from './privacy/sign-privacy-execution.service.js';
import { SignPrivacyExecutionWorker } from './privacy/sign-privacy-execution.worker.js';
// Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.7 / §1.8 / §1.9 (Amendment A1) —
// SMS / WhatsApp delivery and SMS one-time-code verification. DARK: the features are
// NOT_AVAILABLE and every provider is off unless SIGN_SMS_PROVIDER / SIGN_WHATSAPP_PROVIDER is set.
import { outboundMessagingFromEnv } from './messaging/messaging-adapters.js';
import { SignMessagingService } from './messaging/sign-messaging.service.js';
import { RecipientOtpService } from './messaging/recipient-otp.service.js';
import { SenderMessagingService } from './messaging/sender-messaging.service.js';
import { SignWhatsappPlanGate } from './messaging/whatsapp-plan.gate.js';
import { SignCorrectPlanGate } from './sender/correct-plan.gate.js';
import { SignSmsPlanGate } from './messaging/sms-plan.gate.js';
import { SmsConsentFacts } from './messaging/sms-consent-rules.js';
import { SignSmsPolicy } from './messaging/sms-policy.service.js';
import { SmsCertificationService } from './messaging/sms-certification.service.js';
import { UserSmsConsentService } from './messaging/user-sms-consent.service.js';
import { SignSmsCertificationController, SignUserSmsConsentController } from './messaging/sms-consent.controller.js';
import { SignRecipientVerificationController, SignSenderMessagingController, SignSmsInboundWebhookController, SignWhatsAppWebhookController } from './messaging/sign-messaging.controller.js';
// Aramo Sign 1.14 — payment collection through Stripe Connect (dark until enabled).
import { SignPaymentService } from './payments/sign-payment.service.js';
import { SIGN_PAYMENTS_PLAN_SOURCE, SignPaymentsGate, SubscriptionPlanSource } from './payments/sign-payments.gate.js';
import { SignPaymentsPublicController } from './payments/sign-payments-public.controller.js';
import { SignPaymentsSenderController } from './payments/sign-payments-sender.controller.js';
import { StripeConnectPaymentProvider } from './payments/stripe-connect-payment.provider.js';

// DOC-3/DOC-4 — apps/sign-service composition root. Composes the ATS-neutral
// E-Sign domain (EsignModule.forRoot) and binds the full DOC-4 executed-document
// producer chain in the SAME module scope so EsignService's optional
// EXECUTION_PRODUCER_PORT resolves: rendering (pdf-lib), source pull (HTTP to
// apps/ats-service), signing notification (Mailer), the evidence signer (KMS when
// configured, else software), and the operational event bus (SNS when
// configured, else the local no-op) + transactional outbox.
@Module({
  imports: [
    CommonModule,
    // M-A7 §3 — the public privacy request emails its one-time ownership link.
    MailerModule,
    // Multi-Provider directive §B — the plan/subscription allowance authority.
    // A1 — Business Professional eligibility reads the live ATS entitlement.
    SubscriptionModule.forRoot({
      imports: [EntitlementModule],
      // Sign Signup A1 §2.6 — checkout reads the (US) organization billing profile.
      providers: [
        { provide: PLAN_ELIGIBILITY_PORT, useClass: AtsPlanEligibilityAdapter },
        { provide: ORGANIZATION_BILLING_PROFILE_PORT, useClass: OrganizationBillingProfileAdapter },
        // India Billing Regions + Razorpay (directive v1.0 §4.4, Q6) — the account's routing country
        // (Personal: declared residence; Business: the organization's registered country).
        { provide: BILLING_COUNTRY_PORT, useClass: BillingCountryAdapter },
        // M-A12 A1-2 — in-app purchase needs exactly one active member (the purchaser).
        { provide: TENANT_MEMBERSHIP_PORT, useClass: TenantMembershipAdapter },
      ],
    }),
    // PX-V1 §8 (D-2) — the authenticated sender zone (v1/sign/sender/*). The
    // shared JwtAuthGuard resolves effective scopes SERVER-SIDE through org-service's
    // authorization endpoint (D-7(b) R-1; the entitlement read runs there too);
    // EntitlementGuard enforces the tenant `sign` capability; RolesGuard the scope.
    // Signer + internal surfaces mount none of these guards and are unchanged.
    AuthModule,
    AuthorizationModule,
    EntitlementModule,
    // D-7(b) R-3 — users, tenants, memberships, the roster and Sign seats come from org-service's read
    // contracts (ORG_IDENTITY_DIRECTORY, signed as `sign`; global so the dynamic modules inject it too).
    SignOrgDirectoryModule,
    // D-7(b) R-6 — libs/sign's organization facts (legal holds, account state, retention triggers) from
    // org-service (SIGN_ORG_FACTS_PORT + ORG_SIGN_RETENTION_DIRECTORY, signed as `sign`; global).
    SignOrgFactsModule,
    // Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — the compact-token authorization
    // resolver is org-service's authorization endpoint (signed aramo-org-s2s-v2 as `sign`, 1 s, no
    // caching, fail closed); the portal consumer resolves locally to the fixed portal scopes.
    EffectiveAuthorizationResolverModule.forRoot(
      () =>
        new OrgEffectiveAuthorizationHttpClient({
          caller: 'sign',
          portalScopes: [],
          onFailure: (reason) => new Logger('OrgEffectiveAuthorization').warn(`authorization unresolvable: ${reason}`),
        }),
    ),
    EsignModule.forRoot({
      // SubscriptionModule: A1 storage measurement of signed copies / certificates.
      // Documents Amendment A3-3 — no platform object storage: every envelope file is in the Sign bucket.
      imports: [MailerModule, SubscriptionModule],
      // PX-V1 F3 — EsignSignerController (declared at AppModule level) injects the
      // source resolver; export the token so Nest can resolve it at app boot.
      // SIGNING_NOTIFICATION_PORT must cross the boundary too: NativeAramoSignatureProvider
      // (an AppModule provider) @Optional-injects it, and while it was unexported the
      // notifier resolved to undefined — envelopes went SENT but the signer
      // invitation email was silently never sent (prod RTR, 2026-10-16).
      // Documents Amendment A2-3 — DOCUMENT_RENDERING_PORT too: Sign renders its template documents itself.
      extraExports: [DOCUMENT_SOURCE_PROVIDER_PORT, SIGNING_NOTIFICATION_PORT, DOCUMENT_STORAGE_PORT, DOCUMENT_RENDERING_PORT, ENVELOPE_NOTIFICATION_SERVICE, SignPurgeRepository, SignPurgeService, SignBrandingRepository, SignBrandingService, SignMessagingRepository, SignMessagingService, SIGNER_LINK_MESSAGING_PORT, IdentityVerificationService, OUTBOUND_MESSAGING_PORT, SignSmsConsentRepository, SmsConsentFacts],
      evidenceSigner: {
        provide: EVIDENCE_MANIFEST_SIGNER_PORT,
        // SX-1 item 4 — production refuses to boot without an asymmetric KMS
        // SIGN_VERIFY key (SIGN_KMS_KEY_ID); non-production keeps the software signer.
        useFactory: () => resolveEvidenceManifestSigner(process.env),
      },
      extraProviders: [
        { provide: DOCUMENT_RENDERING_PORT, useClass: PdfLibDocumentRenderingAdapter },
        // SX-2 — the Sign artifact bucket. Built at boot from SIGN_ARTIFACT_*: an invalid
        // setting (e.g. a non-integer SIGN_ARTIFACT_RETENTION_DAYS) refuses to boot.
        // Documents Amendment A3-3 (D-4) — SIGN_ARTIFACT_BUCKET unset refuses to boot too: every
        // envelope file is written to and read from the Sign bucket only.
        { provide: SignArtifactStore, useFactory: () => SignArtifactStore.requiredFromEnv(process.env) },
        { provide: DOCUMENT_STORAGE_PORT, useClass: EsignObjectStorageDocumentAdapter },
        // SX-2 item 7 — completion custody (called by ExecutionService) + its reconcile job.
        SignArtifactCustodyRepository,
        { provide: EXECUTED_ARTIFACT_CUSTODY_PORT, useClass: ExecutedArtifactCustodyService },
        SignArtifactReconcileWorker,
        // Feature-Parity §1.15 — the document seal signing provider (null = off). Built at
        // boot: an invalid SIGN_SEAL_* setting refuses to boot. B-T: the §1.18 RFC 3161
        // TrustedTimestampPort is bound to DOCUMENT_SEAL_TIMESTAMP_SOURCE below, so a seal is
        // PAdES B-T when a TSA is configured and B-B when it is not (the TSA port is null).
        { provide: DOCUMENT_SEAL_SIGNING_PROVIDER, useFactory: () => documentSealProviderFromEnv(process.env) },
        DocumentSealRetryWorker,
        // Retention and Purge directive (ebd41d99) — DocuSign-parity retention and purge.
        // DARK unless SIGN_PURGE_ENABLED=1 (writes refused, worker not scheduled).
        SignPurgeRepository,
        // Documents Amendment A4-3a (v1.1) — SignPurgeService (this module) purges the copies of an
        // envelope's pre-A2 render files: the archive repository must resolve HERE (it is @Optional).
        SignLegacyRenderArchiveRepository,
        SignPurgeService,
        SignPurgeWorker,
        // Feature-Parity §1.10 — branding store + the applied-branding service (signing pages,
        // emails via the mailer adapter, the certificate via SIGN_BRANDING_PORT). DARK.
        SignFeatureGate,
        SignBrandingRepository,
        SignBrandingService,
        { provide: SIGN_BRANDING_PORT, useExisting: SignBrandingService },
        { provide: DOCUMENT_SOURCE_PROVIDER_PORT, useClass: EnvelopeDocumentSourceResolver },
        { provide: SIGNING_NOTIFICATION_PORT, useClass: MailerSigningNotificationAdapter },
        { provide: EVENT_PUBLISHER_PORT, useFactory: () => eventPublisherFromEnv(process.env) },
        OutboxService,
        { provide: EXECUTION_PRODUCER_PORT, useClass: ExecutionService },
        // E-Sign OC v2 — canonical outbound lifecycle-event delivery: HMAC-signed
        // webhook publisher + the durable-outbox delivery service + the lifecycle
        // worker that drains it (E-Sign owns reliable delivery + retry).
        { provide: WEBHOOK_DELIVERY_PORT, useClass: HttpWebhookEventPublisher },
        OutboxDeliveryService,
        // Sign Unified Product S-5 — per-subscription webhook delivery (drained by the worker).
        SignWebhookDeliveryService,
        EsignDeliveryWorker,
        // Aramo Sign launch — lifecycle notifications (with delivery records), the
        // console-sender directory, and the envelope expiry sweep.
        { provide: SENDER_DIRECTORY_PORT, useClass: IdentitySenderDirectoryAdapter },
        // D-7(b) R-6 / S4b part 2 — the verified-email facts from the owners' contracts (org-service users/{id}
        // and verified-by-email, auth-service email-proof; PO ruling 2026-12-15).
        { provide: SIGN_VERIFIED_EMAIL_PORT, useClass: ContractSignVerifiedEmailAdapter },
        { provide: ENVELOPE_NOTIFICATION_SERVICE, useClass: EnvelopeNotificationService },
        EsignExpiryWorker,
        // Multi-Signer §4 — retries undelivered SEQUENTIAL next-signer invitations.
        SigningInvitationWorker,
        // A1 — kept artifacts (signed copies, certificates) count toward storage.
        { provide: STORAGE_ACCOUNTING_PORT, useClass: AramoSignStorageGate },
        // Feature-Parity §1.18 — the RFC 3161 TSA (null = off) and its "timestamp pending" retry job.
        { provide: TRUSTED_TIMESTAMP_PORT, useFactory: () => trustedTimestampFromEnv(process.env) },
        // §1.15 + §1.18 — the seal's signature time-stamp source is the same TSA (structurally
        // the DocumentSealTimestampSource interface); null when the TSA is off.
        { provide: DOCUMENT_SEAL_TIMESTAMP_SOURCE, useExisting: TRUSTED_TIMESTAMP_PORT },
        TrustedTimestampRetryWorker,
        // Feature-Parity §1.7 / §1.8 — inside the E-Sign module so SigningInvitationService
        // (sequential next-signer invitations) also reaches SIGNER_LINK_MESSAGING_PORT.
        SignFeatureGate,
        SignMessagingRepository,
        // SMS-CONSENT-1 — the certification / user consent store and the facts the SMS paths read
        // (inside the module: SignMessagingService texts links and codes from here).
        SignSmsConsentRepository,
        SmsConsentFacts,
        { provide: OUTBOUND_MESSAGING_PORT, useFactory: () => outboundMessagingFromEnv(process.env) },
        SignMessagingService,
        { provide: SIGNER_LINK_MESSAGING_PORT, useExisting: SignMessagingService },
        // Feature-Parity §1.9 + A1 — recipient identity verification, DARK: the provider is
        // disabled unless SIGN_ID_VERIFICATION_PROVIDER=stripe_identity (SIGN_STRIPE_IDENTITY_*);
        // KBA has no vendor (disabled adapter). Inside the module so the purge redacts too.
        // Sign usage metering (A3): the ONE usage port, bound to the metering ledger — it records
        // only while SIGN_USAGE_BILLING_ENABLED=1 (dark otherwise).
        { provide: IDENTITY_VERIFICATION_PORT, useFactory: () => identityVerificationProviderFromEnv(process.env) },
        { provide: KBA_PORT, useFactory: () => kbaProviderFromEnv(process.env) },
        { provide: SIGN_USAGE_RECORDER_PORT, useClass: SignMeteringUsageRecorder },
        IdentityVerificationService,
        // Feature-Parity §1.16 / §1.19 (Amendment A1) — QES (QTSP) and India e-stamp ports.
        // Env unset (the default) ⇒ disabled adapters; no vendor is contracted.
        { provide: QES_SIGNING_PORT, useFactory: () => qesSigningAdapterFromEnv(process.env) },
        { provide: ESTAMP_PORT, useFactory: () => estampAdapterFromEnv(process.env) },
      ],
    }),
  ],
  // Aramo Sign launch — self-service billing (v1/sign/billing), the governed
  // subscribing-owner activation and the provider reconciliation sweep.
  // Sign Unified Product S-4 — the Sign token endpoint, the Sign API and the
  // workspace's installation administration.
  // DOC-TEMPLATE-LIB-1 T-5 — the sender's template routes (Documents API over the signed channel).
  controllers: [EsignProviderController, EsignSignerController, EsignSenderController, EsignSenderTemplatesController, EsignSenderFormsController, SignFormsPublicController, EsignSenderTemplateStudioController, EsignSenderReportsController, EsignBillingController, SignOAuthController, SignOAuthAuthorizeController, SignConnectedAppsController, SignAgentCopyController, SignApiController, SignMcpController, SignOAuthMetadataController, IntegrationAdminController, RecipientInboxController, SignFoldersController, SignReportController, SignLegalController, SignAccountController, SavedSignatureController, SignMeSigningStatsController, SignMeNotificationsController, SignAppleRevokeController, SignPrivacyRequestController, SignPrivacyPublicController, SignTalentErasureController, SignRetentionController, SignBrandingController, SignBrandingPublicController, SignCustomRolesController, SignSenderMessagingController, SignRecipientVerificationController, SignWhatsAppWebhookController, SignSmsInboundWebhookController, SignIdentityVerificationController, SignPaymentsSenderController, SignPaymentsPublicController, EsignSenderRegulatedController, EsignSignerQesController, SenderPhoneStepUpController, SignCloudStorageController, SignSharePointController, SignSmsCertificationController, SignUserSmsConsentController, SignPersonalRiskInternalController],
  providers: [
    // D-7(b) (LOCKED) R-7 — the database-free adapters (were IdentityCoreModule's): the Personal send gate's
    // geo lookup, the privacy execution's Cognito retirement, the Personal risk step-up's SMS code.
    { provide: GEO_IP_PORT, useFactory: () => new MaxmindGeoIpAdapter() },
    { provide: IDENTITY_RETIREMENT_PORT, useFactory: () => identityRetirementFromEnv(process.env) },
    { provide: SMS_VERIFICATION_PORT, useFactory: () => smsVerificationAdapterFromEnv() },
    NativeAramoSignatureProvider,
    // SIGN-FREE-PARITY-1 S4 — the automatic reminder sweep (needs the provider's dispatch). Off by default.
    EsignAutoReminderWorker,
    AramoSignAllowanceGate,
    // India Billing Regions + Razorpay §4.4 — the routing country, also read by the billing controller.
    BillingCountryAdapter,
    SenderContextService,
    SenderEnvelopeService,
    // LIST-MODEL-1 LM-1 — the Agreements list.
    AgreementsService,
    // SIGN-FREE-PARITY-1 S6 — connected cloud storage (tokens encrypted under SIGN_CLOUD_TOKEN_KEY).
    SignCloudStorageRepository,
    CloudStorageService,
    // SIGN-FREE-PARITY-1 A6 — save signed copies back to the cloud (SIGN_CLOUD_SAVE_BACK_ENABLED=1).
    SignCloudSaveBackWorker,
    // Org Microsoft SharePoint Phase 3 R-7 — the organization's SharePoint filing and picker source.
    // Amendment A2-2 (LOCKED) — the organization connection is read through ORG_MICROSOFT_READER_V1,
    // bound to org-service's signed route GET /internal/org/microsoft/connection
    // (OrgMicrosoftConnectionClient, aramo-org-s2s-v2 caller sign); Sign never reads org_integration.
    SignSharePointRepository,
    OrgMicrosoftTokenClient,
    OrgMicrosoftConnectionClient,
    { provide: ORG_MICROSOFT_READER_V1, useExisting: OrgMicrosoftConnectionClient },
    SignSharePointService,
    SignSharePointFilingWorker,
    // M-A13 R-4 — Word to PDF conversion (dark unless SIGN_WORD_CONVERSION_ENABLED=1 + SIGN_WORD_CONVERTER_URL).
    { provide: WORD_CONVERSION_PORT, useFactory: () => wordConverterFromEnv(process.env) },
    EsignOwnerActivationService,
    EsignBillingReconcileWorker,
    // CCP-C1 — Stripe command outbox + webhook inbox worker (SIGN_BILLING_COMMANDS_ENABLED=1; off by default).
    EsignBillingCommandWorker,
    // Sign Feature Parity D-2 (A1) — metered usage reporting (SIGN_USAGE_BILLING_ENABLED=1; off by default).
    SignUsageReportWorker,
    // Remaining-Work A3 — the Aramo renewal notice (SIGN_RENEWAL_NOTICES_ENABLED=1; off by default).
    SignRenewalNoticeRecipients,
    SignRenewalNoticeWorker,
    AramoSignStorageGate,
    SignTokenService,
    SignApiGuard,
    SignPublicApiGate,
    SignApiRateLimiter,
    SignApiHousekeeping,
    SignApiIdempotency,
    McpToolsService,
    SignClientMetadataResolver,
    SignWebhookDisabledNotice,
    SignOAuthAuthorizeService,
    SignUserGrantTokenService,
    // D-7(b) R-1 — a delegated grant's refresh reads the user's current Sign scopes from org-service's
    // authorization endpoint (stateless client, no caching, 1 s, fail closed).
    {
      provide: SIGN_CURRENT_AUTHORIZATION,
      useFactory: () =>
        new OrgEffectiveAuthorizationHttpClient({
          caller: 'sign',
          portalScopes: [],
          onFailure: (reason) => new Logger('OrgEffectiveAuthorization').warn(`authorization unresolvable: ${reason}`),
        }),
    },
    SignApiService,
    IntegrationAdminService,
    // Sign Unified Product S-7 — the recipient inbox.
    RecipientInboxService,
    SignFoldersService,
    // DOC-TEMPLATE-LIB-1 T-5 — start an envelope from a Documents template.
    SignFeatureGate,
    // Feature-Parity §1.16 / §1.19 (Amendment A1) — QES and India e-stamp (dark).
    RegulatedSigningService,
    // Aramo-Documents-Service-Amendment-A2 A2-1 / A2-3 / A2-5 — the documents-service reads (template
    // list + the ONE approved-template contract), the organization-branding contract (org-service),
    // and Sign's own fill-in behind DOCUMENT_TEMPLATES_PORT.
    { provide: DOCUMENT_TEMPLATES_CONTRACT, useClass: DocumentTemplatesHttpAdapter },
    { provide: ORG_BRANDING_READER, useFactory: (): OrgBrandingReader => new OrgBrandingHttpClient('sign') },
    // Documents Amendment A3 (LOCKED) A3-9 / D-8 — the Personal workspace label's display name comes from
    // org-service's user display-name operation (same contract family, aramo-org-s2s-v2).
    { provide: ORG_USER_DISPLAY_NAME_READER, useFactory: (): OrgUserDisplayNameReader => new OrgUserDisplayNameHttpClient('sign') },
    { provide: DOCUMENT_TEMPLATES_PORT, useClass: SignTemplateFillService },
    SenderTemplatesService,
    // FORMS-1 — the Forms service and the robot check on a public form's start step (F-D4:
    // SIGN_TURNSTILE_SECRET; unset ⇒ every start is refused, fail closed).
    SignFormsService,
    { provide: ROBOT_CHECK_PORT, useFactory: () => robotCheckAdapterFromEnv() },
    { provide: DOCUMENT_TEMPLATE_STUDIO_PORT, useClass: DocumentTemplateStudioHttpAdapter },
    SenderTemplateStudioService,
    // Aramo Sign Feature-Parity §1.21 — custom roles: launch availability + plan entitlement gate.
    SignCustomRolesGate,
    { provide: SIGN_PLAN_FEATURE_READER, useClass: SubscriptionPlanFeatureReader },
    // SIGN-FREE-PARITY-1 S5 — WhatsApp is a per-plan feature.
    SignWhatsappPlanGate,
    SignCorrectPlanGate,
    // SMS-CONSENT-1 — signer SMS per plan (R-4), the one SMS rule, the organization certification
    // (v1/sign/sender/sms-certification) and the user's own consent (v1/sign/me/sms-consent). DARK.
    SignSmsPlanGate,
    SignSmsPolicy,
    SmsCertificationService,
    UserSmsConsentService,
    // Feature-Parity §1.13 — organization reports (dark behind sign.reports).
    SenderReportsService,
    // Aramo-Sign-Personal-Free-Launch-Directive-v1_1-LOCKED — the Personal sending
    // gate (inert while SIGN_PERSONAL_SIGNUP_MODE is off) and "Report this email".
    PersonalSendGate,
    // SIGN-FREE-PARITY-1 S2 — the sender's own SMS step-up code (v1/sign/personal/step-up),
    // dark unless SIGN_SENDER_PHONE_STEP_UP=1; it texts through OUTBOUND_MESSAGING_PORT.
    SenderPhoneStepUpService,
    ReportBudget,
    SignReportService,
    // Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5 (S4b) — the Personal risk state is Sign's:
    // PersonalRiskService (@aramo/sign, sign."TenantRiskState"), its events recorded through org-service's
    // audit-events command (caller sign), and the private /internal/sign/personal-risk/* routes org-service
    // (signup) and platform-admin (operator console) call (aramo-sign-s2s-v1, SIGN_S2S_KEY_ORG / _PLATFORM).
    PersonalRiskService,
    ...personalRiskAuditProviders,
    // Aramo Sign Personal (Free) — the Personal legal documents still to accept
    // (v1/sign/legal; consulted by the Personal send gate).
    PersonalLegalStatusService,
    // Privacy Notice 1.1 E-6 — the in-service notice of an upcoming legal version (v1/sign/legal/notices).
    // The upcoming-change source is the E-5 registry resolver (versions in state 'upcoming'),
    // merged with the governed UPCOMING_LEGAL_CHANGES list — one source of truth.
    LegalChangeBannerService,
    { provide: UPCOMING_LEGAL_CHANGE_SOURCE, useFactory: () => new RegistryUpcomingLegalChangeSource() },
    // Aramo Sign Personal (Free) — Settings → Close account (v1/sign/account).
    SignAccountService,
    // Aramo Sign Mobile (M-A3 §4, §9) — saved signatures (v1/sign/me/signature, /initials)
    // and the account-close purge of saved signatures and contacts.
    SavedSignatureService,
    SavedDataPurgeService,
    // M-A15 — the saved signature on the web signing page (v1/sign/signing/document, /saved-mark).
    GuestSavedMarksService,
    // Field-test batch 1 SIG-11 (+A1) — the signer's own profile values (v1/sign/signing/document).
    SignerProfilePrefillService,
    // SIGN-REUSE-VALUES-1 — the signer's own earlier values on the same template (document + reuse-values).
    SignerReuseValuesService,
    // Aramo Sign Mobile M-A12 — Find in document, and the user's profile / settings / app issues.
    DocumentTextLayerService,
    SignMeProfileService,
    // Aramo Sign Mobile M-A14 — "Auto suggest fields" (R-3) and the user's own signing stats (R-4).
    FieldSuggestionsService,
    SignMeSigningStatsService,
    // Aramo Sign Mobile (M-A3 §1, §2, §9) — feed, devices, preferences; the outbox
    // fan-out + push delivery worker (PUSH_DELIVERY_PORT, SIGN_PUSH_DELIVERY, default
    // disabled); the account-close convenience-data purge.
    SignNotificationRepository,
    SignMeNotificationsService,
    SignAppleRevokeService,
    { provide: PUSH_DELIVERY_PORT, useFactory: () => pushDeliveryFromEnv(process.env) },
    { provide: DEVICE_SESSION_LIVENESS, useClass: AuthStorageDeviceSessionLiveness },
    NotificationFanoutService,
    PushDeliveryService,
    NotificationPushWorker,
    ConvenienceDataPurgeService,
    // Privacy Notice 1.1 remediation (E-1 to E-4) — retention cleanup. The worker is OFF
    // unless SIGN_RETENTION_WORKER_ENABLED=1 (E-4 also needs SIGN_RETENTION_QUEUE_CLEANUP_ENABLED=1).
    SignRetentionRepository,
    SignRetentionService,
    SignRetentionWorker,
    // Aramo-Sign-Mobile-Amendment-M-A7 §3 — privacy requests + staged deletion execution.
    SignPrivacyRepository,
    // Documents Amendment A4-1 — the archive of the pre-A2 render records (account deletion).
    SignLegacyRenderArchiveRepository,
    SignTalentErasureRepository,
    SignTalentErasureService,
    PrivacyWebBudget,
    SignPrivacyRequestService,
    SignPrivacyExecutionService,
    SignPrivacyExecutionWorker,
    // Feature-Parity §1.7 / §1.9 — the sender's messaging choices and the SMS one-time code.
    RecipientOtpService,
    SenderMessagingService,
    // Aramo Sign 1.14 — payments (Stripe Connect adapter of the vendor-neutral port; inert
    // unless SIGN_STRIPE_CONNECT_ENABLED=1 with both SIGN_STRIPE_CONNECT_* keys, and
    // sign.payments AVAILABLE, and the plan entitled).
    { provide: SIGN_PAYMENT_PROVIDER_PORT, useClass: StripeConnectPaymentProvider },
    { provide: SIGN_PAYMENTS_PLAN_SOURCE, useClass: SubscriptionPlanSource },
    SignPaymentsGate,
    SignPaymentService,
    // M-A8 §3.5 — the identity retirement port is bound above from @aramo/identity-contracts (D-7(b) R-7); the
    // dependency inspector is org-service's privacy contract.
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware).forRoutes('*');
  }
}

// D-7(b) (LOCKED) S1 — re-exported for a test bootstrap of this AppModule (pact/provider/src/verify-sign.ts may
// import sign-service only through @aramo/sign-service): the delegated-grant refresh's authorization binding.
export { SIGN_CURRENT_AUTHORIZATION } from './integrations/user-grant-token.service.js';
