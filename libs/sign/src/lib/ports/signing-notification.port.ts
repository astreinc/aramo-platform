// DOC-3 §298 — E-Sign depends on this delivery abstraction; the composition root
// (apps/sign-service) binds it to SES MailerPort / Microsoft Graph. E-Sign MUST
// NOT import provider SDKs. A provider outage is a RETRYABLE delivery condition,
// never a corrupt envelope.

export const SIGNING_NOTIFICATION_PORT = 'SIGNING_NOTIFICATION_PORT';

export type SigningNotificationKind =
  | 'SIGNATURE_REQUEST'
  | 'SIGNATURE_REMINDER'
  | 'SIGNATURE_COMPLETED'
  | 'SIGNATURE_DECLINED'
  | 'SIGNATURE_EXPIRED'
  | 'SIGNATURE_VOIDED'
  // Multi-Signer M-3b — the sender's progress notice: a signer has signed (not the last).
  | 'SIGNER_SIGNED'
  // M-A5 §2.2 — a copy recipient's ON_SEND copy (a link to the source documents).
  | 'RECIPIENT_COPY'
  // Feature-Parity §1.9 — the sender's notice that a recipient failed identity verification.
  | 'IDENTITY_VERIFICATION_FAILED'
  // SIGN-FREE-PARITY-1 S3 — the one-time code a signer enters before signing (email code).
  | 'SIGNER_EMAIL_CODE'
  // SIGN-CORRECT-1 — the person the sender removed or replaced no longer needs to sign.
  | 'RECIPIENT_REMOVED'
  // FORMS-1 R-3 — the code a form respondent enters BEFORE the envelope exists (envelope_subject
  // carries the form's name).
  | 'FORM_EMAIL_CODE'
  // FORMS-1 R-4 / R-5 / R-6 — the publisher's notice that their form stopped accepting responses
  // (audience SENDER; at most once a day per form; envelope_subject carries the form's name).
  | 'FORM_PAUSED';

// Who the notification is for: a signer (recipient) or the envelope's sender.
export type SigningNotificationAudience = 'SIGNER' | 'SENDER';

export interface SigningNotification {
  kind: SigningNotificationKind;
  // Defaults to SIGNER.
  audience?: SigningNotificationAudience;
  to_email: string;
  to_name: string;
  envelope_subject: string;
  // Personal Free v1.1 §6.4 — the sending tenant, so the composition root can add
  // "Report this email" to a Personal sender's signing request / reminder.
  tenant_id?: string;
  // The signing link (contains the raw capability token) — NEVER logged.
  signing_url?: string;
  // Signer's signed-copy download link (contains a raw access token) — NEVER logged.
  download_url?: string;
  // Sender's link to the envelope in the Sign console (authenticated; no token).
  console_url?: string;
  // Decline / void reason, shown to the sender (decline) or recipients (void).
  reason?: string;
  // SIGNER_SIGNED — who signed and the progress (display only).
  signer_name?: string;
  signed_count?: number;
  signer_count?: number;
  // SIGNER_SIGNED in a SEQUENTIAL envelope — who is invited next.
  next_signer_name?: string;
  // M-A5 §2 — COPY: the recipient receives a copy (never signs); the mailer uses
  // copy wording. Absent = a signer.
  recipient_role?: 'COPY';
  // M-A5 §2.2 — RECIPIENT_COPY: the link to the source documents (contains a raw
  // access token) — NEVER logged.
  copy_url?: string;
  // Sign Mobile M-A3 §3 — SIGNATURE_REQUEST: the sender's plain-text message
  // (sanitized at write; the renderer escapes it like every dynamic value).
  sender_message?: string;
  // Feature-Parity §1.9 — IDENTITY_VERIFICATION_FAILED: why the recipient was stopped.
  verification_failure?: 'name_mismatch' | 'attempts_exhausted';
  // SIGN-FREE-PARITY-1 S3 — SIGNER_EMAIL_CODE: the 6-digit code (body only; NEVER logged,
  // never in the subject, which mailers log) and how long it is valid.
  one_time_code?: string;
  code_ttl_minutes?: number;
  // FORMS-1 — FORM_PAUSED: why the form paused.
  form_pause_reason?: 'owner_unavailable' | 'template_changed' | 'allowance_exhausted';
}

export interface SigningNotificationResult {
  delivered: boolean;
  provider_message_id?: string;
}

export interface SigningNotificationPort {
  notify(input: SigningNotification): Promise<SigningNotificationResult>;
}
