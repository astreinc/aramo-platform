import { Body, type CanActivate, Controller, Get, Headers, HttpCode, HttpStatus, Inject, Injectable, Logger, Optional, Param, Post, Query, Req, UseFilters, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, AramoExceptionFilter, RequestId } from '@aramo/common';
import {
  currentDisclosure,
  DOCUMENT_SOURCE_PROVIDER_PORT,
  type DocumentSourceProviderPort,
  ENVELOPE_NOTIFICATION_SERVICE,
  type EnvelopeNotificationService,
  EsignRepository,
  EsignService,
} from '@aramo/sign';
import {
  AttestedNameRequiredError,
  DisclosureNotAcceptedError,
  DisclosureVersionInvalidError,
  EnvelopeAlreadyExecutedError,
  EnvelopeCorrectionInProgressError,
  EnvelopeAmbiguousError,
  EnvelopeIllegalTransitionError,
  EnvelopeNotFoundError,
  ReminderNotAllowedError,
  SignerNotYetEligibleError,
  SigningInvitationService,
  SignatureFieldIncompleteError,
  SignatureFieldValueRefusedError,
  SignerNotFoundError,
  SigningSessionExpiredError,
  SigningSessionInvalidError,
  SignerAccessCodeLockedError,
  SignerAccessCodeRequiredError,
  DelegationRefusedError,
} from '@aramo/sign';
import { type CreateEnvelopeRequest } from '@aramo/documents-contracts';

import { NativeAramoSignatureProvider, assertNotPurged } from './native-aramo-signature.provider.js';
import { SIGN_DELEGATE_SIGNING_FEATURE, SignFeatureGate } from './sign-feature.gate.js';
import { RecipientOtpService } from './messaging/recipient-otp.service.js';
import { identityVerificationHttpError } from './identity-verification/identity-verification-http-error.js';
import { DocumentTextLayerService } from './text-layer/document-text-layer.service.js';
import { GuestSavedMarksService, savedMarkNotAllowed } from './signing/guest-saved-marks.service.js';
import { SignerProfilePrefillService } from './signing/signer-profile-prefill.service.js';
import { SignerReuseValuesService, reuseOfferUnavailable } from './signing/signer-reuse-values.service.js';

// DOC-3 — the E-Sign HTTP API. The /envelopes surface is the provider seam that
// apps/ats-service's SignatureProviderPort adapter calls (trusted service-to-service:
// authoritative tenant_id is passed by the caller). The /signing surface is the
// public signer transport (tenant resolved FROM the capability token, never the
// client). TRANSPORT ONLY — no RTR/Submittal/Offer/recruiter-workflow logic.
//
// IC-3 PR-8 / PX-V1 §11 — THREE auth zones, never merged:
//   1. v1/sign/envelopes  — internal service-to-service (this file; no JWT; the
//      caller is the trusted ATS adapter and passes the authoritative tenant_id).
//   2. v1/sign/sender/*   — the AUTHENTICATED SENDER surface (PX-V1 §8 D-2):
//      ABSENT at the PR-8 baseline. When built it MUST mount
//      `@EsignSenderBoundary()` from @aramo/identity (shared-identity JWT →
//      esign consumer → tenant `sign` capability → effective
//      `sign:envelope:send`); activation also needs apps/esign-web, the
//      esign.aramo.ai ingress and the sign-service → auth/entitlement/
//      authorization wiring (3-place per CLAUDE.md). PR-8 adds NO sender route
//      here on purpose (no dark, unauthenticated send API).
//   3. v1/sign/signing    — capability-token signer transport (below).

export function toHttp(e: unknown, requestId: string): AramoError {
  if (e instanceof EnvelopeNotFoundError) return new AramoError('ENVELOPE_NOT_FOUND', e.message, 404, { requestId });
  if (e instanceof EnvelopeIllegalTransitionError) return new AramoError('ENVELOPE_ILLEGAL_TRANSITION', e.message, 409, { requestId });
  // ES-1 — any signer action on a terminal (COMPLETED|DECLINED|VOIDED|EXPIRED) envelope.
  if (e instanceof EnvelopeAlreadyExecutedError) return new AramoError('ENVELOPE_ALREADY_EXECUTED', e.message, 409, { requestId });
  // SIGN-CORRECT-1 A2 — the sender is correcting the envelope; the signer retries after the pause.
  if (e instanceof EnvelopeCorrectionInProgressError) {
    return new AramoError('ENVELOPE_ILLEGAL_TRANSITION', 'The sender is updating this document. Please try again in a few minutes.', 423, {
      requestId,
      details: { reason: 'correction_in_progress', retry_after: e.until.toISOString() },
    });
  }
  if (e instanceof SignerNotFoundError) return new AramoError('SIGNER_NOT_FOUND', e.message, 404, { requestId });
  if (e instanceof SigningSessionExpiredError) return new AramoError('SIGNING_SESSION_EXPIRED', e.message, 401, { requestId });
  if (e instanceof SigningSessionInvalidError) return new AramoError('SIGNING_SESSION_INVALID', e.message, 401, { requestId });
  if (e instanceof DisclosureNotAcceptedError) return new AramoError('DISCLOSURE_NOT_ACCEPTED', e.message, 409, { requestId });
  // M-A6 §2.3 — details.reason names the completion rule that failed.
  if (e instanceof SignatureFieldIncompleteError) {
    return new AramoError('SIGNATURE_FIELD_INCOMPLETE', e.message, 409, { requestId, details: { reason: e.reason, ...(e.group_key !== undefined ? { group_key: e.group_key } : {}) } });
  }
  // M-A6 §2.2/§2.3 — a refused fill value (server-filled name; check-box value).
  if (e instanceof SignatureFieldValueRefusedError) return new AramoError('VALIDATION_ERROR', e.message, 400, { requestId, details: { reason: e.reason, field_id: e.fieldId } });
  if (e instanceof EnvelopeAmbiguousError) return new AramoError('ESIGN_ENVELOPE_AMBIGUOUS', e.message, 409, { requestId });
  if (e instanceof ReminderNotAllowedError) return new AramoError('ESIGN_REMINDER_NOT_ALLOWED', e.message, 409, { requestId });
  // Multi-Signer §4 — a SEQUENTIAL signer acting before every earlier signer has signed.
  // Feature-Parity §1.17 — details.reason witness_signer_not_signed for a witness acting early.
  if (e instanceof SignerNotYetEligibleError) {
    return new AramoError('SIGNER_NOT_YET_ELIGIBLE', e.message, 409, { requestId, ...(e.reason !== undefined ? { details: { reason: e.reason } } : {}) });
  }
  // Feature-Parity §1.9 — the recipient's access code (never echoed).
  if (e instanceof SignerAccessCodeRequiredError) {
    return new AramoError('SIGNER_ACCESS_CODE_REQUIRED', e.message, 403, {
      requestId,
      details: { reason: e.reason, ...(e.attemptsRemaining !== undefined ? { attempts_remaining: e.attemptsRemaining } : {}) },
    });
  }
  if (e instanceof SignerAccessCodeLockedError) return new AramoError('SIGNER_ACCESS_CODE_LOCKED', e.message, 423, { requestId, details: { reason: 'access_code_locked' } });
  // Feature-Parity §1.17 — a refused delegation, with a stable details.reason.
  if (e instanceof DelegationRefusedError) {
    if (e.reason === 'delegate_invalid' || e.reason === 'delegate_email_on_envelope') {
      return new AramoError('VALIDATION_ERROR', e.reason === 'delegate_invalid' ? 'Enter the name and a valid email of the person to delegate to' : 'That person is already a recipient of this envelope', 400, { requestId, details: { reason: e.reason } });
    }
    return new AramoError('ENVELOPE_ILLEGAL_TRANSITION', 'This signature cannot be delegated', 409, { requestId, details: { reason: e.reason } });
  }
  // Aramo Sign launch (A-7) — unknown disclosure version or mismatching text hash.
  if (e instanceof DisclosureVersionInvalidError) return new AramoError('VALIDATION_ERROR', e.message, 400, { requestId });
  // M-A5 §3.4 — a hosted session's disclosure needs the signer's confirmed name.
  if (e instanceof AttestedNameRequiredError) return new AramoError('VALIDATION_ERROR', e.message, 400, { requestId, details: { reason: 'attested_name_required', field: 'attested_name' } });
  // Feature-Parity §1.9 — identity verification required / locked / unavailable.
  const idv = identityVerificationHttpError(e, requestId);
  if (idv !== null) return idv;
  return e instanceof AramoError ? e : new AramoError('INTERNAL_ERROR', e instanceof Error ? e.message : String(e), 500, { requestId });
}

function validate(cond: boolean, message: string, requestId: string): void {
  if (!cond) throw new AramoError('VALIDATION_ERROR', message, 400, { requestId });
}

// The canonical error envelope ({ error: { code, message, details } }) so the ATS
// adapter receives typed refusals (e.g. the Aramo Sign allowance) rather than a
// bare 500.
// Aramo-Sign-Domain-Isolation-Reconciliation-V1-Directive-v1_0-LOCKED §3 H-2 — the legacy
// unauthenticated provider seam FAILS CLOSED. apps/ats-service no longer has any path to it (the ATS
// uses the authenticated Sign API), so every request is refused as not found unless an
// operator explicitly re-enables it (SIGN_INTERNAL_PROVIDER_SEAM_ENABLED=1, default off;
// tests and an emergency rollback only).
export function internalProviderSeamEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['SIGN_INTERNAL_PROVIDER_SEAM_ENABLED'] === '1';
}

@Injectable()
export class InternalProviderSeamGuard implements CanActivate {
  canActivate(): boolean {
    if (internalProviderSeamEnabled()) return true;
    throw new AramoError('NOT_FOUND', 'Not found', 404, { requestId: '' });
  }
}

@UseFilters(AramoExceptionFilter)
@UseGuards(InternalProviderSeamGuard)
@Controller('v1/sign/envelopes')
export class EsignProviderController {
  constructor(private readonly provider: NativeAramoSignatureProvider) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() body: CreateEnvelopeRequest, @RequestId() requestId: string) {
    validate(typeof body?.tenant_id === 'string', 'tenant_id is required', requestId);
    validate(typeof body?.subject === 'string' && body.subject.length > 0, 'subject is required', requestId);
    validate(Array.isArray(body?.documents) && body.documents.length > 0, 'at least one document is required', requestId);
    validate(Array.isArray(body?.signers) && body.signers.length > 0, 'at least one signer is required', requestId);
    try {
      return await this.provider.createEnvelope(body);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // COMM-RECRUITER-W1 (W1-C1) — reverse envelope lookup. Declared BEFORE `:id` so
  // the literal path is not shadowed by the param route. Returns { envelope } with
  // the single non-terminal envelope or null; ESIGN_ENVELOPE_AMBIGUOUS when >1.
  @Get('for-document')
  @HttpCode(HttpStatus.OK)
  async forDocument(
    @Query('tenant_id') tenantId: string,
    @Query('document_ref') documentRef: string,
    @Query('document_revision_ref') revisionRef: string,
    @RequestId() requestId: string,
  ) {
    validate(typeof tenantId === 'string', 'tenant_id is required', requestId);
    validate(typeof documentRef === 'string', 'document_ref is required', requestId);
    validate(typeof revisionRef === 'string', 'document_revision_ref is required', requestId);
    try {
      const envelope = await this.provider.findEnvelopeForDocument(tenantId, documentRef, revisionRef);
      return { envelope };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post(':id/send')
  @HttpCode(HttpStatus.OK)
  async send(@Param('id') id: string, @Body() body: { tenant_id: string }, @RequestId() requestId: string) {
    validate(typeof body?.tenant_id === 'string', 'tenant_id is required', requestId);
    try {
      return await this.provider.sendEnvelope(body.tenant_id, id);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // COMM-RECRUITER-W1 (W1-C2) — same-envelope reminder (NOT a resend/new envelope).
  @Post(':id/remind')
  @HttpCode(HttpStatus.OK)
  async remind(@Param('id') id: string, @Body() body: { tenant_id: string }, @RequestId() requestId: string) {
    validate(typeof body?.tenant_id === 'string', 'tenant_id is required', requestId);
    try {
      return await this.provider.remindEnvelopeSigner(body.tenant_id, id);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  async get(@Param('id') id: string, @Query('tenant_id') tenantId: string, @RequestId() requestId: string) {
    validate(typeof tenantId === 'string', 'tenant_id is required', requestId);
    try {
      return await this.provider.getEnvelope(tenantId, id);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post(':id/void')
  @HttpCode(HttpStatus.OK)
  async void(@Param('id') id: string, @Body() body: { tenant_id: string; reason: string }, @RequestId() requestId: string) {
    validate(typeof body?.tenant_id === 'string', 'tenant_id is required', requestId);
    validate(typeof body?.reason === 'string' && body.reason.length > 0, 'reason is required', requestId);
    try {
      return await this.provider.voidEnvelope(body.tenant_id, id, body.reason);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get(':id/evidence')
  @HttpCode(HttpStatus.OK)
  async evidence(@Param('id') id: string, @Query('tenant_id') tenantId: string, @RequestId() requestId: string) {
    validate(typeof tenantId === 'string', 'tenant_id is required', requestId);
    try {
      return await this.provider.getEvidence(tenantId, id);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // DOC-4 (R-4-7) — executed-artifact pull for the Documents write-back (bytes
  // as base64; the bus carries only refs).
  @Get(':id/executed')
  @HttpCode(HttpStatus.OK)
  async executed(@Param('id') id: string, @Query('tenant_id') tenantId: string, @RequestId() requestId: string) {
    validate(typeof tenantId === 'string', 'tenant_id is required', requestId);
    try {
      return await this.provider.getExecutedArtifacts(tenantId, id);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }
}

// The signer page (sign-web) maps failures by error CODE (SIGNING_SESSION_INVALID,
// SIGNING_SESSION_EXPIRED, ENVELOPE_ALREADY_EXECUTED, …) to its dedicated end
// states; the canonical envelope {error:{code,message,request_id}} carries it.
// Without this filter Nest emitted {statusCode,message} and every bad or expired
// link fell to the generic "Something went wrong" screen.
@Controller('v1/sign/signing')
@UseFilters(AramoExceptionFilter)
export class EsignSignerController {
  private readonly logger = new Logger('EsignSignerController');

  constructor(
    private readonly service: EsignService,
    private readonly repo: EsignRepository,
    @Inject(DOCUMENT_SOURCE_PROVIDER_PORT) private readonly sourceProvider: DocumentSourceProviderPort,
    @Optional() @Inject(ENVELOPE_NOTIFICATION_SERVICE) private readonly notifications?: EnvelopeNotificationService,
    @Optional() private readonly invitations?: SigningInvitationService,
    // Feature-Parity §1.17 — delegate signing is refused while sign.delegate_signing is not available.
    @Optional() private readonly features?: SignFeatureGate,
    // Feature-Parity §1.9 — the SMS one-time-code gate (sender-set SMS_OTP). Unbound = none.
    @Optional() private readonly verification?: RecipientOtpService,
    // Aramo Sign Mobile M-A12 W1-C.2 — "Find in document" (unbound ⇒ 503).
    @Optional() private readonly textLayer?: DocumentTextLayerService,
    // M-A15 — the saved signature on the web signing page (unbound ⇒ never offered).
    @Optional() private readonly savedMarks?: GuestSavedMarksService,
    // Field-test batch 1 SIG-11 (+A1) — the signer's own profile values (unbound ⇒ never offered).
    @Optional() private readonly profilePrefill?: SignerProfilePrefillService,
    // SIGN-REUSE-VALUES-1 — the signer's own earlier values on the same template (unbound ⇒ never offered).
    @Optional() private readonly reuseValues?: SignerReuseValuesService,
  ) {}

  // Resolve the session and, when the sender set SMS_OTP on this recipient, require a
  // verified code for this session (403 recipient_verification_required).
  private async verifiedSession(token: string, requestId: string) {
    const ctx = await this.service.resolveSession(token);
    await this.verification?.assertVerified(ctx, requestId);
    return ctx;
  }

  // Aramo-Sign-Feature-Parity-Program-Directive-v1_0-LOCKED §1.9 — the recipient enters
  // the access code the sender set, before anything of the envelope is shown. Token-
  // authorized; the code is never logged or echoed. Wrong codes are counted and the
  // fifth locks the recipient out (423 SIGNER_ACCESS_CODE_LOCKED). A recipient without
  // an access code verifies trivially.
  @Post('access-code')
  @HttpCode(HttpStatus.OK)
  async accessCode(@Body() body: { token: string; access_code: string }, @Req() req: Request, @RequestId() requestId: string, @Headers('user-agent') userAgent?: string) {
    validate(typeof body?.token === 'string' && body.token.length > 0, 'token is required', requestId);
    validate(typeof body?.access_code === 'string' && body.access_code.length > 0 && body.access_code.length <= 256, 'access_code is required', requestId);
    try {
      return await this.service.verifyRecipientAccessCode(body.token, body.access_code, { ip_address: req.ip, user_agent: userAgent });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // Feature-Parity §1.17 — delegate signing. A signer whose envelope allows delegation
  // hands their signature to another person before signing. The signer's link stops
  // working; the delegate receives their own signing link by email.
  @Post('delegate')
  @HttpCode(HttpStatus.OK)
  async delegate(@Body() body: { token: string; name: string; email: string; reason?: string }, @RequestId() requestId: string) {
    validate(typeof body?.token === 'string' && body.token.length > 0, 'token is required', requestId);
    validate(typeof body?.name === 'string' && body.name.trim().length > 0, 'name is required', requestId);
    validate(typeof body?.email === 'string' && body.email.trim().length > 0, 'email is required', requestId);
    validate(body?.reason === undefined || (typeof body.reason === 'string' && body.reason.length <= 500), 'reason must be text of at most 500 characters', requestId);
    (this.features ?? new SignFeatureGate()).assertAvailable(SIGN_DELEGATE_SIGNING_FEATURE, requestId);
    try {
      const ctx = await this.service.resolveSession(body.token);
      await this.service.delegateSigner(ctx, { name: body.name, email: body.email, ...(body.reason !== undefined ? { reason: body.reason } : {}) });
      // After commit: issue the delegate's link and email it (durable; the worker retries).
      await this.invitations?.dispatch({ tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id }).catch((err: unknown) => {
        this.logger.warn(`delegate invitation deferred to the worker — envelope ${ctx.envelope_id}: ${(err as Error).message}`);
      });
      return { delegated: true };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // Aramo Sign launch (A-7) — the CURRENT server-held disclosure the signer must
  // accept: version, exact text and its sha256. Token-authorized like every signer
  // route; the signer app sends version + hash back on acceptance.
  @Post('disclosure-text')
  @HttpCode(HttpStatus.OK)
  async disclosureText(@Body() body: { token: string }, @RequestId() requestId: string) {
    validate(typeof body?.token === 'string' && body.token.length > 0, 'token is required', requestId);
    try {
      const ctx = await this.verifiedSession(body.token, requestId);
      const d = currentDisclosure();
      // Sign Mobile M-A3 §3 — the sender's plain-text message, shown on the consent
      // screen (sender-supplied; not part of the disclosure text or its hash).
      const message = await this.service.signerEnvelopeMessage(ctx);
      return { disclosure_version: d.version, text: d.text, text_sha256: d.text_sha256, message };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // Aramo Sign launch — the signer's signed copy. Authorized by the time-limited
  // access token from the completion email (not a signing session): returns the
  // executed document(s) and the certificate of completion of a COMPLETED
  // envelope. Tenant resolved server-side from the grant.
  @Post('executed')
  @HttpCode(HttpStatus.OK)
  async executed(@Body() body: { token: string }, @RequestId() requestId: string) {
    validate(typeof body?.token === 'string' && body.token.length > 0, 'token is required', requestId);
    try {
      const grant = await this.service.resolveExecutedAccess(body.token);
      const full = await this.repo.getEnvelopeFull(grant.tenant_id, grant.envelope_id);
      const titles = new Map(full.documents.map((d) => [d.id, d.title]));
      const docs = await this.repo.listExecutedDocuments(grant.tenant_id, grant.envelope_id);
      const cert = await this.repo.getExecutionCertificate(grant.tenant_id, grant.envelope_id);
      const purged = assertNotPurged(docs, cert, grant.envelope_id);
      return {
        subject: full.subject,
        completed_at: full.completed_at ? full.completed_at.toISOString() : null,
        documents: docs.map((d) => ({
          title: titles.get(d.envelope_document_id) ?? 'Signed document',
          content_type: 'application/pdf',
          executed_base64: Buffer.from(purged.executed(d)).toString('base64'),
        })),
        certificate_base64: cert === null ? null : Buffer.from(purged.certificate(cert)).toString('base64'),
      };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // Aramo-Sign-Unified-Product-Amendment-M-A5 §2.2 — an ON_SEND copy recipient's
  // view. Authorized by the COPY_VIEW access token from the RECIPIENT_COPY email
  // (not a signing session). Returns the SOURCE documents only — values are stamped
  // only at completion, so they carry no signer data — and NO recipient list, signer
  // data, tenant id or internal ids. Tenant resolved server-side from the grant.
  @Post('copy')
  @HttpCode(HttpStatus.OK)
  async copy(@Body() body: { token: string }, @RequestId() requestId: string) {
    validate(typeof body?.token === 'string' && body.token.length > 0, 'token is required', requestId);
    try {
      const grant = await this.service.resolveCopyAccess(body.token);
      const full = await this.repo.getEnvelopeFull(grant.tenant_id, grant.envelope_id);
      const documents = [];
      for (const d of full.documents) {
        const bytes = await this.sourceProvider.getSourcePdf({
          tenant_id: grant.tenant_id,
          source_mode: d.source_mode === 'OWNED' ? 'OWNED' : 'CORE_REF',
          document_ref: d.document_ref,
          document_revision_ref: d.document_revision_ref,
          source_object_key: d.source_object_key,
        });
        documents.push({ title: d.title, content_type: d.content_type ?? 'application/pdf', source_base64: Buffer.from(bytes).toString('base64') });
      }
      return { subject: full.subject, sent_at: full.sent_at ? full.sent_at.toISOString() : null, documents };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // PX-V1 F3 — the signer document VIEW: positioned fields + document metadata for
  // the Sign Web viewer. Token-authorized (tenant resolved server-side),
  // disclosure-gated. Returns NO tenant_id and NO source bytes.
  @Post('document')
  @HttpCode(HttpStatus.OK)
  async document(@Body() body: { token: string }, @RequestId() requestId: string) {
    validate(typeof body?.token === 'string' && body.token.length > 0, 'token is required', requestId);
    try {
      const ctx = await this.verifiedSession(body.token, requestId);
      const view = await this.service.getSignerDocumentView(ctx);
      // M-A15 §4.1 — after the view's gates: whose saved signature this session may use.
      const saved_marks = (await this.savedMarks?.viewFor(ctx)) ?? null;
      // M-A16 §3 — the finished screen's "Save to my Aramo inbox" (emailed links only).
      const inbox_save_available = (await this.savedMarks?.inboxSaveAvailable(ctx)) ?? false;
      // SIG-11 (+A1) — a signed-in (SELF / INBOX) session only; otherwise null (D-2).
      const profile_prefill = (await this.profilePrefill?.prefillFor(ctx)) ?? null;
      // SIGN-REUSE-VALUES-1 (L-2) — the same signed-in rule; null when nothing qualifies.
      const reuse_offer = (await this.reuseValues?.offerFor(ctx)) ?? null;
      // B3 — the delegate action is offered only while sign.delegate_signing is available.
      return { ...view, can_delegate: view.can_delegate === true && (this.features ?? new SignFeatureGate()).isAvailable(SIGN_DELEGATE_SIGNING_FEATURE), saved_marks, inbox_save_available, profile_prefill, reuse_offer };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // SIGN-REUSE-VALUES-1 (LOCKED 683e3565) P-1 / L-3 — the signer chose "Use" on the offer to fill
  // in from their last copy. After the view's gates, the offer is computed again under this
  // session (it must name the same source envelope: 404 reuse_offer_unavailable otherwise), the
  // choice is recorded (SIGNER_VALUES_REUSED: keys only) and the values are returned; the client
  // fills each through POST fields/{id}/fill. Nothing is stored here.
  @Post('reuse-values')
  @HttpCode(HttpStatus.OK)
  async reuseValuesUse(
    @Body() body: { token: string; source_envelope_id: string },
    @Req() req: Request,
    @RequestId() requestId: string,
    @Headers('user-agent') userAgent?: string,
  ) {
    validate(typeof body?.token === 'string' && body.token.length > 0, 'token is required', requestId);
    validate(typeof body?.source_envelope_id === 'string' && body.source_envelope_id.length > 0, 'source_envelope_id is required', requestId);
    try {
      const ctx = await this.verifiedSession(body.token, requestId);
      await this.service.assertSignerViewGates(ctx);
      if (this.reuseValues === undefined) throw reuseOfferUnavailable(requestId);
      const offer = await this.reuseValues.use(ctx, body.source_envelope_id, requestId, { ip_address: req.ip, user_agent: userAgent });
      return { source_envelope_id: offer.source_envelope_id, values: offer.values };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // M-A15 §4.2 — "Save as my default" from the signing page: a signed-in (INBOX / SELF)
  // session only, after the same gates as the view; writes to that user's own saved
  // signature. An emailed link can never save (403 saved_mark_not_allowed).
  @Post('saved-mark')
  @HttpCode(HttpStatus.OK)
  async savedMark(@Body() body: { token: string } & Record<string, unknown>, @RequestId() requestId: string) {
    validate(typeof body?.token === 'string' && body.token.length > 0, 'token is required', requestId);
    try {
      const ctx = await this.verifiedSession(body.token, requestId);
      await this.service.assertSignerViewGates(ctx);
      if (this.savedMarks === undefined) throw savedMarkNotAllowed(requestId);
      return await this.savedMarks.save(ctx, body, requestId);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // PX-V1 F3 — the frozen SOURCE PDF bytes for a document in the session, resolved
  // mode-agnostically (OWNED → E-Sign storage, CORE_REF → Documents pull). Bytes
  // are delivered ONLY inside a valid, disclosure-gated session. tenant_id stays
  // server-side (in the descriptor); the response carries only bytes + type.
  @Post('source')
  @HttpCode(HttpStatus.OK)
  async source(@Body() body: { token: string; document_id: string }, @RequestId() requestId: string) {
    validate(typeof body?.token === 'string' && body.token.length > 0, 'token is required', requestId);
    validate(typeof body?.document_id === 'string' && body.document_id.length > 0, 'document_id is required', requestId);
    try {
      const ctx = await this.verifiedSession(body.token, requestId);
      const descriptor = await this.service.resolveSignerSource(ctx, body.document_id);
      const bytes = await this.sourceProvider.getSourcePdf(descriptor);
      return { source_base64: Buffer.from(bytes).toString('base64'), content_type: descriptor.content_type };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // Aramo Sign Mobile M-A12 W1-C.2 — "Find in document" for the signer: the words of a
  // document in THIS session's envelope, with boxes normalised to 0..1 of the page (origin
  // top-left), cached per document version. The same token-in-body auth and gates as
  // `source` (live session, verification, disclosure); a document of another envelope
  // reads as not found. The text is never logged.
  @Post('documents/:documentId/text-layer')
  @HttpCode(HttpStatus.OK)
  async textLayerOf(@Param('documentId') documentId: string, @Body() body: { token: string }, @RequestId() requestId: string) {
    validate(typeof body?.token === 'string' && body.token.length > 0, 'token is required', requestId);
    if (this.textLayer === undefined) throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'Find in document is not available', 503, { requestId, details: { reason: 'text_layer_unavailable' } });
    const textLayer = this.textLayer;
    try {
      const ctx = await this.verifiedSession(body.token, requestId);
      const full = await this.repo.getEnvelopeFull(ctx.tenant_id, ctx.envelope_id);
      const doc = full.documents.find((d) => d.id === documentId);
      if (doc === undefined) throw new AramoError('NOT_FOUND', 'Document not found', 404, { requestId });
      const descriptor = await this.service.resolveSignerSource(ctx, documentId);
      const version = doc.source_sha256 ?? doc.document_revision_ref ?? doc.id;
      return await textLayer.forDocument(documentId, version, () => this.sourceProvider.getSourcePdf(descriptor));
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post('exchange')
  @HttpCode(HttpStatus.OK)
  async exchange(@Body() body: { token: string }, @RequestId() requestId: string) {
    validate(typeof body?.token === 'string' && body.token.length > 0, 'token is required', requestId);
    try {
      // Feature-Parity §1.9 — a recipient with SMS_OTP verifies before the link is used.
      if (this.verification !== undefined) await this.verifiedSession(body.token, requestId);
      const ctx = await this.service.exchangeToken(body.token);
      // UAT SND-11 (A2 amendment A3) — display only; a lookup failure never fails the exchange.
      let self_signing = false;
      try {
        self_signing = await this.service.isSelfSigning(ctx);
      } catch {
        self_signing = false;
      }
      return { session_id: ctx.session_id, envelope_id: ctx.envelope_id, signer_id: ctx.signer_id, self_signing };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post('disclosure')
  @HttpCode(HttpStatus.OK)
  async disclosure(
    @Body() body: { token: string; disclosure_version: string; disclosure_text_hash: string; attested_name?: string },
    @Req() req: Request,
    @RequestId() requestId: string,
    @Headers('user-agent') userAgent?: string,
  ) {
    validate(typeof body?.token === 'string', 'token is required', requestId);
    validate(typeof body?.disclosure_version === 'string', 'disclosure_version is required', requestId);
    validate(typeof body?.disclosure_text_hash === 'string', 'disclosure_text_hash is required', requestId);
    validate(body?.attested_name === undefined || typeof body.attested_name === 'string', 'attested_name must be a string', requestId);
    try {
      const ctx = await this.verifiedSession(body.token, requestId);
      await this.service.acceptDisclosure(ctx, {
        disclosure_version: body.disclosure_version,
        disclosure_text_hash: body.disclosure_text_hash,
        ip_address: req.ip,
        user_agent: userAgent,
        // M-A5 §3.4 — required for a HOSTED session (the signer confirms their name).
        ...(typeof body.attested_name === 'string' ? { attested_name: body.attested_name } : {}),
      });
      return { accepted: true };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post('fields/:fieldId/fill')
  @HttpCode(HttpStatus.OK)
  async fill(
    @Param('fieldId') fieldId: string,
    @Body() body: { token: string; value: string | null; signature_method?: string; time_zone?: unknown },
    @RequestId() requestId: string,
  ) {
    validate(typeof body?.token === 'string', 'token is required', requestId);
    // FIELD-PARITY-2 B-6 follow-up — value null clears the stored value (absent is still refused).
    validate(typeof body?.value === 'string' || body?.value === null, 'value is required (a string, or null to clear)', requestId);
    try {
      const ctx = await this.verifiedSession(body.token, requestId);
      // Client Rule Consolidation C0-2 — optional IANA time zone (the server stamps SIGN_DATE;
      // an invalid or missing zone is UTC, never a refusal).
      await this.service.fillField(ctx, fieldId, {
        value: body.value,
        signature_method: body.signature_method,
        ...(typeof body.time_zone === 'string' ? { time_zone: body.time_zone } : {}),
      });
      return { filled: true };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post('complete')
  @HttpCode(HttpStatus.OK)
  async complete(@Body() body: { token: string; time_zone?: unknown }, @RequestId() requestId: string) {
    validate(typeof body?.token === 'string', 'token is required', requestId);
    try {
      const ctx = await this.verifiedSession(body.token, requestId);
      // Client Rule Consolidation C0-2 — the server stamps SIGN_DATE in this time zone.
      const result = await this.service.completeSigner(ctx, typeof body.time_zone === 'string' ? { time_zone: body.time_zone } : {});
      if (result.envelope_status !== 'COMPLETED') {
        // Multi-Signer §4 / M-3b — after commit: deliver the next sequential signer's
        // invitation (durable; the worker retries a failure) and tell the sender. Never
        // fails the signer's completion, which has already committed.
        if (result.next_signer_id !== undefined) {
          await this.invitations?.dispatch({ tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id }).catch((err: unknown) => {
            this.logger.warn(`next-signer invitation deferred to the worker — envelope ${ctx.envelope_id}: ${(err as Error).message}`);
          });
        }
        await this.notifications?.signerSigned(ctx.tenant_id, ctx.envelope_id, ctx.signer_id).catch((err: unknown) => {
          this.logger.warn(`signer-signed notice failed — envelope ${ctx.envelope_id}: ${(err as Error).message}`);
        });
      }
      return { envelope_status: result.envelope_status };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post('decline')
  @HttpCode(HttpStatus.OK)
  async decline(@Body() body: { token: string; reason: string }, @RequestId() requestId: string) {
    validate(typeof body?.token === 'string', 'token is required', requestId);
    validate(typeof body?.reason === 'string' && body.reason.length > 0, 'reason is required', requestId);
    try {
      const ctx = await this.verifiedSession(body.token, requestId);
      await this.service.decline(ctx.tenant_id, ctx.envelope_id, ctx.signer_id, body.reason, ctx.session_id);
      // Aramo Sign launch — the console sender gets the reason; other open signers
      // learn the envelope ended. Best-effort: the decline itself is already final.
      try {
        await this.notifications?.envelopeDeclined(ctx.tenant_id, ctx.envelope_id, ctx.signer_id, body.reason);
      } catch (err) {
        this.logger.warn(`decline notification failed — envelope ${ctx.envelope_id}: ${(err as Error).message}`);
      }
      return { declined: true };
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }
}
