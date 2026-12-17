import { DynamicModule, Module, ModuleMetadata, Provider, type Type } from '@nestjs/common';

import { PrismaService } from './prisma/prisma.service.js';
import { EsignRepository } from './esign.repository.js';
import { EsignService } from './esign.service.js';
import { EsignSenderRepository } from './sender-workspace.repository.js';
import { SignReportRepository } from './sign-report.repository.js';
import { SignAgentRepository, SignApiRateRepository, SignIntegrationRepository, SignUserGrantRepository, SignWebhookRepository } from './integration.repository.js';
import { RecipientInboxRepository } from './recipient-inbox.repository.js';
import { EVIDENCE_MANIFEST_SIGNER_PORT, SoftwareEvidenceManifestSigner } from './ports/evidence-manifest-signer.port.js';
import { SigningInvitationService } from './signing-invitation.service.js';
import { AbuseReportService } from './abuse-report.service.js';
import { SignIdempotencyRepository } from './sign-idempotency.repository.js';
import { SignSavedSignatureRepository } from './sign-saved-signature.repository.js';
import { GuestSavedMarksRepository } from './guest-saved-marks.repository.js';
import { SignerReuseValuesRepository } from './signer-reuse-values.repository.js';
import { SignContactRepository } from './sign-contact.repository.js';
import { SignFormRepository } from './forms/sign-form.repository.js';
import { SignUserProfileRepository } from './sign-user-profile.repository.js';
import { SignUserFolderRepository } from './sign-user-folder.repository.js';
import { SIGNER_ATTESTED_NAME_PORT } from './ports/signer-attested-name.port.js';
import { PrismaSignerAttestedNameAdapter } from './prisma-signer-attested-name.adapter.js';
import { TrustedTimestampService } from './trusted-timestamp/trusted-timestamp.service.js';
import { SignPaymentRepository } from './payments/sign-payment.repository.js';
import { DocumentSealService } from './document-seal/document-seal.service.js';
import { QesWorkflowService } from './regulated/qes-workflow.service.js';
import { EstampWorkflowService } from './regulated/estamp-workflow.service.js';

// DOC-3/DOC-4 — the ATS-neutral E-Sign domain module. The composition root
// (apps/sign-service) supplies the EvidenceManifestSignerPort via forRoot:
// DOC-3 ships the SOFTWARE signer as the default; DOC-4 rebinds it to the
// KMS-backed signer, env-gated, WITHOUT libs/sign gaining any provider SDK.
// The composition root also binds SIGNING_NOTIFICATION_PORT + the executed-
// document producer (EXECUTION_PRODUCER_PORT). No ATS/cip import.
const DEFAULT_EVIDENCE_SIGNER: Provider = {
  provide: EVIDENCE_MANIFEST_SIGNER_PORT,
  useClass: SoftwareEvidenceManifestSigner,
};

@Module({})
export class EsignModule {
  static forRoot(opts?: {
    evidenceSigner?: Provider;
    extraProviders?: Provider[];
    // Tokens from extraProviders that must cross the module boundary so an
    // AppModule-level controller can inject them (e.g. DOCUMENT_SOURCE_PROVIDER_PORT
    // for the signer source route). Constrained to configured provider tokens —
    // NOT a broad export escape hatch. A class token is allowed for a provider that
    // itself depends on extraProviders (Retention and Purge: SignPurgeRepository and
    // SignPurgeService need OutboxService and SignArtifactStore).
    extraExports?: Array<string | symbol | Type<unknown>>;
    imports?: ModuleMetadata['imports'];
  }): DynamicModule {
    return {
      module: EsignModule,
      imports: opts?.imports ?? [],
      providers: [
        PrismaService,
        EsignRepository,
        EsignService,
        // PX-1 — sender workspace reads + DRAFT authoring writes.
        EsignSenderRepository,
        // Feature-Parity §1.13 — read-only organization reports.
        SignReportRepository,
        // Sign Unified Product S-4 — application registry, installations, credentials.
        SignIntegrationRepository,
        SignUserGrantRepository,
        SignApiRateRepository,
        SignAgentRepository,
        // Sign Unified Product S-5 — webhook subscriptions + per-subscription delivery.
        SignWebhookRepository,
        // Sign Unified Product S-7 — the recipient inbox.
        RecipientInboxRepository,
        // Multi-Signer §4 — durable delivery of the next sequential signer's invitation.
        SigningInvitationService,
        // Personal Free v1.1 §6.4 — abuse reports.
        AbuseReportService,
        // Sign Mobile M-A3 §4/§5/§7 — request idempotency, saved signatures, contacts.
        SignIdempotencyRepository,
        SignSavedSignatureRepository,
        // M-A15 §3 — whose saved signature a signing session may use.
        GuestSavedMarksRepository,
        SignerReuseValuesRepository,
        SignContactRepository,
        // FORMS-1 R-1 — the Forms tables.
        SignFormRepository,
        // M-A12 W1-E / W1-F — profile, settings, app-issue metadata, template favorites.
        SignUserProfileRepository,
        SignUserFolderRepository,
        // M-A6 §2.2 × M-A5 §3.4 — a HOSTED signer's SIGNER_PROFILE name is the name
        // they attested at disclosure (SignerDisclosureAcceptance.attested_name).
        { provide: SIGNER_ATTESTED_NAME_PORT, useClass: PrismaSignerAttestedNameAdapter },
        // Feature-Parity §1.18 — RFC 3161 timestamps. Off unless the composition root
        // binds TRUSTED_TIMESTAMP_PORT to a TSA adapter (apps/sign-service, SIGN_TSA_URL).
        TrustedTimestampService,
        // Sign 1.14 — payment collection records (Stripe Connect; dark until enabled).
        SignPaymentRepository,
        // Feature-Parity §1.15 — the PAdES document seal. Inert unless the composition
        // root binds DOCUMENT_SEAL_SIGNING_PROVIDER (env + feature availability).
        DocumentSealService,
        // Feature-Parity §1.16 / §1.19 (Amendment A1) — QES and India e-stamp workflows.
        // Their vendor ports (QES_SIGNING_PORT, ESTAMP_PORT) come from extraProviders;
        // unbound, both are disabled.
        QesWorkflowService,
        EstampWorkflowService,
        opts?.evidenceSigner ?? DEFAULT_EVIDENCE_SIGNER,
        ...(opts?.extraProviders ?? []),
      ],
      exports: [PrismaService, EsignRepository, EsignService, EsignSenderRepository, SignReportRepository, SignIntegrationRepository, SignUserGrantRepository, SignApiRateRepository, SignAgentRepository, SignWebhookRepository, RecipientInboxRepository, SigningInvitationService, AbuseReportService, SignIdempotencyRepository, SignSavedSignatureRepository, GuestSavedMarksRepository, SignerReuseValuesRepository, SignContactRepository, SignFormRepository, SignUserProfileRepository, SignUserFolderRepository, TrustedTimestampService, ...(opts?.extraExports ?? []), SignPaymentRepository, DocumentSealService, QesWorkflowService, EstampWorkflowService],
    };
  }
}
