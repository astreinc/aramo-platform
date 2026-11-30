// WEB-DELETED-1 (Aramo-Sign-Web-Deleted-Groups-1-Directive-v1_0-LOCKED) WD-3 — the ONE wording of
// the Deleted page's two groups, on web and in the app (APP-DELETED-1 AD-2):
//   Sent by me — envelopes the user sent and moved to Deleted (help: ENVELOPE_DELETE_COPY.deleted_help)
//   Received   — documents the user removed from their inbox; Restore returns one to the inbox
export const DELETED_GROUPS_COPY = {
  sent_heading: 'Sent by me',
  received_heading: 'Received',
  received_help: 'Envelopes you deleted from your inbox. Restore brings one back. The sender’s envelope isn’t affected.',
  /** Restore outcomes of a received item (POST /v1/sign/inbox/:id/return-to-inbox). */
  empty: 'Nothing deleted.',
  restored: 'Restored to your inbox',
  gone: 'This envelope is no longer in your Deleted list.',
  failed: 'Couldn’t restore it. Try again.',
  /** The Waiting for me link to the Deleted page (as the app's Agreements screen has). */
  link: 'Deleted',
} as const;

export type DeletedGroupsCopyKey = keyof typeof DELETED_GROUPS_COPY;
