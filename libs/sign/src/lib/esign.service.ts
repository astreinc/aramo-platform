import { createHash, randomUUID } from 'node:crypto';

import { Inject, Injectable, Optional } from '@nestjs/common';
import { AUTO_REMINDER_DAY_MS, AUTO_REMINDER_SETTABLE_STATUSES, DELEGATE_NAME_MAX, DELEGATE_REASON_MAX, hostedSessionRefusal, isValidEmail, remindableSigners, selfSignTarget, sessionIssueRefusal, signingRecipients as sharedSigningRecipients, signerClearRefusal, signerMayStillSign } from '@aramo/sign-client';
import { fieldTextFit, fieldValueDisplay, fieldValueRefusal, parseFieldCondition, type FieldCondition, type FieldOptions } from '@aramo/sign-fields';

import { endTimedOutPause, stalePauses } from './correction-pause.js';
import { PrismaService } from './prisma/prisma.service.js';
import { EsignRepository, type LockingTx } from './esign.repository.js';
import { EXECUTION_PRODUCER_PORT, type ExecutionProducerPort } from './ports/execution-producer.port.js';
import { generateSigningToken, hashSigningToken, signingSessionExpiresAt } from './signing-token.js';
import { LIVE_SESSION_STATUSES, isTerminalEnvelopeStatus as isTerminal } from './domain/envelope-lifecycle.js';
import { findDisclosure } from './domain/disclosure.js';
import {
  DisclosureNotAcceptedError,
  DisclosureVersionInvalidError,
  EnvelopeAlreadyExecutedError,
  EnvelopeAmbiguousError,
  EnvelopeIllegalTransitionError,
  ReminderNotAllowedError,
  SignatureFieldIncompleteError,
  SignatureFieldValueRefusedError,
  SignerNotFoundError,
  SignerNotYetEligibleError,
  SigningSessionExpiredError,
  SigningSessionInvalidError,
  SignerAccessCodeLockedError,
  SignerAccessCodeRequiredError,
  DelegationRefusedError,
} from './domain/errors.js';
import {
  ACCESS_CODE_FAILED_EVENT,
  ACCESS_CODE_LOCKED_EVENT,
  ACCESS_CODE_VERIFIED_EVENT,
  MAX_ACCESS_CODE_ATTEMPTS,
  verifyAccessCode as accessCodeMatches,
} from './domain/access-code.js';
import {
  EVIDENCE_MANIFEST_SIGNER_PORT,
  canonicalEvidenceManifestBytes,
  type EvidenceManifest,
  type EvidenceManifestSignerPort,
  type SignedEvidenceManifest,
} from './ports/evidence-manifest-signer.port.js';
import { applyReminderLimits, reminderHistory, SIGN_REMINDER_LIMITS, type ReminderLimits } from './reminder-limits.js';
import { AttestedNameRequiredError, ReminderLimitError, SessionIssueRefusedError } from './domain/envelope-contract-errors.js';
import {
  AUTO_REMINDER_ACTOR_TYPE,
  AUTO_REMINDER_CADENCE,
  autoReminderAfterSent,
  autoReminderDueAt,
  autoReminderOnEnable,
  autoReminderVerdictAllows,
  type AutoReminderOutcome,
  type SendRiskVerdict,
} from './auto-reminders.js';
import {
  COPY_DELIVERY_ISSUED_EVENT,
  HOSTED_SESSION_STARTED_EVENT,
  HOSTED_SESSION_TTL_MS,
  SELF_SIGN_SESSION_ISSUED_EVENT,
  SELF_SIGN_SESSION_TTL_MS,
  SIGNER_DELEGATED_EVENT,
  SIGNING_RECIPIENT_WHERE,
  WITNESS_ATTESTED_EVENT,
  isWitness,
  pendingWitnessesOf,
  witnessReady,
  allSigningRecipientsSigned,
  copyRecipients,
  currentTurnSignerId,
  invitedAtSend,
  isLinkSigner,
  recipientKindOf,
  signingRecipients,
  type SessionOrigin,
} from './domain/recipients.js';
import { executedAccessExpiresAt } from './envelope-notification.service.js';
import { SIGNER_ATTESTED_NAME_PORT, type SignerAttestedNamePort } from './ports/signer-attested-name.port.js';
import { CHECK_FIELD_TYPES, evaluateSignerFieldRules, hiddenFilledFields, isPaymentField, isServerFilledName, profileTextValueRefusal, shownFields } from './domain/field-rules.js';
import { writeProgressEvent } from './public-events.js';
import { assertQesSatisfied } from './regulated/qes-guard.js';
import { ARTIFACT_LEDGER_EVENT_TYPES, resolveArtifactHashes, type ResolvedArtifactHashes } from './executed-artifact-ledger.js';
import { TrustedTimestampService, type TrustedTimestampView } from './trusted-timestamp/trusted-timestamp.service.js';
import { assertIdentityVerificationCleared } from './identity-verification/identity-gate.js';
import { formatSignDate, resolveSignerTimeZone } from './domain/sign-date.js';
import { SIGNER_VALUES_REUSED_EVENT, type SignerValuesReusedPayload } from './domain/reuse-values.js';
import { FORM_SESSION_ISSUED_EVENT, FORM_SESSION_TTL_MS } from './forms/form-rules.js';

// Client Rule Consolidation C0-2 — the field type the server stamps at signing.
const SIGN_DATE_FIELD = 'SIGN_DATE';

// Aramo Sign launch — how long a sent envelope stays signable before the expiry
// sweep moves it to EXPIRED (SIGN_ENVELOPE_TTL_DAYS, default 30). Individual
// signing links still expire after 7 days unless a reminder re-issues them.
export const ENVELOPE_TTL_DAYS_DEFAULT = 30;

export function envelopeExpiresAt(sentAt: Date): Date {
  const days = Number(process.env['SIGN_ENVELOPE_TTL_DAYS'] ?? ENVELOPE_TTL_DAYS_DEFAULT);
  const ttl = Number.isFinite(days) && days > 0 ? days : ENVELOPE_TTL_DAYS_DEFAULT;
  return new Date(sentAt.getTime() + ttl * 24 * 60 * 60 * 1000);
}

// DOC-3 boundary 2-4 — E-Sign state-machine orchestration. TRANSPORT ONLY: no
// RTR/Submittal/Offer/Placement/recruiter-workflow logic (that is DOC-5/6, which
// consume this seam). ATS-neutral.

const SERVICE_VERSION = 'doc3';

// Envelope lifecycle: the transition table, terminal/signable sets and the
// compare-and-set transition live in domain/envelope-lifecycle.ts and
// EsignRepository.transitionEnvelopeIn (ES-1).

export interface IssuedSession {
  session_id: string;
  signer_id: string;
  raw_token: string; // emitted ONCE to the caller; never stored/logged
}

export interface SessionContext {
  session_id: string;
  tenant_id: string;
  envelope_id: string;
  signer_id: string;
}

// M-A5 §2.2 — an ON_SEND copy link minted at send (raw token returned ONCE, for
// the RECIPIENT_COPY email; only its sha256 is stored).
export interface IssuedCopyAccess {
  signer_id: string;
  raw_token: string;
}

// M-A5 §3.2 / §4.2 — a hosted or self-sign session, returned ONLY to the
// authenticated caller who asked for it.
export interface IssuedHostedSession {
  session_id: string;
  signer_id: string;
  raw_token: string;
  expires_at: Date;
}

// PX-V1 F3 — the signer-scoped document view (fields + doc metadata) returned to
// Sign Web. Carries NO tenant_id: tenant is resolved server-side from the token.
export interface SignerFieldView {
  field_id: string;
  document_id: string;
  field_type: string;
  page_number: number;
  x: number;
  y: number;
  width: number | null;
  height: number | null;
  required: boolean;
  // PX-2 — true once this signer has filled the field (restores progress on reload).
  filled: boolean;
  // PX-2 — the signer's own entered value (typed text, date, or a drawn-signature
  // data URL); null for unfilled or unassigned fields. M-A6 §2.4 — for a
  // server-filled SIGNER_NAME (name_mode SIGNER_PROFILE) it is the name the
  // server fills, and `filled` is true.
  value: string | null;
  // M-A6 §2.4 — the field configuration. null where it does not apply.
  label: string | null;
  group_key: string | null;
  group_rule: string | null;
  min_selected: number | null;
  name_mode: string | null;
  // M-A6 §2.2 — true when the server fills the value (a SIGNER_PROFILE name):
  // the signer page shows it read-only and never sends a value for it.
  // Sign 1.14 — also true for a PAYMENT field (filled when the payment succeeds).
  server_filled: boolean;
  // Sign 1.14 — the amount to pay for a PAYMENT field (null for every other type).
  payment: { amount_minor: number; currency: string } | null;
  // FIELD-PARITY-1 P3 §6.2 — the field settings the signer page applies. sender_filled /
  // read_only: the value is the sender's, shown read-only (fillField refuses a change).
  tooltip: string | null;
  placeholder: string | null;
  read_only: boolean;
  sender_filled: boolean;
  validation: string | null;
  font_size: number | null;
  data_name: string | null;
  options: FieldOptions | null;
  // FIELD-PARITY-2 B-1 / B-2 / B-5 — the field's key and its condition, so the signer page applies
  // the one visibility rule (@aramo/sign-client shownFields) to this signer's own fields and values.
  // A condition's trigger is always the same signer's field (ruling C-2), so no other signer's
  // answer is needed or disclosed.
  field_key: string | null;
  condition: FieldCondition | null;
}

// Sign 1.14 — the signer's PAYMENT field, checked under the envelope row lock.
export interface SignerPaymentField {
  field_id: string;
  amount_minor: number;
  currency: string;
  filled: boolean;
  subject: string;
}

export interface SignerDocumentMeta {
  document_id: string;
  title: string;
  ordinal: number;
}

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7b, ruling L-5 — a field another recipient has
// completed: returned only once that recipient's status is SIGNED (never in flight, never a
// DECLINED recipient's), after that recipient's own visibility rules, with its stored value.
// Shown read-only on the signer page; never part of `fields` (progress, required counts and
// Next are the caller's own) and never stamped onto the source PDF (an overlay only).
export interface CompletedByOthersFieldView {
  field_id: string;
  document_id: string;
  field_type: string;
  page_number: number;
  x: number;
  y: number;
  width: number | null;
  height: number | null;
  // The stored value: text, a date, 'true' / 'false' for a check box or radio, or a
  // signature image data URL.
  value: string;
  label: string | null;
  font_size: number | null;
  options: FieldOptions | null;
}

export interface SignerDocumentView {
  documents: SignerDocumentMeta[];
  fields: SignerFieldView[];
  // TEMPLATES-PARITY-1 item 7b — earlier recipients' completed values (read-only; see above).
  completed_by_others: CompletedByOthersFieldView[];
  // Sign Mobile M-A3 §3 — the sender's plain-text message (sender-supplied; not
  // part of the signed document content). Null when none was given.
  message: string | null;
  // Consolidated Directive v1.0 B3 (Feature-Parity §1.17) — the sender allowed delegation
  // and this recipient may still hand the envelope to someone else (a SIGNER with an
  // email, not yet delegated, not yet signed). The signer route ANDs it with the
  // sign.delegate_signing launch availability; the delegate call re-checks everything.
  can_delegate: boolean;
  // Aramo Sign Mobile M-A12 W1-E.2 — the sender's SIGN_DATE format, stamped at send
  // (MM/DD/YYYY | DD/MM/YYYY | YYYY-MM-DD). null for an envelope sent before formats
  // were stamped (the signer page keeps its earlier YYYY-MM-DD date).
  date_format: string | null;
}

// Server-side source descriptor (NOT returned to the client) used by the
// composition root to fetch bytes via the mode-dispatching source resolver.
export interface SignerSourceDescriptor {
  tenant_id: string;
  source_mode: 'OWNED' | 'CORE_REF';
  document_ref: string | null;
  document_revision_ref: string | null;
  source_object_key: string | null;
  content_type: string;
}

@Injectable()
export class EsignService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: EsignRepository,
    @Inject(EVIDENCE_MANIFEST_SIGNER_PORT) private readonly evidenceSigner: EvidenceManifestSignerPort,
    // DOC-4 — OPTIONAL: when unbound (DOC-3 domain tests) completion has no
    // executed-bytes side-effect, preserving DOC-3 behavior.
    @Optional() @Inject(EXECUTION_PRODUCER_PORT) private readonly executionProducer?: ExecutionProducerPort,
    // M-A6 §2.2 — the HOSTED signer's attested name (M-A5 §3.4). Unbound ⇒
    // SIGNER_PROFILE names fill from Signer.name.
    @Optional() @Inject(SIGNER_ATTESTED_NAME_PORT) private readonly attestedNames?: SignerAttestedNamePort,
    // Feature-Parity §1.18 — RFC 3161 timestamps (off unless a TSA adapter is bound).
    @Optional() private readonly trustedTimestamps?: TrustedTimestampService,
  ) {}

  // M-A6 §2.2 — the name the server fills into a SIGNER_PROFILE name field: the
  // attested name of a HOSTED session when the attested-name port answers with
  // one, otherwise the signer's name as the sender entered it (Signer.name).
  async profileNameFor(ctx: SessionContext, signerName: string): Promise<string> {
    const attested = await this.attestedNames?.attestedName({
      tenant_id: ctx.tenant_id,
      envelope_id: ctx.envelope_id,
      signer_id: ctx.signer_id,
      session_id: ctx.session_id,
    });
    return attested !== undefined && attested !== null && attested.trim().length > 0 ? attested.trim() : signerName;
  }

  private async requireStatus(tenant_id: string, envelope_id: string, expected: string): Promise<void> {
    const env = await this.repo.getEnvelope(tenant_id, envelope_id);
    if (env.status !== expected) throw new EnvelopeIllegalTransitionError(env.status, `mutate(${expected}-only)`);
  }

  // ── Send: DRAFT -> SENT. Issues a signing session per signer (raw tokens
  // returned ONCE). Requires >=1 signer and >=1 document. ES-1: the transition
  // and the session mint commit together — a lost race mints nothing. ──
  // Sign Mobile M-A3 §6 — `expected_revision` (the caller's If-Match) is compared
  // under the envelope row lock in the send transaction. M-A3 §3 — the sender
  // message is recorded in the ENVELOPE_SENT ledger payload as sender-supplied text
  // (never in the evidence manifest fields or the certificate).
  // SIGN-FREE-PARITY-1 S4 — `auto_reminders` (the Sign console send path only): records the
  // send-time check verdict and, when the sender left automatic reminders on, plans the first
  // one (sent + 2 days). Omitted (ATS / integration sends): nothing is planned.
  async send(
    tenant_id: string,
    envelope_id: string,
    actor_ref: string,
    opts: { expected_revision?: number; auto_reminders?: { send_verdict: SendRiskVerdict } } = {},
  ): Promise<{ envelope: unknown; sessions: IssuedSession[]; copies: IssuedCopyAccess[] }> {
    const full = await this.repo.getEnvelopeFull(tenant_id, envelope_id);
    // M-A5 §1.4 — at least one signing recipient (a copy recipient never signs).
    if (signingRecipients(full.signers).length === 0) throw new SigningSessionInvalidError('envelope has no signers');
    if (full.documents.length === 0) throw new SigningSessionInvalidError('envelope has no documents');

    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      await this.repo.lockEnvelopeRevision(tx, tenant_id, envelope_id, opts.expected_revision);
      const message = await tx.signatureEnvelope.findFirst({ where: { id: envelope_id, tenant_id }, select: { message: true } });
      const envelope = await this.repo.transitionEnvelopeIn(tx, {
        tenant_id,
        envelope_id,
        to: 'SENT',
        event_type: 'ENVELOPE_SENT',
        actor_type: 'SERVICE',
        actor_ref,
        timestampField: 'sent_at',
        ...(message?.message ? { payload: { sender_message: message.message, sender_message_source: 'SENDER_SUPPLIED' } } : {}),
      });
      await tx.signatureEnvelope.update({ where: { id: envelope_id }, data: { expires_at: envelopeExpiresAt(now) } });
      if (opts.auto_reminders !== undefined) {
        const setting = await tx.signatureEnvelope.findFirstOrThrow({ where: { id: envelope_id, tenant_id }, select: { auto_reminders_enabled: true, sent_at: true } });
        // A SELF envelope invites no one, so there is no one to remind.
        const planned = full.envelope_mode !== 'SELF' && setting.auto_reminders_enabled ? autoReminderDueAt(setting.sent_at ?? now, 0) : null;
        await tx.signatureEnvelope.update({
          where: { id: envelope_id },
          data: { send_risk_verdict: opts.auto_reminders.send_verdict, auto_reminder_count: 0, next_auto_reminder_at: planned },
        });
      }
      const sessions: IssuedSession[] = [];
      // Multi-Signer §3/§4 — PARALLEL: every signer gets a live link now. SEQUENTIAL:
      // only the first signer (lowest signing_order); each next signer is invited when
      // the previous one completes (completeSigner records a durable intent).
      // M-A5 §1/§3 — copy recipients are never invited; an in-person signer is started
      // by the host (hosted session), never emailed a link.
      // M-A12 W1-A — a SELF envelope invites no one: its one recipient is the caller, who
      // signs through the self-sign session (no LINK session, no signing email).
      const invited = full.envelope_mode === 'SELF' ? [] : invitedAtSend(full.routing_mode, full.signers);
      for (const signer of invited) {
        const minted = generateSigningToken();
        const sessionId = randomUUID();
        await tx.signingSession.create({
          data: {
            id: sessionId,
            tenant_id,
            envelope_id,
            signer_id: signer.id,
            token_hash: minted.hash,
            status: 'ISSUED',
            expires_at: signingSessionExpiresAt(now),
            origin: 'LINK',
          },
        });
        sessions.push({ session_id: sessionId, signer_id: signer.id, raw_token: minted.raw });
      }
      // M-A5 §2.2 / §2.4 — ON_SEND / BOTH copy recipients: a COPY_VIEW grant (the
      // source documents only) and a COPY_DELIVERY_ISSUED ledger event, in the send
      // transaction. The email goes out after commit.
      const copies: IssuedCopyAccess[] = [];
      for (const cc of copyRecipients(full.signers, 'SEND')) {
        const minted = generateSigningToken();
        await tx.executedAccessGrant.create({
          data: { id: randomUUID(), tenant_id, envelope_id, signer_id: cc.id, token_hash: minted.hash, expires_at: executedAccessExpiresAt(now), access_kind: 'COPY_VIEW' },
        });
        await this.repo.appendEvent(tx, {
          tenant_id,
          envelope_id,
          signer_id: cc.id,
          event_type: COPY_DELIVERY_ISSUED_EVENT,
          actor_type: 'SERVICE',
          actor_ref,
          payload: { copy_delivery: cc.copy_delivery, access_kind: 'COPY_VIEW' },
        });
        copies.push({ signer_id: cc.id, raw_token: minted.raw });
      }
      return { envelope, sessions, copies };
    });
  }

  // ── Exchange a raw capability token for an active session context (R17).
  // Validates hash match, not expired/revoked/consumed. Tenant resolved FROM
  // the session, never the client. ES-1: runs under the envelope row lock; a
  // terminal envelope is refused before any write. ──
  /**
   * UAT SND-11 (Web Self-Signing A2, amendment A3) — true for the caller's own "Sign a
   * document" envelope (envelope_mode SELF) opened in its SELF session, so the signing page
   * shows self-signing wording and no Decline or Report. A SELF session on an envelope with
   * other signers (W1 "Sign now") is false: Decline still applies there.
   */
  async isSelfSigning(ctx: SessionContext): Promise<boolean> {
    const env = await this.repo.getEnvelope(ctx.tenant_id, ctx.envelope_id);
    if (env.envelope_mode !== 'SELF') return false;
    const session = await this.prisma.signingSession.findFirst({
      where: { id: ctx.session_id, tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: ctx.signer_id },
      select: { origin: true },
    });
    return session?.origin === 'SELF';
  }

  async exchangeToken(rawToken: string): Promise<SessionContext> {
    const found = await this.findSessionByToken(rawToken);
    const outcome = await this.prisma.$transaction(async (tx) => {
      const envelopeStatus = await this.repo.lockSignableEnvelope(tx, found.tenant_id, found.envelope_id);
      const session = await tx.signingSession.findUniqueOrThrow({ where: { id: found.id } });
      if (!LIVE_SESSION_STATUSES.includes(session.status)) return 'spent' as const;
      if (session.expires_at.getTime() < Date.now()) {
        await tx.signingSession.update({ where: { id: session.id }, data: { status: 'EXPIRED' } });
        return 'spent' as const;
      }
      await this.assertEligible(tx, { tenant_id: session.tenant_id, envelope_id: session.envelope_id, signer_id: session.signer_id });
      // Feature-Parity §1.9 — a recipient with an access code enters it before viewing.
      await this.assertAccessCodeCleared(tx, { session_id: session.id, tenant_id: session.tenant_id, envelope_id: session.envelope_id, signer_id: session.signer_id });
      await tx.signingSession.update({
        where: { id: session.id },
        data: { status: 'ACTIVE', first_accessed_at: session.first_accessed_at ?? new Date(), last_accessed_at: new Date() },
      });
      await this.repo.appendEvent(tx, {
        tenant_id: session.tenant_id,
        envelope_id: session.envelope_id,
        signer_id: session.signer_id,
        event_type: 'SESSION_EXCHANGED',
        actor_type: 'SIGNER',
        actor_ref: session.signer_id,
      });
      // Public API Phase 1 (R-4) — the recipient's FIRST view is published (same transaction).
      const firstView = await tx.signer.count({ where: { id: session.signer_id, tenant_id: session.tenant_id, status: 'PENDING' } });
      if (firstView === 1) {
        await writeProgressEvent(tx, { tenant_id: session.tenant_id, envelope_id: session.envelope_id, event_type: 'sign.recipient.viewed.v1', recipient_id: session.signer_id });
      }
      // Mark signer VIEWED + envelope IN_PROGRESS (first activity).
      await tx.signer.updateMany({
        where: { id: session.signer_id, tenant_id: session.tenant_id, status: { in: ['PENDING', 'VIEWED'] } },
        data: { status: 'VIEWED', viewed_at: new Date() },
      });
      if (envelopeStatus === 'SENT') {
        await this.repo.transitionEnvelopeIn(tx, {
          tenant_id: session.tenant_id,
          envelope_id: session.envelope_id,
          to: 'IN_PROGRESS',
          event_type: 'ENVELOPE_IN_PROGRESS',
          actor_type: 'SIGNER',
          actor_ref: session.signer_id,
        });
      }
      return 'exchanged' as const;
    });
    if (outcome === 'spent') throw new SigningSessionExpiredError(found.id);
    return { session_id: found.id, tenant_id: found.tenant_id, envelope_id: found.envelope_id, signer_id: found.signer_id };
  }

  // ── Read-only session resolution for subsequent signer ops (no side effects).
  // Validates hash match + not expired/revoked; tenant FROM the session. ES-1: a
  // terminal envelope is refused first, whatever the session's own state. Every
  // signer mutation re-checks eligibility under the envelope row lock. ──
  async resolveSession(rawToken: string): Promise<SessionContext> {
    const session = await this.findSessionByToken(rawToken);
    const envelope = await this.repo.getEnvelope(session.tenant_id, session.envelope_id);
    if (isTerminal(envelope.status)) throw new EnvelopeAlreadyExecutedError(session.envelope_id, envelope.status);
    if (session.status === 'REVOKED' || session.status === 'EXPIRED') throw new SigningSessionExpiredError(session.id);
    if (session.expires_at.getTime() < Date.now()) throw new SigningSessionExpiredError(session.id);
    return { session_id: session.id, tenant_id: session.tenant_id, envelope_id: session.envelope_id, signer_id: session.signer_id };
  }

  private async findSessionByToken(rawToken: string) {
    const session = await this.prisma.signingSession.findUnique({ where: { token_hash: hashSigningToken(rawToken) } });
    if (session === null) throw new SigningSessionInvalidError('unknown token');
    return session;
  }

  // ES-1 — inside a locked transaction: the session still carries signing
  // authority (not COMPLETED / REVOKED / EXPIRED, not past its TTL).
  // M-A5 §3/§4 — returns where the session came from (hosted / self evidence).
  private async assertLiveSession(tx: LockingTx, ctx: SessionContext): Promise<{ origin: string | null; host_user_id: string | null; authenticated_user_id: string | null }> {
    const session = await tx.signingSession.findFirst({
      where: { id: ctx.session_id, tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: ctx.signer_id },
      select: { status: true, expires_at: true, origin: true, host_user_id: true, authenticated_user_id: true },
    });
    if (session === null) throw new SigningSessionInvalidError('unknown session');
    if (!LIVE_SESSION_STATUSES.includes(session.status) || session.expires_at.getTime() < Date.now()) {
      throw new SigningSessionExpiredError(ctx.session_id);
    }
    return { origin: session.origin, host_user_id: session.host_user_id, authenticated_user_id: session.authenticated_user_id };
  }

  // Multi-Signer §4 — the signer allowed to act in a SEQUENTIAL envelope: the lowest
  // signing_order among SIGNING recipients who have not SIGNED (null when everyone
  // has). M-A5 §1.3 — the shared rule (copy recipients never take a turn).
  private async currentSequentialSigner(client: Pick<LockingTx, 'signer'>, tenant_id: string, envelope_id: string): Promise<string | null> {
    return currentTurnSignerId(client as never, tenant_id, envelope_id);
  }

  // Multi-Signer §4 — enforced by the ENGINE on every signer action (exchange, view,
  // disclosure, fill, complete): in a SEQUENTIAL envelope a signer may act only when
  // every earlier signer has signed, whatever link or token they present.
  private async assertEligible(
    client: Pick<LockingTx, 'signer' | 'signatureEnvelope'>,
    ctx: { tenant_id: string; envelope_id: string; signer_id: string },
  ): Promise<void> {
    // Feature-Parity §1.17 — a WITNESS acts only after the signer it witnesses has signed.
    const me = await client.signer.findFirst({ where: { id: ctx.signer_id, tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id }, select: { recipient_kind: true, witness_for_signer_id: true } });
    if (me !== null && isWitness(me)) {
      const principal = me.witness_for_signer_id === null
        ? null
        : await client.signer.findFirst({ where: { id: me.witness_for_signer_id, tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id }, select: { status: true } });
      if (principal?.status !== 'SIGNED') throw new SignerNotYetEligibleError(ctx.signer_id, 'witness_signer_not_signed');
    }
    const env = await client.signatureEnvelope.findFirst({ where: { id: ctx.envelope_id, tenant_id: ctx.tenant_id }, select: { routing_mode: true } });
    if (env?.routing_mode !== 'SEQUENTIAL') return;
    if ((await this.currentSequentialSigner(client, ctx.tenant_id, ctx.envelope_id)) !== ctx.signer_id) throw new SignerNotYetEligibleError(ctx.signer_id);
  }

  // ── Accept the e-sign disclosure (R16). Versioned frozen text + hash. ES-1:
  // under the envelope row lock, with a live session. ──
  // M-A5 §3.4 — in a HOSTED session the signer confirms their name (attested_name,
  // 1..200 characters): kept on the acceptance row; the ledger carries its sha256.
  async acceptDisclosure(ctx: SessionContext, input: { disclosure_version: string; disclosure_text_hash: string; ip_address?: string; user_agent?: string; attested_name?: string }): Promise<void> {
    // A-7 — only a server-held disclosure version, with its exact text hash.
    const held = findDisclosure(input.disclosure_version);
    if (held === undefined || held.text_sha256 !== input.disclosure_text_hash) {
      throw new DisclosureVersionInvalidError(input.disclosure_version);
    }
    await this.prisma.$transaction(async (tx) => {
      await this.repo.lockSignableEnvelope(tx, ctx.tenant_id, ctx.envelope_id);
      const live = await this.assertLiveSession(tx, ctx);
      await this.assertEligible(tx, ctx);
      await this.assertAccessCodeCleared(tx, ctx);
      const attested = live.origin === 'HOSTED' ? normalizeAttestedName(input.attested_name) : null;
      if (live.origin === 'HOSTED' && attested === null) throw new AttestedNameRequiredError();
      await tx.signerDisclosureAcceptance.create({
        data: {
          id: randomUUID(),
          tenant_id: ctx.tenant_id,
          signer_id: ctx.signer_id,
          disclosure_version: input.disclosure_version,
          disclosure_text_hash: input.disclosure_text_hash,
          ip_address: input.ip_address ?? null,
          user_agent: input.user_agent ?? null,
          session_id: ctx.session_id,
          attested_name: attested,
        },
      });
      await this.repo.appendEvent(tx, {
        tenant_id: ctx.tenant_id,
        envelope_id: ctx.envelope_id,
        signer_id: ctx.signer_id,
        event_type: 'DISCLOSURE_ACCEPTED',
        actor_type: 'SIGNER',
        actor_ref: ctx.signer_id,
        payload: {
          disclosure_version: input.disclosure_version,
          ...(attested !== null ? { session_origin: 'HOSTED', attested_name_sha256: createHash('sha256').update(attested).digest('hex') } : {}),
        },
        ip_address: input.ip_address,
        user_agent: input.user_agent,
      });
    });
  }

  // Feature-Parity §1.17 — after a delegation only the delegate's own acceptance counts
  // (the original recipient's acceptance stays on record as evidence).
  private async hasAcceptedDisclosure(tenant_id: string, signer_id: string, client: Pick<LockingTx, 'signerDisclosureAcceptance' | 'signer'> = this.prisma): Promise<boolean> {
    const signer = await client.signer.findFirst({ where: { id: signer_id, tenant_id }, select: { delegated_at: true } });
    const since = signer?.delegated_at ?? null;
    const n = await client.signerDisclosureAcceptance.count({ where: { tenant_id, signer_id, ...(since !== null ? { accepted_at: { gte: since } } : {}) } });
    return n > 0;
  }

  // Feature-Parity §1.9 — when the recipient has an access code, this session must have
  // entered it; a locked-out recipient is refused whatever the session.
  private async assertAccessCodeCleared(client: Pick<LockingTx, 'signer' | 'signingSession'>, ctx: SessionContext): Promise<void> {
    const signer = await client.signer.findFirst({ where: { id: ctx.signer_id, tenant_id: ctx.tenant_id }, select: { access_code_hash: true, access_code_locked_at: true } });
    if (signer === null || signer.access_code_hash === null) return;
    if (signer.access_code_locked_at !== null) throw new SignerAccessCodeLockedError(ctx.signer_id);
    const session = await client.signingSession.findFirst({ where: { id: ctx.session_id, tenant_id: ctx.tenant_id }, select: { access_code_verified_at: true } });
    if (session === null || session.access_code_verified_at === null) throw new SignerAccessCodeRequiredError(ctx.signer_id);
  }

  // ── Feature-Parity §1.9 — the recipient enters the access code for this session.
  // Token-authorized; under the envelope row lock. A recipient without an access code
  // verifies trivially (no ledger event). A wrong code is counted (ACCESS_CODE_FAILED);
  // the MAX_ACCESS_CODE_ATTEMPTS-th wrong code locks the recipient out of the envelope,
  // revokes every live session (ACCESS_CODE_LOCKED). The code is never logged or written
  // to the ledger. A failure commits before the refusal is raised. ──
  async verifyRecipientAccessCode(rawToken: string, entered: unknown, meta: { ip_address?: string; user_agent?: string } = {}): Promise<{ verified: true }> {
    const found = await this.findSessionByToken(rawToken);
    const ctx: SessionContext = { session_id: found.id, tenant_id: found.tenant_id, envelope_id: found.envelope_id, signer_id: found.signer_id };
    const outcome = await this.prisma.$transaction(async (tx) => {
      await this.repo.lockSignableEnvelope(tx, ctx.tenant_id, ctx.envelope_id);
      await this.assertLiveSession(tx, ctx);
      const signer = await tx.signer.findFirstOrThrow({
        where: { id: ctx.signer_id, tenant_id: ctx.tenant_id },
        select: { access_code_hash: true, access_code_failed_count: true, access_code_locked_at: true },
      });
      if (signer.access_code_hash === null) return { kind: 'verified' } as const;
      if (signer.access_code_locked_at !== null) return { kind: 'locked' } as const;
      const now = new Date();
      if (accessCodeMatches(entered, signer.access_code_hash)) {
        await tx.signingSession.update({ where: { id: ctx.session_id }, data: { access_code_verified_at: now } });
        await tx.signer.update({ where: { id: ctx.signer_id }, data: { access_code_failed_count: 0 } });
        await this.repo.appendEvent(tx, {
          tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: ctx.signer_id,
          event_type: ACCESS_CODE_VERIFIED_EVENT, actor_type: 'SIGNER', actor_ref: ctx.signer_id,
          payload: { session_id: ctx.session_id, verification_method: 'ACCESS_CODE' },
          ip_address: meta.ip_address, user_agent: meta.user_agent,
        });
        return { kind: 'verified' } as const;
      }
      const failed = signer.access_code_failed_count + 1;
      const locked = failed >= MAX_ACCESS_CODE_ATTEMPTS;
      await tx.signer.update({ where: { id: ctx.signer_id }, data: { access_code_failed_count: failed, ...(locked ? { access_code_locked_at: now } : {}) } });
      await this.repo.appendEvent(tx, {
        tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: ctx.signer_id,
        event_type: locked ? ACCESS_CODE_LOCKED_EVENT : ACCESS_CODE_FAILED_EVENT, actor_type: 'SIGNER', actor_ref: ctx.signer_id,
        payload: { session_id: ctx.session_id, failed_attempts: failed, verification_method: 'ACCESS_CODE' },
        ip_address: meta.ip_address, user_agent: meta.user_agent,
      });
      if (locked) {
        await tx.signingSession.updateMany({
          where: { tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: ctx.signer_id, status: { in: [...LIVE_SESSION_STATUSES] } },
          data: { status: 'REVOKED', revoked_at: now },
        });
        return { kind: 'locked' } as const;
      }
      return { kind: 'incorrect', remaining: MAX_ACCESS_CODE_ATTEMPTS - failed } as const;
    });
    if (outcome.kind === 'locked') throw new SignerAccessCodeLockedError(ctx.signer_id);
    if (outcome.kind === 'incorrect') throw new SignerAccessCodeRequiredError(ctx.signer_id, 'access_code_incorrect', outcome.remaining);
    return { verified: true };
  }

  // ── Feature-Parity §1.17 — delegate signing. A SIGNER whose envelope allows
  // delegation (the sender's choice, fixed at send) reassigns their slot to another
  // person before signing. Under the envelope row lock, with a live session, on the
  // signer's turn and past any access code: the slot keeps its id, order and fields
  // (values cleared) and now names the delegate; the original name and email are kept
  // on the row (delegated_from_*); the original's sessions and inbox bindings are
  // revoked; SIGNER_DELEGATED is appended (email hashes only); and a durable
  // SIGNATURE_REQUEST intent is recorded so SigningInvitationService issues the
  // delegate's own capability session and emails it after commit. Once per slot. ──
  async delegateSigner(ctx: SessionContext, input: { name: string; email: string; reason?: string | null }): Promise<{ signer_id: string }> {
    const name = input.name.trim().replace(/\s+/g, ' ');
    const email = input.email.trim();
    // Client Rule Consolidation C3 (audit row 28) — the delegate rule shared with both Sign clients.
    if (name.length === 0 || name.length > DELEGATE_NAME_MAX || !isValidEmail(email)) throw new DelegationRefusedError('delegate_invalid');
    const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim().slice(0, DELEGATE_REASON_MAX) : null;
    return this.prisma.$transaction(async (tx) => {
      await this.repo.lockSignableEnvelope(tx, ctx.tenant_id, ctx.envelope_id);
      await this.assertLiveSession(tx, ctx);
      await this.assertEligible(tx, ctx);
      await this.assertAccessCodeCleared(tx, ctx);
      const env = await tx.signatureEnvelope.findFirstOrThrow({ where: { id: ctx.envelope_id, tenant_id: ctx.tenant_id }, select: { allow_delegation: true } });
      if (!env.allow_delegation) throw new DelegationRefusedError('delegation_not_allowed');
      const signer = await tx.signer.findFirstOrThrow({
        where: { id: ctx.signer_id, tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id },
        select: { id: true, name: true, email: true, status: true, recipient_kind: true, delegated_at: true },
      });
      if (recipientKindOf(signer) !== 'SIGNER' || signer.email === null) throw new DelegationRefusedError('not_delegable_recipient');
      if (signer.delegated_at !== null) throw new DelegationRefusedError('already_delegated');
      if (signer.status !== 'PENDING' && signer.status !== 'VIEWED') throw new DelegationRefusedError('signer_not_awaiting');
      const clash = await tx.signer.count({ where: { tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, email: { equals: email, mode: 'insensitive' } } });
      if (clash > 0) throw new DelegationRefusedError('delegate_email_on_envelope');
      const now = new Date();
      await tx.signer.update({
        where: { id: signer.id },
        data: {
          name,
          email,
          delegated_from_name: signer.name,
          delegated_from_email: signer.email,
          delegated_at: now,
          bound_user_id: null,
          status: 'PENDING',
          viewed_at: null,
        },
      });
      // FIELD-PARITY-1 P3 S-5 — a sender-filled value is the sender's and stays for the delegate.
      await tx.signatureField.updateMany({ where: { tenant_id: ctx.tenant_id, signer_id: signer.id, sender_filled: false }, data: { value: null, signature_method: null, filled_at: null } });
      await tx.signingSession.updateMany({
        where: { tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: signer.id, status: { in: [...LIVE_SESSION_STATUSES] } },
        data: { status: 'REVOKED', revoked_at: now },
      });
      await tx.signRecipientBinding.updateMany({ where: { envelope_id: ctx.envelope_id, signer_id: signer.id, revoked_at: null }, data: { revoked_at: now } });
      await this.repo.appendEvent(tx, {
        tenant_id: ctx.tenant_id,
        envelope_id: ctx.envelope_id,
        signer_id: signer.id,
        event_type: SIGNER_DELEGATED_EVENT,
        actor_type: 'SIGNER',
        actor_ref: signer.id,
        payload: {
          from_email_sha256: sha256Hex(signer.email.trim().toLowerCase()),
          to_email_sha256: sha256Hex(email.toLowerCase()),
          revoked_session_id: ctx.session_id,
          ...(reason !== null ? { reason } : {}),
        },
      });
      const open = await tx.notificationDelivery.count({
        where: { tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: signer.id, notification_kind: 'SIGNATURE_REQUEST', status: { in: ['PENDING', 'DISPATCHING'] } },
      });
      if (open === 0) {
        await tx.notificationDelivery.create({
          data: { id: randomUUID(), tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: signer.id, notification_kind: 'SIGNATURE_REQUEST', status: 'PENDING' },
        });
      }
      return { signer_id: signer.id };
    });
  }

  // ── Fill a signature field (requires disclosure accepted). ES-1: under the
  // envelope row lock, with a live session — a signer who has completed, or a
  // signer on a terminal envelope, can no longer alter a field value. ──
  // FIELD-PARITY-2 B-6 follow-up — `value: null` CLEARS a stored value (the shared rule
  // @aramo/sign-client signerClearRefusal decides which fields may be cleared).
  async fillField(ctx: SessionContext, fieldId: string, input: { value: string | null; signature_method?: string; time_zone?: string }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.repo.lockSignableEnvelope(tx, ctx.tenant_id, ctx.envelope_id);
      await this.assertLiveSession(tx, ctx);
      await this.assertEligible(tx, ctx);
      await this.assertAccessCodeCleared(tx, ctx);
      if (!(await this.hasAcceptedDisclosure(ctx.tenant_id, ctx.signer_id, tx))) throw new DisclosureNotAcceptedError(ctx.signer_id);
      // Feature-Parity §1.9 — a recipient the sender asked to verify has verified.
      await assertIdentityVerificationCleared(tx, ctx);
      const field = await tx.signatureField.findFirst({ where: { tenant_id: ctx.tenant_id, id: fieldId, signer_id: ctx.signer_id } });
      if (field === null) throw new SignerNotFoundError(ctx.signer_id);
      // FIELD-PARITY-2 B-6 follow-up (ruling C-3) — the signer clears a value they typed or picked
      // (required or not: completion still requires a required one). The value and filled_at go
      // back to NULL and the fields the old value showed are cleared in this transaction, so the
      // signer apps and the server agree. No field_hidden check: a clear adds no answer, and a
      // dependent the server has just cleared may still be cleared again by the app (no-op).
      // Like a fill, a clear writes no ledger event (the completion records the final values).
      const value = input.value;
      if (value === null) {
        const refusal = signerClearRefusal(field);
        if (refusal !== null) throw new SignatureFieldValueRefusedError(fieldId, refusal);
        await tx.signatureField.update({ where: { id: fieldId }, data: { value: null, signature_method: null, filled_at: null } });
        await this.clearHiddenValues(tx, ctx);
        return;
      }
      // M-A6 §2.2 — a SIGNER_PROFILE name is the server's to fill; any client
      // value is refused. §2.3 — check boxes take 'true' or 'false' (unchecking).
      if (isServerFilledName(field)) throw new SignatureFieldValueRefusedError(fieldId, 'signer_profile_name_server_filled');
      // Sign 1.14 — a PAYMENT field is filled only by a succeeded payment.
      if (isPaymentField(field)) throw new SignatureFieldValueRefusedError(fieldId, 'payment_field_server_filled');
      if (CHECK_FIELD_TYPES.has(field.field_type) && value !== 'true' && value !== 'false') {
        throw new SignatureFieldValueRefusedError(fieldId, 'checkbox_value_invalid');
      }
      // FIELD-PARITY-1 P3 S-4 / S-5 — a sender-filled (or read-only) value is the sender's.
      if (field.sender_filled === true || field.read_only === true) throw new SignatureFieldValueRefusedError(fieldId, 'field_read_only');
      // FIELD-PARITY-2 B-5 — a field whose condition is not met (the one visibility rule over this
      // signer's own fields and values) cannot be filled.
      const mine = await tx.signatureField.findMany({ where: { tenant_id: ctx.tenant_id, signer_id: ctx.signer_id } });
      const shown = shownFields(mine, currentValue);
      if (!shown.has(mine.find((f) => f.id === fieldId) ?? field)) throw new SignatureFieldValueRefusedError(fieldId, 'field_hidden');
      // M-A12 W1-C.4 — FIRST_NAME / LAST_NAME / EMAIL / COMPANY / TITLE are text (at most
      // 200 characters); an EMAIL field holds an email address.
      const profileRefusal = profileTextValueRefusal(field.field_type, value);
      if (profileRefusal !== null) throw new SignatureFieldValueRefusedError(fieldId, profileRefusal);
      // FIELD-PARITY-1 P3 §6 — the new types' formats (DATE, NUMBER, DROPDOWN, MULTILINE_TEXT)
      // and the validation presets (the one rule, @aramo/sign-fields fieldValueRefusal).
      // TEXT-FIT-1 (LOCKED) TF-3 — with the field's box, a typed text that the PDF would cut is refused.
      const valueRefusal = fieldValueRefusal(
        { field_type: field.field_type, validation: field.validation ?? null, options: (field.options ?? null) as FieldOptions | null, width: field.width, height: field.height, font_size: field.font_size },
        value,
      );
      if (valueRefusal !== null) throw new SignatureFieldValueRefusedError(fieldId, valueRefusal);
      // Client Rule Consolidation C0-2 — SIGN_DATE is the server's to stamp: the client's
      // value is ignored (its tap only marks the field as filled for the signer), and
      // completeSigner stamps it again at signing.
      const now = new Date();
      if (field.field_type === SIGN_DATE_FIELD) {
        const stamped = await this.signDateFor(tx, ctx, now, input.time_zone);
        await tx.signatureField.update({ where: { id: fieldId }, data: { value: stamped, signature_method: null, filled_at: now } });
        return;
      }
      await tx.signatureField.update({
        where: { id: fieldId },
        data: { value, signature_method: input.signature_method ?? null, filled_at: now },
      });
      // FIELD-PARITY-1 P3 T-5 — choosing one radio button clears the others of its group (the
      // same signer), so a radio group never holds two choices.
      if (field.field_type === 'RADIO' && value === 'true' && field.group_key !== null) {
        await tx.signatureField.updateMany({
          where: { tenant_id: ctx.tenant_id, signer_id: ctx.signer_id, field_type: 'RADIO', group_key: field.group_key, id: { not: fieldId } },
          data: { value: 'false', signature_method: null, filled_at: now },
        });
      }
      // FIELD-PARITY-2 B-5 (ruling C-3) — a trigger change (this value, or the radio options it
      // cleared) may hide dependent fields: their values are cleared now, in this transaction,
      // along each chain.
      await this.clearHiddenValues(tx, ctx);
    });
  }

  // FIELD-PARITY-2 B-5 (ruling C-3) — clear every hidden field of this signer that still holds a
  // value (a hidden trigger hides its own dependents, so one pass reaches the end of each chain).
  // Returns the signer's fields as they are after the clear.
  private async clearHiddenValues(tx: Pick<LockingTx, 'signatureField'>, ctx: SessionContext) {
    const mine = await tx.signatureField.findMany({ where: { tenant_id: ctx.tenant_id, signer_id: ctx.signer_id } });
    const hidden = hiddenFilledFields(mine, currentValue, (f) => f.filled_at !== null || f.value !== null);
    if (hidden.length === 0) return mine;
    const ids = new Set(hidden.map((f) => f.id));
    await tx.signatureField.updateMany({ where: { tenant_id: ctx.tenant_id, signer_id: ctx.signer_id, id: { in: [...ids] } }, data: { value: null, signature_method: null, filled_at: null } });
    return mine.map((f) => (ids.has(f.id) ? { ...f, value: null, signature_method: null, filled_at: null } : f));
  }

  // Client Rule Consolidation C0-2 — the SIGN_DATE value: the signer's calendar date at
  // `now` in their time zone (invalid or missing ⇒ UTC), in the format stamped on the
  // envelope at send (M-A12 W1-E.2; null ⇒ DEFAULT_SIGN_DATE_FORMAT).
  private async signDateFor(client: Pick<LockingTx, 'signatureEnvelope'>, ctx: SessionContext, now: Date, timeZone: unknown): Promise<string> {
    const env = await client.signatureEnvelope.findFirst({ where: { id: ctx.envelope_id, tenant_id: ctx.tenant_id }, select: { signer_date_format: true } });
    return formatSignDate(now, env?.signer_date_format ?? null, resolveSignerTimeZone(timeZone));
  }

  // The gates every signer view (and M-A15 §4.2 save-as-default) passes first: eligible,
  // access code cleared, e-records consent accepted, identity verification cleared.
  async assertSignerViewGates(ctx: SessionContext): Promise<void> {
    await this.assertEligible(this.prisma, ctx);
    await this.assertAccessCodeCleared(this.prisma, ctx);
    if (!(await this.hasAcceptedDisclosure(ctx.tenant_id, ctx.signer_id))) throw new DisclosureNotAcceptedError(ctx.signer_id);
    await assertIdentityVerificationCleared(this.prisma, ctx);
  }

  // SIGN-REUSE-VALUES-1 (LOCKED 683e3565) L-3 — the signer chose "Use" on the offer to fill in
  // from their last copy: one SIGNER_VALUES_REUSED event (source envelope, field count, field
  // keys; never a value), under the envelope row lock with a live session and the same gates as
  // a fill. The fills themselves go through fillField, one by one, as any answer.
  async recordSignerValuesReused(ctx: SessionContext, payload: SignerValuesReusedPayload, meta: { ip_address?: string; user_agent?: string } = {}): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.repo.lockSignableEnvelope(tx, ctx.tenant_id, ctx.envelope_id);
      await this.assertLiveSession(tx, ctx);
      await this.assertEligible(tx, ctx);
      await this.assertAccessCodeCleared(tx, ctx);
      if (!(await this.hasAcceptedDisclosure(ctx.tenant_id, ctx.signer_id, tx))) throw new DisclosureNotAcceptedError(ctx.signer_id);
      await assertIdentityVerificationCleared(tx, ctx);
      await this.repo.appendEvent(tx, {
        tenant_id: ctx.tenant_id,
        envelope_id: ctx.envelope_id,
        signer_id: ctx.signer_id,
        event_type: SIGNER_VALUES_REUSED_EVENT,
        actor_type: 'SIGNER',
        actor_ref: ctx.signer_id,
        payload: {
          source_envelope_id: payload.source_envelope_id,
          source_completed_at: payload.source_completed_at,
          field_count: payload.field_count,
          field_keys: [...payload.field_keys],
        },
        ip_address: meta.ip_address,
        user_agent: meta.user_agent,
      });
    });
  }

  // ── PX-V1 F3 — signer document view: positioned fields + document metadata for
  // the Sign Web viewer. Disclosure-gated (same guard as fillField). Returns only
  // the signer's own (or unbound) fields; NO tenant_id, NO source bytes. ──
  async getSignerDocumentView(ctx: SessionContext): Promise<SignerDocumentView> {
    await this.assertSignerViewGates(ctx);
    const full = await this.repo.getEnvelopeFull(ctx.tenant_id, ctx.envelope_id);
    const documents = full.documents.map((d) => ({ document_id: d.id, title: d.title, ordinal: d.ordinal }));
    // M-A6 §2.4 — the server-filled name, resolved only when a field needs it.
    const me = full.signers.find((s) => s.id === ctx.signer_id);
    const needsName = full.documents.some((d) => d.fields.some((f) => f.signer_id === ctx.signer_id && isServerFilledName(f)));
    const profileName = needsName ? await this.profileNameFor(ctx, me?.name ?? '') : null;
    const fields = full.documents.flatMap((d) =>
      d.fields
        .filter((f) => f.signer_id === ctx.signer_id || f.signer_id === null)
        .map((f): SignerFieldView => {
          const serverFilled = f.signer_id === ctx.signer_id && (isServerFilledName(f) || isPaymentField(f));
          const payment = isPaymentField(f) && f.payment_amount_minor !== null && f.payment_currency !== null
            ? { amount_minor: f.payment_amount_minor, currency: f.payment_currency }
            : null;
          return {
          field_id: f.id,
          document_id: d.id,
          field_type: f.field_type,
          page_number: f.page_number,
          x: f.x,
          y: f.y,
          width: f.width,
          height: f.height,
          required: f.required,
          // PX-2 — restores the signer's own progress after a reload. The value is
          // returned ONLY for this session's own fields (capability token + accepted
          // disclosure), so the page shows the signer's actual entries in place.
          filled: (serverFilled && !isPaymentField(f)) || f.filled_at !== null,
          value: serverFilled && !isPaymentField(f) ? profileName : f.signer_id === ctx.signer_id ? (f.value ?? null) : null,
          label: f.label ?? null,
          group_key: f.group_key ?? null,
          group_rule: f.group_rule ?? null,
          min_selected: f.min_selected ?? null,
          name_mode: f.name_mode ?? null,
          server_filled: serverFilled,
          payment,
          tooltip: f.tooltip ?? null,
          placeholder: f.placeholder ?? null,
          read_only: f.read_only === true,
          sender_filled: f.sender_filled === true,
          validation: f.validation ?? null,
          font_size: f.font_size ?? null,
          data_name: f.data_name ?? null,
          options: (f.options ?? null) as FieldOptions | null,
          field_key: f.field_key ?? null,
          condition: conditionOrNull(f.condition),
          };
        }),
    );
    fields.sort((a, b) => a.page_number - b.page_number || a.y - b.y || a.x - b.x);
    const can_delegate =
      full.allow_delegation === true &&
      me !== undefined &&
      recipientKindOf(me) === 'SIGNER' &&
      me.email !== null &&
      (me.delegated_at ?? null) === null &&
      (me.status === 'PENDING' || me.status === 'VIEWED');
    const date_format = full.signer_date_format ?? null;
    return { documents, fields, completed_by_others: completedByOthers(full, ctx.signer_id), message: full.message ?? null, can_delegate, date_format };
  }

  // Sign 1.14 — the signer's own PAYMENT field, for starting a payment. The same guards
  // as filling a field (signable envelope under the row lock, live session, the signer's
  // turn, disclosure accepted), so a payment can only start where a signature could.
  async signerPaymentField(ctx: SessionContext, fieldId: string): Promise<SignerPaymentField> {
    return this.prisma.$transaction(async (tx) => {
      await this.repo.lockSignableEnvelope(tx, ctx.tenant_id, ctx.envelope_id);
      await this.assertLiveSession(tx, ctx);
      await this.assertEligible(tx, ctx);
      if (!(await this.hasAcceptedDisclosure(ctx.tenant_id, ctx.signer_id, tx))) throw new DisclosureNotAcceptedError(ctx.signer_id);
      const field = await tx.signatureField.findFirst({ where: { tenant_id: ctx.tenant_id, id: fieldId, signer_id: ctx.signer_id } });
      if (field === null || !isPaymentField(field) || field.payment_amount_minor === null || field.payment_currency === null) throw new SignerNotFoundError(ctx.signer_id);
      const env = await tx.signatureEnvelope.findFirstOrThrow({ where: { id: ctx.envelope_id, tenant_id: ctx.tenant_id }, select: { subject: true } });
      return { field_id: field.id, amount_minor: field.payment_amount_minor, currency: field.payment_currency, filled: field.filled_at !== null, subject: env.subject };
    });
  }

  // Sign Mobile M-A3 §3 — the sender message for the signer consent screen. Read
  // with an already-resolved session (token-authorized); no tenant id leaves here.
  async signerEnvelopeMessage(ctx: SessionContext): Promise<string | null> {
    // Feature-Parity §1.9 — the sender's message is content: shown only past the access code.
    await this.assertAccessCodeCleared(this.prisma, ctx);
    const env = await this.prisma.signatureEnvelope.findFirst({ where: { id: ctx.envelope_id, tenant_id: ctx.tenant_id }, select: { message: true } });
    return env?.message ?? null;
  }

  // ── PX-V1 F3 — resolve the server-side source descriptor for a document in the
  // session's envelope. Disclosure-gated. The descriptor (incl. tenant_id) is for
  // the composition root's source resolver ONLY and is never returned to the
  // client. ──
  async resolveSignerSource(ctx: SessionContext, documentId: string): Promise<SignerSourceDescriptor> {
    await this.assertEligible(this.prisma, ctx);
    await this.assertAccessCodeCleared(this.prisma, ctx);
    if (!(await this.hasAcceptedDisclosure(ctx.tenant_id, ctx.signer_id))) throw new DisclosureNotAcceptedError(ctx.signer_id);
    await assertIdentityVerificationCleared(this.prisma, ctx);
    const full = await this.repo.getEnvelopeFull(ctx.tenant_id, ctx.envelope_id);
    const doc = full.documents.find((d) => d.id === documentId);
    if (doc === undefined) throw new SigningSessionInvalidError('document not in session');
    return {
      tenant_id: ctx.tenant_id,
      source_mode: doc.source_mode === 'OWNED' ? 'OWNED' : 'CORE_REF',
      document_ref: doc.document_ref,
      document_revision_ref: doc.document_revision_ref,
      source_object_key: doc.source_object_key,
      content_type: doc.content_type ?? 'application/pdf',
    };
  }

  // ── Complete a signer: all required fields filled -> SIGNED; if all signers
  // signed -> envelope COMPLETED (build + sign evidence manifest). ES-1: one
  // transaction under the envelope row lock, so racing completions serialize and
  // exactly one of them performs the COMPLETED transition — and only that one
  // produces executed artifacts, after commit. Parallel signing is unchanged:
  // signers complete in any order; signing_order is not enforced. ──
  async completeSigner(ctx: SessionContext, opts: { time_zone?: string } = {}): Promise<{ envelope_status: string; next_signer_id?: string }> {
    let nextSignerId: string | undefined;
    const completed = await this.prisma.$transaction(async (tx) => {
      const envelopeStatus = await this.repo.lockSignableEnvelope(tx, ctx.tenant_id, ctx.envelope_id);
      const live = await this.assertLiveSession(tx, ctx);
      await this.assertEligible(tx, ctx);
      await this.assertAccessCodeCleared(tx, ctx);
      if (!(await this.hasAcceptedDisclosure(ctx.tenant_id, ctx.signer_id, tx))) throw new DisclosureNotAcceptedError(ctx.signer_id);
      // Feature-Parity §1.9 — a recipient the sender asked to verify has verified.
      await assertIdentityVerificationCleared(tx, ctx);
      // M-A6 §2.3 — required fields filled, required check boxes checked, and the
      // check-box group rules (SELECT_ONE, min_selected) hold.
      // FIELD-PARITY-2 B-5 (ruling C-3) — a hidden field never carries a value (cleared here too,
      // whatever path left one), and the server stamps / fills only SHOWN fields.
      let mine = await this.clearHiddenValues(tx, ctx);
      const shownNow = shownFields(mine, currentValue);
      const isShown = (id: string): boolean => [...shownNow].some((f) => f.id === id);
      // Client Rule Consolidation C0-2 — the server stamps every SIGN_DATE of this signer
      // now, in this completing transaction (whatever a client sent is overwritten). A
      // signer who already signed never reaches here, so a signed document is never
      // re-stamped.
      const signedAt = new Date();
      const dateFields = mine.filter((f) => f.field_type === SIGN_DATE_FIELD && isShown(f.id));
      if (dateFields.length > 0) {
        const value = await this.signDateFor(tx, ctx, signedAt, opts.time_zone);
        for (const f of dateFields) {
          await tx.signatureField.update({ where: { id: f.id }, data: { value, signature_method: null, filled_at: signedAt } });
        }
        mine = mine.map((f) => (f.field_type === SIGN_DATE_FIELD && isShown(f.id) ? { ...f, value, signature_method: null, filled_at: signedAt } : f));
      }
      const violation = evaluateSignerFieldRules(mine);
      if (violation !== null) throw new SignatureFieldIncompleteError(ctx.signer_id, violation.reason, violation.group_key);
      // TEXT-FIT-1 (LOCKED) TF-3 — a typed value saved before the fit rule that the PDF would cut
      // sends the signer back to that field (nothing is cut on a signed document).
      for (const f of mine) {
        if (f.value === null || !isShown(f.id) || isServerFilledName(f) || f.sender_filled === true || f.read_only === true) continue;
        const fit = fieldTextFit(f, fieldValueDisplay({ field_type: f.field_type, options: (f.options ?? null) as FieldOptions | null }, f.value));
        if (fit !== null && !fit.fits) throw new SignatureFieldValueRefusedError(f.id, 'text_does_not_fit');
      }
      // Feature-Parity §1.16 (Amendment A1) — a signer who must sign with QES completes
      // only after the QTSP signature is recorded (SIGNED).
      await assertQesSatisfied(tx, ctx.tenant_id, ctx.signer_id);
      // M-A6 §2.2 — the server fills every SIGNER_PROFILE name of this signer, in
      // the completing transaction (the value the executed PDF then prints).
      const names = mine.filter((f) => isServerFilledName(f) && isShown(f.id));
      if (names.length > 0) {
        const signer = await tx.signer.findFirstOrThrow({ where: { id: ctx.signer_id, tenant_id: ctx.tenant_id }, select: { name: true } });
        const name = await this.profileNameFor(ctx, signer.name);
        const now = new Date();
        for (const f of names) {
          await tx.signatureField.update({ where: { id: f.id }, data: { value: name, signature_method: null, filled_at: now } });
        }
      }

      await tx.signer.update({ where: { id: ctx.signer_id }, data: { status: 'SIGNED', signed_at: signedAt } });
      // Public API Phase 1 (R-4) — a recipient signed (same transaction as the state change).
      await writeProgressEvent(tx, { tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, event_type: 'sign.recipient.signed.v1', recipient_id: ctx.signer_id });
      await tx.signingSession.update({ where: { id: ctx.session_id }, data: { status: 'COMPLETED', completed_at: new Date() } });
      await this.repo.appendEvent(tx, {
        tenant_id: ctx.tenant_id,
        envelope_id: ctx.envelope_id,
        signer_id: ctx.signer_id,
        event_type: 'SIGNER_SIGNED',
        actor_type: 'SIGNER',
        actor_ref: ctx.signer_id,
        // M-A5 §3.6 / §4.3 — a hosted or self-signed act names its origin and the
        // authenticated user in the HASHED payload (signer_id is not hashed).
        ...(live.origin === 'HOSTED' ? { payload: { session_origin: 'HOSTED', host_user_id: live.host_user_id } } : {}),
        ...(live.origin === 'SELF' ? { payload: { session_origin: 'SELF', authenticated_user_id: live.authenticated_user_id } } : {}),
      });

      // M-A5 §1.2 — only signing recipients block completion (never a copy).
      const signers = await tx.signer.findMany({
        where: { tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id },
        select: { id: true, status: true, recipient_kind: true, signing_order: true, witness_for_signer_id: true },
      });
      // Feature-Parity §1.17 — a witness's signature is its attestation for its signer.
      const me = signers.find((s) => s.id === ctx.signer_id);
      if (me !== undefined && isWitness(me) && me.witness_for_signer_id !== null) {
        await this.repo.appendEvent(tx, {
          tenant_id: ctx.tenant_id,
          envelope_id: ctx.envelope_id,
          signer_id: ctx.signer_id,
          event_type: WITNESS_ATTESTED_EVENT,
          actor_type: 'SIGNER',
          actor_ref: ctx.signer_id,
          payload: { witness_for_signer_id: me.witness_for_signer_id },
        });
      }
      if (!allSigningRecipientsSigned(signers)) {
        // Multi-Signer §4 — SEQUENTIAL: record the next signer's invitation as a
        // durable intent IN THIS TRANSACTION (it commits with the completion or not at
        // all). SigningInvitationService issues the link and sends the email after
        // commit; its worker retries an intent that was recorded but not delivered.
        const env = await tx.signatureEnvelope.findFirstOrThrow({ where: { id: ctx.envelope_id, tenant_id: ctx.tenant_id }, select: { routing_mode: true } });
        if (env.routing_mode === 'SEQUENTIAL') {
          const nextId = await this.currentSequentialSigner(tx, ctx.tenant_id, ctx.envelope_id);
          const next = nextId === null ? null : await tx.signer.findFirst({ where: { id: nextId, tenant_id: ctx.tenant_id }, select: { recipient_kind: true } });
          // M-A5 §3 — an in-person signer is started by the host, never emailed a link.
          if (nextId !== null && next !== null && isLinkSigner(next)) {
            const open = await tx.notificationDelivery.count({
              where: { tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: nextId, notification_kind: 'SIGNATURE_REQUEST', status: { in: ['PENDING', 'DISPATCHING'] } },
            });
            if (open === 0) {
              await tx.notificationDelivery.create({
                data: { id: randomUUID(), tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: nextId, notification_kind: 'SIGNATURE_REQUEST', status: 'PENDING' },
              });
            }
            nextSignerId = nextId;
          }
        } else {
          // Feature-Parity §1.17 — PARALLEL: this signer's witnesses may attest now. Their
          // invitations are durable intents in this transaction (delivered after commit).
          const witnesses = pendingWitnessesOf(signers, ctx.signer_id);
          for (const w of witnesses) {
            const open = await tx.notificationDelivery.count({
              where: { tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: w.id, notification_kind: 'SIGNATURE_REQUEST', status: { in: ['PENDING', 'DISPATCHING'] } },
            });
            if (open === 0) {
              await tx.notificationDelivery.create({
                data: { id: randomUUID(), tenant_id: ctx.tenant_id, envelope_id: ctx.envelope_id, signer_id: w.id, notification_kind: 'SIGNATURE_REQUEST', status: 'PENDING' },
              });
            }
          }
          if (witnesses[0] !== undefined) nextSignerId = witnesses[0].id;
        }
        return false;
      }
      // A signer may complete without a prior exchange (SENT); the lifecycle
      // only reaches COMPLETED through IN_PROGRESS, so record that step first.
      if (envelopeStatus === 'SENT') {
        await this.repo.transitionEnvelopeIn(tx, {
          tenant_id: ctx.tenant_id,
          envelope_id: ctx.envelope_id,
          to: 'IN_PROGRESS',
          event_type: 'ENVELOPE_IN_PROGRESS',
          actor_type: 'SIGNER',
          actor_ref: ctx.signer_id,
        });
      }
      await this.repo.transitionEnvelopeIn(tx, {
        tenant_id: ctx.tenant_id,
        envelope_id: ctx.envelope_id,
        to: 'COMPLETED',
        event_type: 'ENVELOPE_COMPLETED',
        actor_type: 'SERVICE',
        timestampField: 'completed_at',
      });
      return true;
    });
    if (!completed) return nextSignerId === undefined ? { envelope_status: 'IN_PROGRESS' } : { envelope_status: 'IN_PROGRESS', next_signer_id: nextSignerId };
    // DOC-4 (R-4-3) — produce executed bytes + completion notification when a
    // producer is bound (apps/sign-service composition root). Runs only for the
    // transaction that won the COMPLETED transition.
    await this.executionProducer?.produce(ctx.tenant_id, ctx.envelope_id);
    // Feature-Parity §1.18 — time-stamp the evidence manifest as completed (after the
    // executed documents and certificate exist). Never blocks or fails completion: a
    // TSA failure leaves it PENDING for the retry worker.
    await this.stampCompletedManifest(ctx.tenant_id, ctx.envelope_id);
    return { envelope_status: 'COMPLETED' };
  }

  // ES-1 — decline is a terminal transition: the CAS, the signer's DECLINED
  // status and the revocation of every live session commit together. When the
  // signer surface passes its session, that session must still be live (a signer
  // who has already completed cannot decline).
  async decline(tenant_id: string, envelope_id: string, signer_id: string, reason: string, session_id?: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const status = await this.repo.lockEnvelope(tx, tenant_id, envelope_id);
      if (status !== 'SENT' && status !== 'IN_PROGRESS') throw new EnvelopeIllegalTransitionError(status, 'DECLINED');
      // SIGN-CORRECT-1 A2 — no decline while the sender is correcting.
      await this.repo.assertNotPaused(tx, tenant_id, envelope_id);
      if (session_id !== undefined) {
        await this.assertLiveSession(tx, { session_id, tenant_id, envelope_id, signer_id });
        // Multi-Signer §4 — a signer acting through their link may decline only on their turn.
        await this.assertEligible(tx, { tenant_id, envelope_id, signer_id });
        // Feature-Parity §1.9 — and only past their access code.
        await this.assertAccessCodeCleared(tx, { session_id, tenant_id, envelope_id, signer_id });
      }
      await tx.signer.update({ where: { id: signer_id }, data: { status: 'DECLINED', declined_at: new Date(), decline_reason: reason } });
      await this.repo.transitionEnvelopeIn(tx, {
        tenant_id, envelope_id, to: 'DECLINED', event_type: 'ENVELOPE_DECLINED', actor_type: 'SIGNER', actor_ref: signer_id, timestampField: 'declined_at', payload: { reason },
      });
    });
  }

  // Sign Mobile M-A3 §6 — with `expected_revision` the void runs under the envelope
  // row lock and is refused when the revision moved (If-Match).
  async voidEnvelope(tenant_id: string, envelope_id: string, actor_ref: string, reason: string, opts: { expected_revision?: number } = {}): Promise<void> {
    const input = {
      tenant_id, envelope_id, to: 'VOIDED', event_type: 'ENVELOPE_VOIDED', actor_type: 'SERVICE', actor_ref, timestampField: 'voided_at' as const, payload: { reason },
    };
    if (opts.expected_revision === undefined) {
      await this.repo.transitionEnvelope(input);
      return;
    }
    await this.prisma.$transaction(async (tx) => {
      await this.repo.lockEnvelopeRevision(tx, tenant_id, envelope_id, opts.expected_revision);
      await this.repo.transitionEnvelopeIn(tx, input);
    });
  }

  async expireEnvelope(tenant_id: string, envelope_id: string): Promise<void> {
    await this.repo.transitionEnvelope({
      tenant_id, envelope_id, to: 'EXPIRED', event_type: 'ENVELOPE_EXPIRED', actor_type: 'SYSTEM',
    });
  }

  // SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — end the correction pauses whose editor went away
  // (each under its envelope row lock; recorded "timed out"). Run by the expiry worker.
  async endTimedOutCorrectionPauses(now: Date = new Date()): Promise<number> {
    const deps = {
      lockEnvelope: (tx: Parameters<EsignRepository['lockEnvelope']>[0], t: string, e: string) => this.repo.lockEnvelope(tx, t, e),
      appendEvent: (tx: Parameters<EsignRepository['appendEvent']>[0], e: Parameters<EsignRepository['appendEvent']>[1]) => this.repo.appendEvent(tx, e),
    };
    const stale = await stalePauses(this.prisma, now);
    let ended = 0;
    for (const p of stale) {
      if (await this.prisma.$transaction((tx) => endTimedOutPause(tx, deps as never, p, now))) ended += 1;
    }
    return ended;
  }

  // SIGN-CORRECT-1 A2 (LOCKED 2026-12-10, D-4) — expire one envelope only if, under its row lock,
  // no correction pause is live and its end date is still due (a Save may have moved it 24 hours
  // on since the sweep read it). Returns false when skipped.
  private async expireIfStillDue(tenant_id: string, envelope_id: string, now: Date, legacyCutoff: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await this.repo.lockEnvelope(tx, tenant_id, envelope_id);
      const env = await tx.signatureEnvelope.findFirst({ where: { id: envelope_id, tenant_id }, select: { expires_at: true, sent_at: true } });
      if (env === null) return false;
      const due = env.expires_at !== null ? env.expires_at.getTime() <= now.getTime() : env.sent_at !== null && env.sent_at.getTime() <= legacyCutoff.getTime();
      if (!due) return false;
      const paused = await tx.signEnvelopeCorrectionPause.findFirst({ where: { envelope_id, tenant_id, expires_at: { gt: now } }, select: { envelope_id: true } });
      if (paused !== null) return false;
      await this.repo.transitionEnvelopeIn(tx, { tenant_id, envelope_id, to: 'EXPIRED', event_type: 'ENVELOPE_EXPIRED', actor_type: 'SYSTEM' });
      return true;
    });
  }

  // ── Aramo Sign launch — the expiry sweep. Moves every SENT / IN_PROGRESS envelope
  // whose signing window has passed to EXPIRED (compare-and-set + session
  // revocation via expireEnvelope). Envelopes sent before expires_at existed use
  // sent_at + the configured TTL. A concurrent completion or void simply wins the
  // CAS and the envelope is skipped. Returns the envelopes this call expired. ──
  async expireDueEnvelopes(now: Date, limit = 100): Promise<Array<{ tenant_id: string; envelope_id: string }>> {
    const ttlMs = envelopeExpiresAt(now).getTime() - now.getTime();
    const legacyCutoff = new Date(now.getTime() - ttlMs);
    const due = await this.prisma.signatureEnvelope.findMany({
      where: {
        status: { in: ['SENT', 'IN_PROGRESS'] },
        OR: [{ expires_at: { lte: now } }, { expires_at: null, sent_at: { lte: legacyCutoff } }],
      },
      select: { id: true, tenant_id: true },
      orderBy: { sent_at: 'asc' },
      take: limit,
    });
    const expired: Array<{ tenant_id: string; envelope_id: string }> = [];
    for (const env of due) {
      try {
        if (!(await this.expireIfStillDue(env.tenant_id, env.id, now, legacyCutoff))) continue;
        expired.push({ tenant_id: env.tenant_id, envelope_id: env.id });
      } catch (err) {
        if (!(err instanceof EnvelopeIllegalTransitionError)) throw err;
      }
    }
    return expired;
  }

  // ── Aramo Sign launch — resolve a signer's signed-copy access token (sent in the
  // completion email). Valid only for a COMPLETED envelope, within the grant's
  // window; each use is counted. Tenant comes from the grant, never the client. ──
  async resolveExecutedAccess(rawToken: string): Promise<{ tenant_id: string; envelope_id: string; signer_id: string }> {
    const grant = await this.prisma.executedAccessGrant.findUnique({ where: { token_hash: hashSigningToken(rawToken) } });
    // M-A5 §2.2 — a COPY_VIEW grant never opens the executed copy.
    if (grant === null || grant.access_kind !== 'EXECUTED') throw new SigningSessionInvalidError('unknown token');
    // SIGN-CORRECT-1 — a corrected or removed recipient's link is withdrawn.
    if (grant.revoked_at !== null) throw new SigningSessionInvalidError('link withdrawn');
    if (grant.expires_at.getTime() < Date.now()) throw new SigningSessionExpiredError(grant.id);
    const env = await this.repo.getEnvelope(grant.tenant_id, grant.envelope_id);
    if (env.status !== 'COMPLETED') throw new SigningSessionInvalidError('envelope not completed');
    await this.prisma.executedAccessGrant.update({
      where: { id: grant.id },
      data: { last_accessed_at: new Date(), access_count: { increment: 1 } },
    });
    return { tenant_id: grant.tenant_id, envelope_id: grant.envelope_id, signer_id: grant.signer_id };
  }

  // ── M-A5 §2.2 — resolve an ON_SEND copy link (COPY_VIEW grant). Opens the SOURCE
  // documents of a sent envelope only (values are stamped only at completion, so a
  // source carries no signer data). Refused for a draft, a deleted, voided, declined
  // or expired envelope. Each use is counted. Tenant comes from the grant. ──
  async resolveCopyAccess(rawToken: string): Promise<{ tenant_id: string; envelope_id: string; signer_id: string }> {
    const grant = await this.prisma.executedAccessGrant.findUnique({ where: { token_hash: hashSigningToken(rawToken) } });
    if (grant === null || grant.access_kind !== 'COPY_VIEW') throw new SigningSessionInvalidError('unknown token');
    // SIGN-CORRECT-1 — a corrected or removed recipient's link is withdrawn.
    if (grant.revoked_at !== null) throw new SigningSessionInvalidError('link withdrawn');
    if (grant.expires_at.getTime() < Date.now()) throw new SigningSessionExpiredError(grant.id);
    const env = await this.repo.getEnvelope(grant.tenant_id, grant.envelope_id);
    if (env.deleted_at !== null || !['SENT', 'IN_PROGRESS', 'COMPLETED'].includes(env.status)) throw new SigningSessionInvalidError('envelope not available');
    await this.prisma.executedAccessGrant.update({
      where: { id: grant.id },
      data: { last_accessed_at: new Date(), access_count: { increment: 1 } },
    });
    return { tenant_id: grant.tenant_id, envelope_id: grant.envelope_id, signer_id: grant.signer_id };
  }

  // ── M-A5 §3 — hosted (in-person) signing. The authenticated host (the caller has
  // already passed sign:envelope:send, assertMayChange and the sign.in_person_signing
  // feature gate) starts a session for an IN_PERSON_SIGNER of a signable envelope
  // whose turn it is. Under the envelope row lock: that signer's other live sessions
  // are revoked, one HOSTED session is minted (30 minutes, never past the envelope's
  // expiry) and HOSTED_SESSION_STARTED is appended (actor SERVICE, actor_ref = host).
  // The raw token is returned ONLY to the host's authenticated client. ──
  async issueHostedSession(tenant_id: string, envelope_id: string, signer_id: string, host_user_id: string, now: Date = new Date()): Promise<IssuedHostedSession> {
    return this.prisma.$transaction(async (tx) => {
      // C3 (D-1) — the hosted rule is @aramo/sign-client's hostedSessionRefusal (the C1
      // host_in_person action and the per-recipient hostable use the same function).
      const { expiresAt } = await this.lockForSessionIssue(tx, tenant_id, envelope_id, signer_id, now, HOSTED_SESSION_TTL_MS, hostedSessionRefusal);
      await tx.signingSession.updateMany({
        where: { tenant_id, envelope_id, signer_id, status: { in: [...LIVE_SESSION_STATUSES] } },
        data: { status: 'REVOKED', revoked_at: now },
      });
      const minted = await this.mintSession(tx, { tenant_id, envelope_id, signer_id, expires_at: expiresAt, origin: 'HOSTED', host_user_id });
      await this.repo.appendEvent(tx, {
        tenant_id,
        envelope_id,
        signer_id,
        event_type: HOSTED_SESSION_STARTED_EVENT,
        actor_type: 'SERVICE',
        actor_ref: host_user_id,
        payload: { session_id: minted.session_id, signer_id, session_origin: 'HOSTED' },
      });
      return minted;
    });
  }

  // ── FORMS-1 (Aramo-Sign-Forms-1-Directive-v1_0-LOCKED) R-3 — the respondent of a public form
  // signs straight away. Called by sign-service only after the respondent proved their email with a
  // one-time code and the envelope (respondent first) was sent with no invitation email to them.
  // Under the envelope row lock (the shared session-issue rule): their other live sessions are
  // revoked, one FORM session is minted (30 minutes, never past the envelope's expiry) and
  // FORM_SESSION_ISSUED is appended (actor SIGNER: the respondent acted). The raw token is
  // returned only to the respondent's browser. ──
  async issueFormSession(tenant_id: string, envelope_id: string, signer_id: string, form_id: string, now: Date = new Date()): Promise<IssuedHostedSession> {
    return this.prisma.$transaction(async (tx) => {
      const { expiresAt } = await this.lockForSessionIssue(tx, tenant_id, envelope_id, signer_id, now, FORM_SESSION_TTL_MS);
      await tx.signingSession.updateMany({
        where: { tenant_id, envelope_id, signer_id, status: { in: [...LIVE_SESSION_STATUSES] } },
        data: { status: 'REVOKED', revoked_at: now },
      });
      const minted = await this.mintSession(tx, { tenant_id, envelope_id, signer_id, expires_at: expiresAt, origin: 'FORM' });
      await this.repo.appendEvent(tx, {
        tenant_id,
        envelope_id,
        signer_id,
        event_type: FORM_SESSION_ISSUED_EVENT,
        actor_type: 'SIGNER',
        actor_ref: signer_id,
        payload: { session_id: minted.session_id, signer_id, session_origin: 'FORM', form_id },
      });
      return minted;
    });
  }

  // ── M-A5 §4 — self-signing. The caller (sign:envelope:send, may change the
  // envelope) signs as the recipient bound to them by Assign to me. Never on an email
  // match alone: bound_user_id must equal the caller (sign:envelope:manage:all never
  // substitutes) AND the recipient email must still equal the caller's verified
  // account email (re-checked here). One SELF session (30 minutes, never past the
  // envelope's expiry) is minted under the envelope row lock and
  // SELF_SIGN_SESSION_ISSUED is appended. The emailed link stays valid. ──
  async issueSelfSignSession(
    tenant_id: string,
    envelope_id: string,
    user_id: string,
    verified_email: string | null,
    signer_id?: string,
    now: Date = new Date(),
  ): Promise<IssuedHostedSession> {
    return this.prisma.$transaction(async (tx) => {
      await this.repo.lockEnvelope(tx, tenant_id, envelope_id);
      // C3 (D-1) — the bound recipient is @aramo/sign-client's selfSignTarget (the C1
      // can_self_sign_now / actions.sign read the same function).
      const rows = await tx.signer.findMany({
        where: { tenant_id, envelope_id },
        select: { id: true, status: true, signing_order: true, recipient_kind: true, witness_for_signer_id: true, bound_user_id: true },
      });
      const target = selfSignTarget(rows, user_id, signer_id);
      if (target === null) throw new SessionIssueRefusedError('not_bound_to_you');
      const { signer, expiresAt } = await this.lockForSessionIssue(tx, tenant_id, envelope_id, target.id, now, SELF_SIGN_SESSION_TTL_MS);
      const mine = verified_email?.trim().toLowerCase() ?? '';
      if (mine === '' || signer.email === null || signer.email.trim().toLowerCase() !== mine) throw new SessionIssueRefusedError('email_not_verified');
      const minted = await this.mintSession(tx, { tenant_id, envelope_id, signer_id: signer.id, expires_at: expiresAt, origin: 'SELF', authenticated_user_id: user_id });
      await this.repo.appendEvent(tx, {
        tenant_id,
        envelope_id,
        signer_id: signer.id,
        event_type: SELF_SIGN_SESSION_ISSUED_EVENT,
        actor_type: 'SERVICE',
        actor_ref: user_id,
        payload: { session_id: minted.session_id, signer_id: signer.id, session_origin: 'SELF' },
      });
      return minted;
    });
  }

  // The checks a hosted or self-sign session shares, under the envelope row lock:
  // a signable, unexpired envelope; a signing recipient of it who has not finished;
  // and (SEQUENTIAL) their turn. Returns the signer and the bounded session expiry.
  //
  // Client Rule Consolidation C3 (D-1) — the rule is @aramo/sign-client's sessionIssueRefusal
  // (hosted: hostedSessionRefusal), called with the rows read under the lock; the C1 actions
  // call the same function with the rows they loaded.
  private async lockForSessionIssue(
    tx: LockingTx,
    tenant_id: string,
    envelope_id: string,
    signer_id: string,
    now: Date,
    ttlMs: number,
    rule: typeof sessionIssueRefusal = sessionIssueRefusal,
  ) {
    const status = await this.repo.lockEnvelope(tx, tenant_id, envelope_id);
    // SIGN-CORRECT-1 A2 — no signing session opens while the sender is correcting.
    if (status === 'SENT' || status === 'IN_PROGRESS') await this.repo.assertNotPaused(tx, tenant_id, envelope_id);
    const env = await tx.signatureEnvelope.findFirst({ where: { id: envelope_id, tenant_id }, select: { routing_mode: true, expires_at: true } });
    if (env === null) throw new SessionIssueRefusedError('signer_not_found');
    const rows = await tx.signer.findMany({
      where: { tenant_id, envelope_id },
      select: { id: true, email: true, status: true, recipient_kind: true, signing_order: true, witness_for_signer_id: true },
    });
    const refusal = rule({ status, routing_mode: env.routing_mode, expires_at: env.expires_at }, rows, signer_id, now);
    if (refusal !== null) throw new SessionIssueRefusedError(refusal);
    const signer = rows.find((r) => r.id === signer_id) as (typeof rows)[number];
    const expiresAt = new Date(Math.min(now.getTime() + ttlMs, env.expires_at?.getTime() ?? Number.POSITIVE_INFINITY));
    return { signer, expiresAt };
  }

  private async mintSession(
    tx: LockingTx,
    input: { tenant_id: string; envelope_id: string; signer_id: string; expires_at: Date; origin: SessionOrigin; host_user_id?: string; authenticated_user_id?: string },
  ): Promise<IssuedHostedSession> {
    const minted = generateSigningToken();
    const session_id = randomUUID();
    await tx.signingSession.create({
      data: {
        id: session_id,
        tenant_id: input.tenant_id,
        envelope_id: input.envelope_id,
        signer_id: input.signer_id,
        token_hash: minted.hash,
        status: 'ISSUED',
        expires_at: input.expires_at,
        origin: input.origin,
        host_user_id: input.host_user_id ?? null,
        authenticated_user_id: input.authenticated_user_id ?? null,
      },
    });
    return { session_id, signer_id: input.signer_id, raw_token: minted.raw, expires_at: input.expires_at };
  }

  // ── Evidence metadata (R19). DOC-3 provides hashes + event-chain hash +
  // (software) signature; KMS signer + executed bytes/certificate are DOC-4. ──
  async evidenceManifest(tenant_id: string, envelope_id: string): Promise<SignedEvidenceManifest> {
    return this.evidenceSigner.sign(await this.buildEvidenceManifest(tenant_id, envelope_id), new Date().toISOString());
  }

  // The unsigned evidence manifest (the content evidenceManifest signs).
  private async buildEvidenceManifest(tenant_id: string, envelope_id: string): Promise<EvidenceManifest> {
    const full = await this.repo.getEnvelopeFull(tenant_id, envelope_id);
    const chainHash = (await this.repo.terminalEventHash(tenant_id, envelope_id)) ?? '';
    // M-A5 §1.2 — a copy recipient is never a signer of the evidence.
    const signing = signingRecipients(full.signers);
    const disclosures = await this.prisma.signerDisclosureAcceptance.findMany({ where: { tenant_id, signer_id: { in: signing.map((s) => s.id) } } });
    const disclosureHash = disclosures.length > 0 ? disclosures.map((d) => d.disclosure_text_hash).sort().join('|') : null;
    // SX-1 item 3 — every executed artifact's hash, from the append-only ledger;
    // refused (ExecutedArtifactLedgerMismatchError) when ledger and row disagree.
    const artifacts = await this.executedArtifactHashes(tenant_id, envelope_id, full.documents.map((d) => d.id));
    // The single-document fields stay for existing readers: the first document by
    // ordinal (formerly the most recently produced row).
    const first = artifacts.executed_documents[0];
    const manifest: EvidenceManifest = {
      envelope_id,
      source_sha256: first?.source_sha256 ?? full.documents[0]?.source_sha256 ?? null,
      executed_sha256: first?.sha256 ?? null,
      event_chain_hash: chainHash,
      disclosure_hash: disclosureHash,
      execution_manifest_hash: chainHash,
      consent_version: disclosures[0]?.disclosure_version ?? null,
      signers: signing.map((s) => s.id),
      completed_at: full.completed_at ? full.completed_at.toISOString() : null,
      service_version: SERVICE_VERSION,
      executed_documents: artifacts.executed_documents,
      certificate: artifacts.certificate,
      artifact_hash_source: artifacts.source,
    };
    return manifest;
  }

  // Feature-Parity §1.18 — the RFC 3161 timestamp of the completed evidence manifest:
  // SHA-256 over the same canonical bytes the evidence signature covers. No-op when the
  // feature is off; never throws.
  private async stampCompletedManifest(tenant_id: string, envelope_id: string): Promise<void> {
    if (this.trustedTimestamps?.enabled !== true) return;
    try {
      const manifest = await this.buildEvidenceManifest(tenant_id, envelope_id);
      await this.trustedTimestamps.stampEvidenceManifest(tenant_id, envelope_id, canonicalEvidenceManifestBytes(manifest).toString('utf8'));
    } catch {
      // The manifest could not be built (e.g. a ledger refusal) — evidence reads surface
      // that; completion itself is unaffected.
    }
  }

  /** Feature-Parity §1.18 — the envelope's RFC 3161 timestamps (empty when none were recorded). */
  async trustedTimestampsFor(tenant_id: string, envelope_id: string): Promise<TrustedTimestampView[]> {
    if (this.trustedTimestamps === undefined) return [];
    const documents = await this.prisma.envelopeDocument.findMany({ where: { tenant_id, envelope_id }, orderBy: { ordinal: 'asc' }, select: { id: true } });
    return this.trustedTimestamps.listForEnvelope(tenant_id, envelope_id, documents.map((d) => d.id));
  }

  private async executedArtifactHashes(tenant_id: string, envelope_id: string, document_order: string[]): Promise<ResolvedArtifactHashes> {
    const [documents, certificate, events] = await Promise.all([
      this.prisma.executedDocument.findMany({
        where: { tenant_id, envelope_id },
        select: { id: true, envelope_document_id: true, source_sha256: true, executed_sha256: true, byte_size: true, executed_bytes: true },
      }),
      this.prisma.executionCertificate.findFirst({
        where: { tenant_id, envelope_id },
        select: { id: true, certificate_sha256: true, byte_size: true, certificate_bytes: true },
      }),
      this.prisma.signatureEvent.findMany({
        where: { tenant_id, envelope_id, event_type: { in: [...ARTIFACT_LEDGER_EVENT_TYPES] } },
        orderBy: [{ occurred_at: 'asc' }, { id: 'asc' }],
        select: { event_type: true, payload: true },
      }),
    ]);
    return resolveArtifactHashes({ envelope_id, document_order, documents, certificate, events });
  }

  // COMM-RECRUITER-W1 (W1-C1) — reverse-resolve the single NON-TERMINAL envelope
  // for a document revision. 0 matches → null (not found / reminder unavailable);
  // exactly 1 → that envelope; >1 → fail closed (EnvelopeAmbiguousError). NEVER
  // picks "latest". Used by the RTR duplicate-send guard and the reminder flow.
  async findEnvelopeForDocument(
    tenant_id: string,
    document_ref: string,
    document_revision_ref: string,
  ): Promise<{ envelope_id: string; status: string } | null> {
    const matches = await this.repo.findNonTerminalEnvelopesByDocument(
      tenant_id,
      document_ref,
      document_revision_ref,
    );
    if (matches.length === 0) return null;
    if (matches.length > 1) {
      throw new EnvelopeAmbiguousError(document_ref, document_revision_ref, matches.length);
    }
    return { envelope_id: matches[0]!.id, status: matches[0]!.status };
  }

  // COMM-RECRUITER-W1 (W1-C2) — same-envelope reminder. Valid ONLY for a SENT or
  // IN_PROGRESS envelope. For each INCOMPLETE signer (PENDING|VIEWED): atomically
  // REVOKE its prior non-terminal session(s) and mint exactly ONE replacement
  // SigningSession (new raw token — the original is unrecoverable), then append a
  // single SIGNATURE_REMINDER_SENT ledger event. NEVER touches the envelope
  // status, documents, revision, or template. Returns the issued sessions (raw
  // tokens ONCE) so the composition root can dispatch the reminder links.
  async remindSigner(
    tenant_id: string,
    envelope_id: string,
    actor_ref: string,
    // Multi-Signer M-3a — remind ONE signer. Omitted: every signer who may sign now.
    signer_id?: string,
    // Sign Mobile M-A3 §7 — the Sign console's limits (web and mobile alike). When
    // given they are checked under the SAME envelope row lock as the re-mint, by
    // counting SIGNATURE_REMINDER_SENT events, so two concurrent reminders can never
    // both pass a limit. Omitted (ATS internal / integration API): no limit, as before.
    opts: { limits?: ReminderLimits } = {},
  ): Promise<{ sessions: IssuedSession[] }> {
    const now = new Date();
    // ES-1 — status check and re-mint under the envelope row lock, so a reminder
    // can never mint a live capability for an envelope voided concurrently.
    const sessions = await this.prisma.$transaction(async (tx) => {
      const status = await this.repo.lockEnvelope(tx, tenant_id, envelope_id);
      // SIGN-CORRECT-1 A2 — no reminder while the envelope is paused for a correction.
      if (status === 'SENT' || status === 'IN_PROGRESS') await this.repo.assertNotPaused(tx, tenant_id, envelope_id, now);
      return this.remindInTx(tx, { tenant_id, envelope_id, status, now, ...(signer_id !== undefined ? { signer_id } : {}), ...(opts.limits !== undefined ? { limits: opts.limits } : {}), actor: { type: 'SERVICE', ref: actor_ref } });
    });
    return { sessions };
  }

  // The reminder itself, under the caller's envelope row lock (`status` read under it). Shared
  // by the sender's reminder and the automatic one (SIGN-FREE-PARITY-1 S4), so both reach the
  // same signers, count against the same limits and replace the signer link the same way.
  private async remindInTx(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    input: { tenant_id: string; envelope_id: string; status: string; now: Date; signer_id?: string; limits?: ReminderLimits; actor: { type: 'SERVICE' | 'SYSTEM'; ref?: string }; automatic?: boolean },
  ): Promise<IssuedSession[]> {
    const { tenant_id, envelope_id, status, now, signer_id } = input;
    if (status !== 'SENT' && status !== 'IN_PROGRESS') {
      throw new ReminderNotAllowedError(`envelope status ${status} is not remindable`);
    }
    // Client Rule Consolidation C3 (D-1) — who may be reminded is @aramo/sign-client's
    // remindableSigners, read here from the rows under the lock (the C1 actions.remind and
    // can_remind use the same function): copy recipients and in-person signers are never
    // reminded; SEQUENTIAL — only the first unsigned signer; a witness once its signer signed.
    const everyone = await tx.signer.findMany({
      where: { tenant_id, envelope_id },
      select: { id: true, status: true, signing_order: true, recipient_kind: true, witness_for_signer_id: true },
    });
    const incomplete = sharedSigningRecipients(everyone).filter((s) => signerMayStillSign(s.status));
    if (incomplete.length === 0) {
      throw new ReminderNotAllowedError('no incomplete signer to remind');
    }
    const env = await tx.signatureEnvelope.findFirstOrThrow({ where: { id: envelope_id, tenant_id }, select: { routing_mode: true } });
    const eligible = remindableSigners({ status, routing_mode: env.routing_mode }, everyone);
    let targets = signer_id === undefined ? eligible : eligible.filter((s) => s.id === signer_id);
    if (targets.length === 0) {
      throw new ReminderNotAllowedError(
        env.routing_mode === 'SEQUENTIAL' ? 'only the signer whose turn it is can be reminded' : 'that signer has already signed or is not on this envelope',
      );
    }
    if (input.limits !== undefined) {
      const history = await reminderHistory(tx, tenant_id, envelope_id, now, input.limits);
      const verdict = applyReminderLimits(history, targets.map((s) => s.id), now, input.limits);
      if (verdict.refused !== undefined) throw verdict.refused;
      targets = targets.filter((s) => verdict.allowed.includes(s.id));
    }
    const minted: IssuedSession[] = [];
    for (const signer of targets) {
      // Revoke prior live sessions FIRST → one live capability per signer.
      await tx.signingSession.updateMany({
        where: {
          tenant_id,
          envelope_id,
          signer_id: signer.id,
          status: { in: ['ISSUED', 'EXCHANGED', 'ACTIVE'] },
        },
        data: { status: 'REVOKED', revoked_at: now },
      });
      const tok = generateSigningToken();
      const sessionId = randomUUID();
      await tx.signingSession.create({
        data: {
          id: sessionId,
          tenant_id,
          envelope_id,
          signer_id: signer.id,
          token_hash: tok.hash,
          status: 'ISSUED',
          expires_at: signingSessionExpiresAt(now),
          origin: 'LINK',
        },
      });
      minted.push({ session_id: sessionId, signer_id: signer.id, raw_token: tok.raw });
    }
    // M-A3 §7 — the reminded signers are recorded so the per-signer cooldown can
    // be counted from the ledger. S4 — an automatic reminder is marked as such.
    await this.repo.appendEvent(tx, {
      tenant_id,
      envelope_id,
      event_type: 'SIGNATURE_REMINDER_SENT',
      actor_type: input.actor.type,
      ...(input.actor.ref !== undefined ? { actor_ref: input.actor.ref } : {}),
      payload: { signer_ids: targets.map((s) => s.id), ...(input.automatic === true ? { automatic: true } : {}) },
    });
    return minted;
  }

  // ── SIGN-FREE-PARITY-1 S4 (FP-R5) — automatic reminders ──────────────────────────────

  // The worker's due query: open envelopes whose planned automatic reminder time has come.
  async dueAutoReminders(now: Date, limit = 50): Promise<Array<{ tenant_id: string; envelope_id: string; planned_at: Date }>> {
    const rows = await this.prisma.signatureEnvelope.findMany({
      where: { status: { in: ['SENT', 'IN_PROGRESS'] }, auto_reminders_enabled: true, next_auto_reminder_at: { lte: now } },
      orderBy: { next_auto_reminder_at: 'asc' },
      take: limit,
      select: { id: true, tenant_id: true, next_auto_reminder_at: true },
    });
    return rows.flatMap((r) => (r.next_auto_reminder_at === null ? [] : [{ tenant_id: r.tenant_id, envelope_id: r.id, planned_at: r.next_auto_reminder_at }]));
  }

  // One automatic reminder. Compare-and-set on the planned time under the envelope row lock:
  // when two processes pick the same envelope, or the sender changed the setting meanwhile,
  // only the one that still sees `planned_at` sends. No IP and no re-check: the send-time
  // verdict recorded on the envelope decides (FP-R5). It counts against the same reminder
  // limits as the sender's own reminders; a limit refusal moves the plan to when the limit
  // allows, without counting. Returns the issued sessions (raw tokens ONCE) for dispatch.
  async sendAutoReminder(tenant_id: string, envelope_id: string, planned_at: Date, now: Date = new Date()): Promise<{ outcome: AutoReminderOutcome; sessions: IssuedSession[] }> {
    const max = AUTO_REMINDER_CADENCE.max_count;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const status = await this.repo.lockEnvelope(tx, tenant_id, envelope_id);
        const row = await tx.signatureEnvelope.findFirstOrThrow({
          where: { id: envelope_id, tenant_id },
          select: { auto_reminders_enabled: true, auto_reminder_count: true, next_auto_reminder_at: true, send_risk_verdict: true, envelope_mode: true },
        });
        if (!row.auto_reminders_enabled || row.next_auto_reminder_at === null || row.next_auto_reminder_at.getTime() !== planned_at.getTime()) {
          return { outcome: { kind: 'skipped' } as const, sessions: [] };
        }
        // SIGN-CORRECT-1 A2 — held while the sender corrects: skipped now, still due, so it goes
        // out on the first sweep after the pause ends (no envelope row write, so the editor's
        // revision does not move).
        const paused = await tx.signEnvelopeCorrectionPause.findFirst({ where: { envelope_id, tenant_id, expires_at: { gt: now } }, select: { envelope_id: true } });
        if (paused !== null) return { outcome: { kind: 'skipped' } as const, sessions: [] };
        const stopReason =
          status !== 'SENT' && status !== 'IN_PROGRESS'
            ? `envelope status ${status}`
            : row.envelope_mode === 'SELF'
              ? 'self_sign'
              : row.auto_reminder_count >= max
                ? 'max_reached'
                : !autoReminderVerdictAllows(row.send_risk_verdict)
                  ? 'no_send_verdict'
                  : null;
        if (stopReason !== null) {
          await tx.signatureEnvelope.update({ where: { id: envelope_id }, data: { next_auto_reminder_at: null } });
          return { outcome: { kind: 'stopped', reason: stopReason } as const, sessions: [] };
        }
        const sessions = await this.remindInTx(tx, { tenant_id, envelope_id, status, now, limits: SIGN_REMINDER_LIMITS, actor: { type: AUTO_REMINDER_ACTOR_TYPE }, automatic: true });
        const sent_count = row.auto_reminder_count + 1;
        const next_at = autoReminderAfterSent(now, sent_count);
        await tx.signatureEnvelope.update({ where: { id: envelope_id }, data: { auto_reminder_count: sent_count, next_auto_reminder_at: next_at } });
        return { outcome: { kind: 'sent', sent_count, next_at } as const, sessions };
      });
    } catch (err) {
      // Refused by a reminder limit (a sender reminder went out recently): try again when the
      // limit allows. No one to remind right now (e.g. a sequential in-person turn): try again
      // after the usual 3 days. Neither counts as a sent reminder.
      const retry =
        err instanceof ReminderLimitError
          ? { next_at: err.retryAt, reason: err.reason }
          : err instanceof ReminderNotAllowedError
            ? { next_at: new Date(now.getTime() + AUTO_REMINDER_CADENCE.every_days * AUTO_REMINDER_DAY_MS), reason: 'no_one_to_remind_now' }
            : null;
      if (retry === null) throw err;
      const moved = await this.prisma.signatureEnvelope.updateMany({
        where: { id: envelope_id, tenant_id, next_auto_reminder_at: planned_at, auto_reminders_enabled: true },
        data: { next_auto_reminder_at: retry.next_at },
      });
      return { outcome: moved.count === 1 ? { kind: 'rescheduled', next_at: retry.next_at, reason: retry.reason } : { kind: 'skipped' }, sessions: [] };
    }
  }

  // The sender turns automatic reminders on or off — while drafting or after sending (no
  // DRAFT-only trigger guards this column). Turned off: nothing more is planned. Turned on
  // after sending: the next one on the plain cadence (or now, when that time has passed), only
  // while a send-time verdict is recorded and fewer than 5 were sent. `expected_revision` is
  // the sender's If-Match, checked under the row lock.
  async setAutoReminders(tenant_id: string, envelope_id: string, enabled: boolean, opts: { expected_revision?: number } = {}, now: Date = new Date()): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const { status } = await this.repo.lockEnvelopeRevision(tx, tenant_id, envelope_id, opts.expected_revision);
      if (!(AUTO_REMINDER_SETTABLE_STATUSES as readonly string[]).includes(status)) {
        throw new ReminderNotAllowedError(`envelope status ${status} has no automatic reminders`);
      }
      const row = await tx.signatureEnvelope.findFirstOrThrow({
        where: { id: envelope_id, tenant_id },
        select: { envelope_mode: true, sent_at: true, auto_reminder_count: true, send_risk_verdict: true },
      });
      if (row.envelope_mode === 'SELF') throw new ReminderNotAllowedError('self_sign_no_reminders');
      const open = status === 'SENT' || status === 'IN_PROGRESS';
      const next =
        enabled && open && row.sent_at !== null && autoReminderVerdictAllows(row.send_risk_verdict) ? autoReminderOnEnable(row.sent_at, row.auto_reminder_count, now) : null;
      await tx.signatureEnvelope.update({ where: { id: envelope_id }, data: { auto_reminders_enabled: enabled, next_auto_reminder_at: next } });
    });
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// M-A5 §3.4 — the name a hosted signer confirmed: trimmed, 1..200 characters.
function normalizeAttestedName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().replace(/\s+/g, ' ');
  return name.length > 0 && name.length <= 200 ? name : null;
}

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7b, L-5 — the completed fields of every OTHER
// recipient whose status is SIGNED (a DECLINED, pending or viewing recipient's values are never
// returned; a removed recipient has no row). Each recipient's own conditional-visibility rules
// apply (the one rule, shownFields over that recipient's fields and values); a PAYMENT field and
// a field without a stored value are left out.
type CompletedSource = {
  signers: ReadonlyArray<{ id: string; status: string }>;
  documents: ReadonlyArray<{
    id: string;
    fields: ReadonlyArray<{
      id: string;
      signer_id: string | null;
      field_type: string;
      page_number: number;
      x: number;
      y: number;
      width: number | null;
      height: number | null;
      value: string | null;
      filled_at: Date | null;
      label?: string | null;
      font_size?: number | null;
      options?: unknown;
      field_key?: string | null;
      condition?: unknown;
      payment_amount_minor?: number | null;
    }>;
  }>;
};

export function completedByOthers(full: CompletedSource, signer_id: string): CompletedByOthersFieldView[] {
  const out: CompletedByOthersFieldView[] = [];
  for (const other of full.signers) {
    if (other.id === signer_id || other.status !== 'SIGNED') continue;
    const theirs = full.documents.flatMap((d) => d.fields.filter((f) => f.signer_id === other.id).map((f) => ({ ...f, document_id: d.id })));
    const shown = shownFields(theirs, currentValue);
    for (const f of theirs) {
      const value = currentValue(f);
      if (!shown.has(f) || value === null || value === '' || isPaymentField(f)) continue;
      out.push({
        field_id: f.id,
        document_id: f.document_id,
        field_type: f.field_type,
        page_number: f.page_number,
        x: f.x,
        y: f.y,
        width: f.width,
        height: f.height,
        value,
        label: f.label ?? null,
        font_size: f.font_size ?? null,
        options: (f.options ?? null) as FieldOptions | null,
      });
    }
  }
  return out.sort((a, b) => a.page_number - b.page_number || a.y - b.y || a.x - b.x);
}

// FIELD-PARITY-2 B-4 / B-5 — a stored field's value as a condition reads it (empty = none).
function currentValue(f: { value: string | null; filled_at: Date | null }): string | null {
  return f.filled_at === null ? null : f.value;
}

// FIELD-PARITY-2 B-5 — a stored condition for the signer view (a shape the CHECK would refuse
// reads as none).
function conditionOrNull(raw: unknown): FieldCondition | null {
  const parsed = parseFieldCondition(raw);
  return parsed.ok ? parsed.condition : null;
}
