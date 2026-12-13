// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-2 and R-11 — the words of the consent
// screen and of Connected apps, in ONE place for the web and the app. The server decides who
// may authorize what; this module only says it.

/** What each Sign permission lets an application do, in plain words (consent screen, Connected apps). */
export const SIGN_SCOPE_WORDS: Readonly<Record<string, string>> = {
  'sign:envelope:read': 'See your agreements and their status',
  'sign:envelope:read:all': 'See every agreement in your organization',
  'sign:envelope:create': 'Create draft agreements from documents and templates',
  'sign:envelope:send': 'Send, remind and void agreements',
  'sign:envelope:manage:all': 'Manage every agreement in your organization',
  'sign:contact:read': 'See your contacts',
  'sign:report:read': 'See reports',
  'sign:member:manage': 'Manage members and their Sign roles',
  'sign:settings:manage': 'Change organization Sign settings',
  'sign:billing:manage': 'Manage billing',
  'sign:integration:manage': 'Manage connected applications and webhooks',
};

/** One line per permission, in a stable order; an unknown permission is shown by its name. */
export function scopeLines(scopes: readonly string[]): string[] {
  const order = Object.keys(SIGN_SCOPE_WORDS);
  return [...new Set(scopes)]
    .sort((a, b) => (order.indexOf(a) === -1 ? 99 : order.indexOf(a)) - (order.indexOf(b) === -1 ? 99 : order.indexOf(b)))
    .map((s) => SIGN_SCOPE_WORDS[s] ?? s);
}

export const CONSENT_COPY = {
  title: (app: string) => `Allow ${app} to use Aramo Sign?`,
  publisher: (publisher: string | null) => (publisher === null || publisher === '' ? 'Publisher not verified' : `From ${publisher}`),
  intro: (org: string) => `It will act as you in ${org}. It can:`,
  never: 'It can never sign for you. Signing always stays with you.',
  allow: 'Allow',
  cancel: 'Cancel',
  revokeHint: 'You can disconnect it at any time in Settings → Connected apps.',
} as const;

/** The message the consent page shows when the server refuses the request (by reason code). */
export function consentRefusalMessage(reason: string | undefined): string {
  switch (reason) {
    case 'installation_required':
      return 'Ask your organization’s Aramo Sign admin to add this app first.';
    case 'personal_account':
      return 'Connected apps are available to organization accounts.';
    case 'public_api_not_enabled':
      return 'Aramo Sign is not open to other applications yet.';
    case 'plan_feature_not_included':
      return 'Your organization’s Aramo Sign plan does not include connected apps.';
    case 'no_authority':
    case 'scope_not_granted':
      return 'Your Aramo Sign role does not allow what this app asks for.';
    case 'invalid_redirect_uri':
    case 'invalid_client':
    case 'invalid_request':
    case 'invalid_scope':
      return 'This sign-in link is not valid. Go back to the app and try again.';
    default:
      return 'This app can’t be connected right now. Try again later.';
  }
}

export const CONNECTED_APPS_COPY = {
  title: 'Connected apps',
  intro: 'Apps you allowed to use Aramo Sign as you.',
  empty: 'You haven’t connected any apps.',
  disconnect: 'Disconnect',
  confirm: (app: string) => `Disconnect ${app}? It will stop working with your Aramo Sign account right away.`,
  disconnected: (app: string) => `${app} is disconnected.`,
} as const;

export interface ConnectedAppView {
  id: string;
  application: { name: string; publisher: string | null };
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
}

/** "Connected 3 Dec 2026 · Last used 12 Dec 2026" — dates as the viewer's locale shows them. */
export function connectedAppMeta(app: Pick<ConnectedAppView, 'created_at' | 'last_used_at'>, locale?: string): string {
  const d = (iso: string) => new Date(iso).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' });
  const parts = [`Connected ${d(app.created_at)}`];
  if (app.last_used_at !== null) parts.push(`Last used ${d(app.last_used_at)}`);
  return parts.join(' · ');
}
