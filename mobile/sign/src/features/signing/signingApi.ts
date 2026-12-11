// Signer calls on the GUEST transport only (M-A2 §2.1): every request carries the
// capability token in its body via GuestSigningSession, never workspace credentials.
// Every operation is typed from openapi/sign.yaml (B-12). The guest client's typed
// post() has no path parameters, so the field fill (/fields/{fieldId}/fill) goes through
// postRaw() with its body and response typed from the generated operation.
import {
  DELEGATE_REASON_MAX,
  SIGNER_CODE_COPY,
  SIGNER_CODE_LOCKED,
  incompleteReasonMessage,
  isFieldValueRefusalReason,
  isValidDelegate,
  signerCodeMethodOf,
  signerCodeSendRefusal,
  signerCodeVerifyRefusal,
  type DelegateInput,
  type ProfilePrefill,
  type ReusableValue,
  type ReuseOffer,
  type SignerCodeMethod,
} from '@aramo/sign-client';

import { isApiError } from '../../api/errors';
import { endsSigningSession, type GuestSigningSession } from '../../api/guestSigningClient';
import { refusalMessage } from '../../api/refusalMessages';
import { timeZoneBody } from './signDate';
import { fillPath, type Operation, type RequestJson, type SuccessJson } from '../../api/types';
import {
  fillsToSubmit,
  markCleared,
  markStored,
  type SigningDocument,
  type SigningField,
  type FillToSubmit,
  type SigningState,
} from './signingMachine';

export interface Disclosure {
  readonly disclosure_version: string;
  readonly text: string;
  readonly text_sha256: string;
  readonly message: string | null;
}

export interface SignerView {
  readonly documents: SigningDocument[];
  readonly fields: SigningField[];
  readonly message: string | null;
  /**
   * Consolidated Directive v1.0 B3 — the sender allowed delegation and this recipient may
   * still hand the envelope to someone else (the server re-checks on the delegate call).
   */
  readonly canDelegate: boolean;
  /** C0-2 — the envelope's stamped SIGN_DATE format (null = the server default). */
  readonly dateFormat: string | null;
  /**
   * Field-test batch 1 SIG-11 (+A1) — the server's profile values for a signed-in (inbox / Sign
   * now) session; null for an emailed link, a hosted session or a guest (the server decides).
   */
  readonly profilePrefill: ProfilePrefill | null;
  /**
   * TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7b — the fields other recipients completed (the
   * server returns them only once that recipient has SIGNED). Drawn read-only; never part of
   * `fields` (progress, required counts and Next stay this signer's own).
   */
  readonly completedByOthers: SigningField[];
  /**
   * SIGN-REUSE-VALUES-1 (LOCKED 683e3565) — the offer to fill in from the signer's last copy of
   * the same form (the server decides: signed-in sessions only). Null: no banner.
   */
  readonly reuseOffer: ReuseOffer | null;
}

export type SigningFailure =
  /** C-21 — revoked / expired / replaced token: recovery message, never retried. */
  | 'ended'
  /** SEQUENTIAL: an earlier signer has not signed yet. */
  | 'not_your_turn'
  /** The envelope reached an end state (completed, declined, voided, expired). */
  | 'executed'
  | 'incomplete'
  /** FIELD-PARITY-1 P3 — the server refused one field's value (fieldRefusalOf names it). */
  | 'value_refused'
  /** UAT SEC-04 — the sender set an access code and this session has not entered it. */
  | 'access_code'
  /** UAT SEC-04 — five wrong access codes locked this recipient out. */
  | 'access_code_locked'
  /** UAT SEC-04 follow-up — the sender asked for a code texted to the recipient's phone. */
  | 'sms_code'
  | 'sms_locked'
  /** UAT SEC-04 follow-up — the sender asked for an identity check (photo ID / KBA). */
  | 'identity'
  | 'identity_locked'
  /** SIGN-CORRECT-1 A2 — the sender is correcting; signing is paused (423 correction_in_progress). */
  | 'paused'
  | 'network'
  | 'error';

export function classifySigningError(e: unknown): SigningFailure {
  if (!isApiError(e)) return 'error';
  if (e.isNetwork) return 'network';
  if (e.code === 'SIGNER_ACCESS_CODE_LOCKED') return 'access_code_locked';
  if (e.code === 'SIGNER_ACCESS_CODE_REQUIRED') return 'access_code';
  if (e.code === 'SIGNER_IDENTITY_VERIFICATION_LOCKED') return 'identity_locked';
  if (e.code === 'SIGNER_IDENTITY_VERIFICATION_REQUIRED') return 'identity';
  if (e.reason === 'recipient_verification_locked' || e.reason === 'otp_locked') return 'sms_locked';
  if (e.reason === 'recipient_verification_required') return 'sms_code';
  if (e.reason === 'correction_in_progress') return 'paused';
  if (e.reason === 'signing_session_ended' || endsSigningSession(e)) return 'ended';
  if (e.is('SIGNER_NOT_YET_ELIGIBLE', 'not_your_turn')) return 'not_your_turn';
  if (e.is('ENVELOPE_ALREADY_EXECUTED', 'envelope_not_signable')) return 'executed';
  if (e.is('SIGNATURE_FIELD_INCOMPLETE')) return 'incomplete';
  if (isFieldValueRefusalReason(e.reason)) return 'value_refused';
  return 'error';
}

/**
 * FIELD-PARITY-1 P3 — a fill the server refused for its value (VALIDATION_ERROR with a value
 * reason and the field's id), or null. The words are @aramo/sign-client fieldValueRefusalText.
 */
export function fieldRefusalOf(e: unknown): { readonly fieldId: string | null; readonly reason: string } | null {
  if (!isApiError(e) || !isFieldValueRefusalReason(e.reason)) return null;
  const id = e.details['field_id'];
  return { fieldId: typeof id === 'string' && id.length > 0 ? id : null, reason: e.reason as string };
}

/** The server's 409 SIGNATURE_FIELD_INCOMPLETE in plain words (a radio group named as such). */
export function incompleteCopy(e: unknown): string {
  const reason = isApiError(e) ? e.reason : null;
  return typeof reason === 'string' && reason !== 'SIGNATURE_FIELD_INCOMPLETE' && reason.length > 0
    ? incompleteReasonMessage(reason)
    : SIGNING_COPY.incomplete;
}

export const SIGNING_COPY = {
  ended: refusalMessage({ reason: 'signing_session_ended', code: 'signing_session_ended' }),
  executed:
    'This envelope can’t be signed any more. It may have been completed, declined, voided or expired.',
  submitFailed: 'Couldn’t finish signing. Check your connection and try again.',
  incomplete: 'Complete the required fields first',
  offline: 'You’re offline. Your entries are kept on this phone — finish when you’re connected.',
} as const;

/** "Waiting for {name}" when the refusal names the earlier signer, else a generic line. */
export function waitingForCopy(e: unknown): string {
  const name =
    isApiError(e) && typeof e.details['waiting_for'] === 'string'
      ? (e.details['waiting_for'] as string)
      : null;
  return name ? `Waiting for ${name}` : 'Waiting for an earlier signer';
}

// UAT SEC-04 — the access code (Feature-Parity §1.9), the same route and copy as the web
// signer page. The server checks and counts it; the fifth wrong code locks the recipient.
export const ACCESS_CODE_COPY = {
  title: 'Enter the access code',
  body: 'The sender protected this document with an access code. They will have given it to you separately.',
  lockedTitle: 'Too many incorrect access codes',
  lockedBody:
    'For your security, this document is locked. Contact the sender if you still need to sign.',
} as const;

export function accessCodeWrongText(left: number | null): string {
  if (left === null) return 'That code isn’t right. Check it and try again.';
  return `That code isn’t right. ${left} ${left === 1 ? 'attempt' : 'attempts'} left before this document is locked.`;
}

export type AccessCodeOutcome = { kind: 'ok' } | { kind: 'incorrect'; left: number | null };

/** Submit the code. A wrong code resolves `incorrect`; a lockout or other refusal throws. */
export async function submitAccessCode(
  session: GuestSigningSession,
  code: string,
): Promise<AccessCodeOutcome> {
  try {
    await session.post('/v1/sign/signing/access-code', { access_code: code });
    return { kind: 'ok' };
  } catch (e) {
    if (isApiError(e) && e.code === 'SIGNER_ACCESS_CODE_REQUIRED') {
      const left = e.details['attempts_remaining'];
      return {
        kind: 'incorrect',
        left: typeof left === 'number' && Number.isInteger(left) && left >= 0 ? left : null,
      };
    }
    throw e;
  }
}

// UAT SEC-04 follow-up — the SMS code (Feature-Parity §1.9), the same routes and copy as
// the web signer page. The server sends, checks and counts the code; nothing is kept here.
// SIGN-FREE-PARITY-1 S3 — the same step for a code sent to the signer's email. The copy,
// routes and refusal words are @aramo/sign-client's (shared with the web signer page).
export const SMS_CODE_COPY = {
  title: SIGNER_CODE_COPY.SMS_OTP.title,
  body: SIGNER_CODE_COPY.SMS_OTP.body,
  lockedTitle: SIGNER_CODE_LOCKED.title,
  lockedBody: SIGNER_CODE_LOCKED.body,
} as const;

/** The per-method words of the code step (SMS or email), from @aramo/sign-client. */
export const SIGNER_STEP_COPY = SIGNER_CODE_COPY;
export type { SignerCodeMethod };

/** The code still due (the server names it: SMS before email) and where it goes. */
export interface SignerCodeState {
  readonly method: SignerCodeMethod;
  readonly destination: string | null;
  readonly verified: boolean;
}

export async function signerCodeStatus(session: GuestSigningSession): Promise<SignerCodeState> {
  const r = await session.post('/v1/sign/signing/verification', {});
  const method = signerCodeMethodOf(r.method);
  const to = method === 'EMAIL_OTP' ? r.email : r.phone;
  return { method, destination: typeof to === 'string' ? to : null, verified: r.required === true && r.verified === true };
}

export type SmsOutcome =
  | { kind: 'verified' }
  | { kind: 'sent'; phone: string | null }
  | { kind: 'locked' }
  | { kind: 'message'; text: string };

const CODE_ROUTES = {
  SMS_OTP: {
    send: '/v1/sign/signing/verification/sms-otp/send',
    verify: '/v1/sign/signing/verification/sms-otp/verify',
  },
  EMAIL_OTP: {
    send: '/v1/sign/signing/verification/email-otp/send',
    verify: '/v1/sign/signing/verification/email-otp/verify',
  },
} as const;

/** Send a code by SMS or email; `phone` of a sent outcome is the masked destination. */
export async function sendSignerCode(
  session: GuestSigningSession,
  method: SignerCodeMethod,
): Promise<SmsOutcome> {
  try {
    const r: { verified: boolean; phone?: string; email?: string } = await session.post(
      CODE_ROUTES[method].send,
      {},
    );
    if (r.verified === true) return { kind: 'verified' };
    const to = method === 'EMAIL_OTP' ? r.email : r.phone;
    return { kind: 'sent', phone: typeof to === 'string' ? to : null };
  } catch (e) {
    if (isApiError(e) && e.reason === 'otp_locked') return { kind: 'locked' };
    if (isApiError(e) && e.isNetwork) return { kind: 'message', text: SIGNING_COPY.submitFailed };
    return { kind: 'message', text: signerCodeSendRefusal(isApiError(e) ? e.reason : undefined) };
  }
}

export async function verifySignerCode(
  session: GuestSigningSession,
  method: SignerCodeMethod,
  code: string,
): Promise<SmsOutcome> {
  try {
    await session.post(CODE_ROUTES[method].verify, { code: code.trim() });
    return { kind: 'verified' };
  } catch (e) {
    if (isApiError(e) && e.reason === 'otp_locked') return { kind: 'locked' };
    if (isApiError(e) && e.isNetwork) return { kind: 'message', text: SIGNING_COPY.submitFailed };
    return { kind: 'message', text: signerCodeVerifyRefusal(isApiError(e) ? e.reason : undefined) };
  }
}

// UAT SEC-04 follow-up — the identity check (Feature-Parity §1.9). The check itself runs on
// the verification partner's page (opened in the browser); the app only starts it and
// reads its state. Same copy as the web signer page.
export const IDENTITY_COPY = {
  eyebrow: 'Identity check',
  title: 'Verify your identity to open this document',
  body: 'The sender asked you to confirm who you are with a photo ID. Our verification partner checks the ID; Aramo Sign keeps only the result, never the ID itself.',
  lockedTitle: 'We couldn’t verify your identity',
  lockedBody: 'The sender has been told and may send you a new request.',
  inBrowser: 'Finish the check in the browser, then come back and tap Continue.',
  processing: 'Your check is being processed. Tap Continue in a moment.',
  unavailable: 'Identity checks are not available right now. Try again later.',
  pending:
    'Your check is not finished yet. Complete it in the browser, or wait a moment and try again.',
  start: 'Start the identity check to continue.',
} as const;

export type IdentityOutcome =
  | { kind: 'verified' }
  | { kind: 'locked' }
  | { kind: 'open'; url: string }
  | { kind: 'message'; text: string };

export async function startIdentityCheck(session: GuestSigningSession): Promise<IdentityOutcome> {
  try {
    const r = await session.post('/v1/sign/signing/identity-verification/start', {});
    if (r.state === 'VERIFIED') return { kind: 'verified' };
    if (r.state === 'LOCKED') return { kind: 'locked' };
    const url = (r as { verification_url?: unknown }).verification_url;
    if (typeof url === 'string' && url.startsWith('https://')) return { kind: 'open', url };
    return { kind: 'message', text: IDENTITY_COPY.processing };
  } catch (e) {
    if (isApiError(e) && e.code === 'ESIGN_IDENTITY_VERIFICATION_UNAVAILABLE')
      return { kind: 'message', text: IDENTITY_COPY.unavailable };
    throw e;
  }
}

export async function identityCheckStatus(session: GuestSigningSession): Promise<IdentityOutcome> {
  const r = await session.post('/v1/sign/signing/identity-verification/status', {});
  if (r.state === 'VERIFIED' || r.state === 'NOT_REQUIRED') return { kind: 'verified' };
  if (r.state === 'LOCKED') return { kind: 'locked' };
  if (r.state === 'PENDING') return { kind: 'message', text: IDENTITY_COPY.pending };
  const failure = typeof r.last_failure === 'string' ? r.last_failure : null;
  return {
    kind: 'message',
    text:
      failure !== null
        ? `That check did not pass (${failure.replace(/_/g, ' ')}). ${r.attempts_remaining ?? 0} attempt(s) left.`
        : IDENTITY_COPY.start,
  };
}

/** Exchange the token (marks the signer VIEWED) and read the current disclosure. */
export async function openSigning(session: GuestSigningSession): Promise<Disclosure> {
  await session.post('/v1/sign/signing/exchange', {});
  const d = await session.post('/v1/sign/signing/disclosure-text', {});
  return {
    disclosure_version: d.disclosure_version,
    text: d.text,
    text_sha256: d.text_sha256,
    message: d.message ?? null,
  };
}

/**
 * Accept the exact disclosure version + hash shown, then load the signer's own view. A
 * hosted (in-person) session also sends the name the signer typed to confirm who they
 * are (M-A5 §3.4: `attested_name`, required by the server for HOSTED sessions only).
 */
export async function acceptAndLoad(
  session: GuestSigningSession,
  d: Disclosure,
  attestedName?: string,
): Promise<SignerView> {
  const name = attestedName?.trim();
  await session.post('/v1/sign/signing/disclosure', {
    disclosure_version: d.disclosure_version,
    disclosure_text_hash: d.text_sha256,
    ...(name ? { attested_name: name } : {}),
  });
  const v = await session.post('/v1/sign/signing/document', {});
  return {
    documents: (v.documents ?? []).map((x) => ({
      document_id: x.document_id ?? '',
      title: x.title ?? 'Document',
      ordinal: x.ordinal ?? 0,
    })),
    fields: (v.fields ?? []) as SigningField[],
    message: v.message ?? null,
    canDelegate: v.can_delegate === true,
    // C0-2 — kept (it was dropped before): the SIGN_DATE preview uses the envelope's format.
    dateFormat: typeof v.date_format === 'string' ? v.date_format : null,
    profilePrefill: v.profile_prefill ?? null,
    // TEMPLATES-PARITY-1 item 7b — read-only overlay fields (required false: never counted).
    completedByOthers: (v.completed_by_others ?? []).map((c) => ({ ...c, required: false, filled: true }) as SigningField),
    // SIGN-REUSE-VALUES-1 — absent from an older server: no offer.
    reuseOffer: v.reuse_offer ?? null,
  };
}

/**
 * SIGN-REUSE-VALUES-1 — "Use": the server re-checks the offer under this session, records the
 * choice (keys only) and returns the values. Nothing is stored in a field here: the values are
 * set on the device and saved as you go, each through the per-field fill.
 */
export async function requestReuseValues(
  session: GuestSigningSession,
  sourceEnvelopeId: string,
): Promise<readonly ReusableValue[]> {
  const r = await session.post('/v1/sign/signing/reuse-values', { source_envelope_id: sourceEnvelopeId });
  return (r?.values ?? []) as ReusableValue[];
}

export async function loadSource(
  session: GuestSigningSession,
  documentId: string,
): Promise<string> {
  const r = await session.post('/v1/sign/signing/source', { document_id: documentId });
  return r.source_base64 ?? '';
}

/**
 * Finish: fill every final value, then complete (directive §6). Each successful fill is
 * marked stored so a retry after a dropped connection resends only what is missing; the
 * values themselves are never discarded on failure.
 */
const FILL_PATH = '/v1/sign/signing/fields/{fieldId}/fill' as const;
type FillOp = Operation<typeof FILL_PATH, 'post'>;
type FillBody = NonNullable<RequestJson<FillOp>>;
type FillResult = SuccessJson<FillOp>;

/** One fill call: a value to store, or null to clear the stored one. */
async function postFill(session: GuestSigningSession, f: FillToSubmit): Promise<void> {
  // C0-2 — every fill and the completion carry the device's IANA time zone: the server
  // stamps the stored SIGN_DATE in it (the value sent for a date is only the preview).
  // FIELD-PARITY-2 B-6 follow-up — value null clears a value the server holds.
  const body: Omit<FillBody, 'token'> = f.method
    ? { value: f.value, signature_method: f.method, ...timeZoneBody() }
    : { value: f.value, ...timeZoneBody() };
  await session.postRaw<FillResult>(
    fillPath(FILL_PATH, { fieldId: f.fieldId }) as `/v1/sign/signing/${string}`,
    body,
  );
}

/**
 * Save as you go (web / app consistency, PO 2026-11-25): send every answer that differs from
 * what the server holds, without completing. `onSaved` is told of each accepted fill (the
 * caller records it on its CURRENT state with markSaved). A failure stops here and throws;
 * what is not sent stays pending on the device.
 */
export async function saveAnswers(
  session: GuestSigningSession,
  state: SigningState,
  onSaved: (fill: FillToSubmit) => void,
): Promise<number> {
  const fills = fillsToSubmit(state);
  for (const f of fills) {
    await postFill(session, f);
    onSaved(f);
  }
  return fills.length;
}

export async function submitSigning(
  session: GuestSigningSession,
  state: SigningState,
  onProgress: (next: SigningState) => void,
): Promise<{ envelopeStatus: string }> {
  let s = state;
  for (const f of fillsToSubmit(s)) {
    await postFill(session, f);
    s = f.value === null ? markCleared(s, f.fieldId) : markStored(s, f.fieldId);
    onProgress(s);
  }
  const r = await session.post('/v1/sign/signing/complete', timeZoneBody());
  return { envelopeStatus: r?.envelope_status ?? 'IN_PROGRESS' };
}

export async function declineSigning(session: GuestSigningSession, reason: string): Promise<void> {
  await session.post('/v1/sign/signing/decline', { reason: reason.trim() });
}

export type ExecutedCopy = SuccessJson<Operation<'/v1/sign/signing/executed', 'post'>>;

/** The signed copy from a /d/ link (completion email or inbox signed-copy). */
export async function loadExecutedCopy(session: GuestSigningSession): Promise<ExecutedCopy> {
  const r = await session.post('/v1/sign/signing/executed', {});
  return r;
}

// ── B3 (Feature-Parity §1.17) — delegate signing ────────────────────────────────

// Client Rule Consolidation C3 (audit row 28) — the delegate rule lives in @aramo/sign-client
// (email at most 254, reason at most 500; the server checks again).
export { DELEGATE_REASON_MAX, type DelegateInput } from '@aramo/sign-client';
export const validDelegate = isValidDelegate;

/**
 * Hand this signature to another person. This link stops working and the delegate is
 * emailed their own link.
 */
export async function delegateSigning(
  session: GuestSigningSession,
  input: DelegateInput,
): Promise<void> {
  const reason = input.reason?.trim().slice(0, DELEGATE_REASON_MAX);
  await session.post('/v1/sign/signing/delegate', {
    name: input.name.trim(),
    email: input.email.trim(),
    ...(reason ? { reason } : {}),
  });
}

// UAT SIG-14 (M-A7 §5.2) — "Report this envelope" from the signing screen, with the same
// public route and reasons as the web report page. One report per recipient per envelope.
export type SigningReportOutcome = 'sent' | 'already' | 'invalid' | 'limited' | 'failed';

export const SIGNING_REPORT_COPY: Record<SigningReportOutcome, string> = {
  sent: 'Thanks — we’ll look into it.',
  already: 'You’ve already reported this.',
  invalid: 'This link can’t be used to report this envelope any more.',
  limited: 'Too many reports from this connection. Try again later.',
  failed: 'Couldn’t send your report. Try again.',
};

export async function reportFromSigning(
  session: GuestSigningSession,
  reason: string | null,
  note = '',
): Promise<SigningReportOutcome> {
  try {
    // Reason and note are optional, as on the web report page.
    await session.report({ ...(reason ? { reason } : {}), ...(note ? { note } : {}) });
    return 'sent';
  } catch (e) {
    if (!isApiError(e)) return 'failed';
    if (e.status === 409) return 'already';
    if (e.status === 404 || e.status === 410 || e.status === 400) return 'invalid';
    if (e.status === 429) return 'limited';
    return 'failed';
  }
}

export const DELEGATE_COPY = {
  invalid: 'Enter a name and a valid email.',
  onEnvelope: 'That person is already on this document.',
  refused: 'This document can’t be handed off now.',
  failed: 'Couldn’t send. Check your connection and try again.',
} as const;

/** The message for a refused hand-off, or null when the refusal ends the session. */
export function delegateRefusalCopy(e: unknown): string | null {
  if (!isApiError(e) || e.isNetwork) return DELEGATE_COPY.failed;
  if (e.reason === 'delegate_invalid') return DELEGATE_COPY.invalid;
  if (e.reason === 'delegate_email_on_envelope') return DELEGATE_COPY.onEnvelope;
  if (e.status === 409 || e.status === 403) return DELEGATE_COPY.refused;
  if (e.status === 400) return DELEGATE_COPY.invalid;
  return classifySigningError(e) === 'ended' ? null : DELEGATE_COPY.failed;
}

export function delegatedCopy(name: string): string {
  return `Sent to ${name.trim()}. This link no longer works for you.`;
}
