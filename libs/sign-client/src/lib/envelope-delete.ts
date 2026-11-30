// APP-DELETED-1 (LOCKED 2026-11-27; Retention & Purge W5) — the sender's Deleted folder: ONE copy
// for Sign web and the Aramo Sign app. The server decides whether an envelope may be deleted or
// restored (`actions.delete` / `actions.restore`); the clients only show these words.
// Delete hides a finished envelope for the caller's organization only; recipients keep their
// copies; Restore brings it back until a purge has run. A draft is not deleted this way (it is
// removed outright through `actions.delete_draft`).
//
// Pure TypeScript ESM, no dependency (type:client-shared).
import { SIGNABLE_ENVELOPE_STATUSES } from './envelope-lifecycle.js';
import { isPartyDeletable } from './locked-rules.js';

export const ENVELOPE_DELETE_COPY = {
  delete_title: 'Delete this envelope?',
  delete_body:
    'It moves to Deleted and is hidden for your organization only. Recipients keep their copies. You can restore it until it is purged.',
  delete_confirm: 'Delete',
  deleted: 'Moved to Deleted',
  restore_title: 'Restore this envelope?',
  restore_body: 'It moves back to your envelopes.',
  restore_confirm: 'Restore',
  restored: 'Envelope restored',
  /** Why an open (waiting) envelope offers no Delete. */
  delete_when_finished: 'Finish or void this envelope before deleting it.',
  deleted_help:
    'Envelopes you deleted are hidden only for your organization. Recipients keep their copies. Restore an envelope to move it back.',
  deleted_empty: 'Nothing in Deleted',
} as const;

export type EnvelopeDeleteCopyKey = keyof typeof ENVELOPE_DELETE_COPY;

/** The sender routes behind the copy (POST, empty body). */
export function envelopeDeleteRoute(envelopeId: string): string {
  return `/v1/sign/sender/envelopes/${encodeURIComponent(envelopeId)}/delete`;
}

export function envelopeRestoreRoute(envelopeId: string): string {
  return `/v1/sign/sender/envelopes/${encodeURIComponent(envelopeId)}/restore`;
}

// WEB-DELETED-1 Amendment A2 (LOCKED; UAT DEL-05) — WHY Delete is not offered, so every UI says
// it instead of hiding the action. Wording only: the server's `actions.delete` stays the decision.
//   managed_by_app — sent by another Aramo application (source_application not 'aramo-sign') in a
//                    finished state: that application manages it (server: managed_by_source_application)
//   finish_first   — still open (and voidable): finish or void it first (UAT DEL-09)

export type DeleteBlockReason = 'managed_by_app' | 'finish_first';

/** The Sign application's own key (SignatureEnvelope.source_application). */
export const SIGN_SOURCE_APPLICATION = 'aramo-sign';

export function deleteBlockReason(
  envelope: { readonly status: string; readonly source_application?: string | null },
  actions: { readonly delete: boolean; readonly void: boolean },
): DeleteBlockReason | null {
  if (actions.delete) return null;
  const app = envelope.source_application;
  if (app != null && app !== '' && app !== SIGN_SOURCE_APPLICATION && isPartyDeletable(envelope.status)) return 'managed_by_app';
  if (SIGNABLE_ENVELOPE_STATUSES.includes(envelope.status) && actions.void) return 'finish_first';
  return null;
}

export function deleteBlockMessage(reason: DeleteBlockReason, sourceApplication?: string | null): string {
  if (reason === 'finish_first') return ENVELOPE_DELETE_COPY.delete_when_finished;
  return sourceApplication === 'aramo-ats'
    ? 'Sent from Aramo ATS. Delete it in Aramo ATS.'
    : 'This envelope is managed by the application that sent it. Delete it there.';
}
