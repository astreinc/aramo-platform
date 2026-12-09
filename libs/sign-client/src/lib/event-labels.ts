// Activity timeline wording — ONE list for sign-web and the app (UAT Ap-493, 2026-12-07,
// a UAT correction under SIGN-CORRECT-1). Before this, each client kept its own list and the
// same envelope read "Envelope voided" on the web and "Voided" in the app. The page already
// names the envelope, so the words are short; "Completed" keeps "certificate issued".

export const EVENT_LABELS: Readonly<Record<string, string>> = {
  ENVELOPE_CREATED: 'Created',
  DOCUMENT_ATTACHED: 'Document attached',
  DOCUMENT_REMOVED: 'Document removed',
  ENVELOPE_SENT: 'Sent',
  ENVELOPE_IN_PROGRESS: 'Signing started',
  SESSION_EXCHANGED: 'Opened',
  DISCLOSURE_ACCEPTED: 'Agreed to sign electronically',
  SIGNER_SIGNED: 'Signed',
  SIGNER_DECLINED: 'Declined',
  ENVELOPE_COMPLETED: 'Completed · certificate issued',
  ENVELOPE_DECLINED: 'Declined',
  ENVELOPE_VOIDED: 'Voided',
  ENVELOPE_EXPIRED: 'Expired',
  SIGNATURE_REMINDER_SENT: 'Reminder sent',
  HOSTED_SESSION_STARTED: 'In-person signing started',
  SELF_SIGN_SESSION_ISSUED: 'Signing started in the app',
  COPY_DELIVERY_ISSUED: 'Copy sent',
  // SIGN-CORRECT-1 — recipient corrections after send.
  RECIPIENT_CORRECTED: 'Recipient changed',
  RECIPIENT_ADDED: 'Recipient added',
  RECIPIENT_REMOVED: 'Recipient removed',
  // Retention and Purge.
  ENVELOPE_PURGE_QUEUED: 'Purge scheduled',
  ENVELOPE_PURGE_DEQUEUED: 'Purge cancelled',
  ENVELOPE_PURGED: 'Documents purged',
  ENVELOPE_DELETED_BY_PARTY: 'Moved to Deleted',
  ENVELOPE_RESTORED_BY_PARTY: 'Restored from Deleted',
  // SIGN-CORRECT-1 A2 — the correction pause.
  CORRECTION_STARTED: 'Correction started · signing paused',
  CORRECTION_FINISHED: 'Correction finished · signing resumed',
  CORRECTION_CANCELLED: 'Correction cancelled · signing resumed',
  CORRECTION_PAUSE_ENDED: 'Correction pause ended',
  EXPIRY_EXTENDED_AFTER_CORRECTION: 'Expiry extended after correction',
};

/** The timeline line for one event: its words, then the reason (in quotes) or the document title. */
export function eventLabel(type: string, detail?: unknown): string {
  const base = EVENT_LABELS[type] ?? type.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());
  if (/^ENVELOPE_PURGE/.test(type)) return base;
  // SIGN-CORRECT-1 A2 — a pause ends by timeout or by an admin; its reason is a code, not words.
  if (type === 'CORRECTION_PAUSE_ENDED') {
    const r = detail !== null && typeof detail === 'object' ? (detail as Record<string, unknown>)['reason'] : undefined;
    return r === 'timed_out' ? `${base} (timed out)` : r === 'admin' ? `${base} by an admin` : base;
  }
  const d = detail !== null && typeof detail === 'object' ? (detail as Record<string, unknown>) : null;
  if (typeof d?.['reason'] === 'string') return `${base} · “${d['reason']}”`;
  if (typeof d?.['title'] === 'string') return `${base} · ${d['title']}`;
  return base;
}
