// FINISH-LATER-1 (Aramo-Sign-Finish-Later-1-Directive-v1_0-LOCKED) FL-6 — the words for a
// recipient's "Finish later": ONE place for Sign web and the Aramo Sign app. Finish later never
// calls complete, decline or delegate (FL-2): the envelope and the recipient stay as they were,
// every field is already saved on the server as it is filled, and reopening the link (web) or the
// Needs me item (app) shows the saved values (FL-7). No date is shown (D-1: a reminder re-issues
// the link with a new date).
//
// Pure TypeScript ESM, no dependency (type:client-shared).

export const FINISH_LATER_COPY = {
  /** The action, placed before "Decline to sign". */
  action: 'Finish later',
  /** Web end screen (FL-4). */
  saved_title: 'Your progress is saved',
  saved_body: 'Nothing has been signed or sent yet. To continue, open the signing link in your email again. Fields you already filled in will be there.',
  /** App, a signed-in Needs me item (FL-5). */
  app_saved_inbox: 'Your progress is saved. It’s still in Needs me.',
  /** App, an emailed link opened in the app (FL-5). */
  app_saved_link: 'Your progress is saved. Open the link in your email again to continue.',
} as const;
