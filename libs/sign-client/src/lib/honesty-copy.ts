// P0-HONESTY-1 (LOCKED 2026-12-10) — screens say only what is true. The ONE wording for Sign web
// and the Aramo Sign app. Pure values, no dependency (type:client-shared).

/** H-1 — Settings → Security: what every recipient gets, and what can be added per recipient. */
export function recipientVerificationCopy(linkValidDays: number): { readonly link: string; readonly options: string } {
  return {
    link: `Every recipient gets a secure link that stays valid for ${linkValidDays} days.`,
    options: 'When you add a recipient you can also require an access code, a code sent to their email, a code sent by text (where available) or an ID check.',
  };
}

/** H-2 — Settings → Notifications: what is emailed today. */
export const NOTIFICATIONS_EMAIL_COPY = 'We email you when someone signs, declines or completes your envelopes, and when a document needs your signature.';

/** H-2 — shown on the web only while push really works (H-5). */
export const NOTIFICATIONS_PUSH_IN_APP_COPY = 'Push notification settings are in the Aramo Sign app.';

/** H-5 (UAT Ap-507) — the app's push section while push does not reach this phone. */
export const PUSH_UNAVAILABLE_COPY = 'Push notifications aren’t available yet. You’ll still get emails.';

/** H-3 (UAT ADM-07) — Settings → Audit. */
export const AUDIT_COPY = {
  tab: 'Audit',
  activity: 'Envelope activity: every envelope keeps its own tamper-evident history.',
  activityLink: 'See all activity',
  org: 'Organization audit: changes to members, roles, domains and settings are recorded in your organization’s audit.',
  orgLink: 'Open organization audit',
} as const;

/** H-6 — Privacy requests: how the reply comes. */
export const PRIVACY_REPLY_COPY = 'The Aramo privacy team replies by email from privacy@aramo.ai.';

/** H-6 — where to check (the app; the web page already links /delete-account itself). */
export const PRIVACY_STATUS_COPY = 'You can check the status here or at sign.aramo.ai/delete-account.';
