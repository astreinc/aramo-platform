// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-6 — the ONE module of words for
// the organization Microsoft 365 panel (Org Home → Microsoft 365 and Sign Settings → Integrations
// render the same MicrosoftConnectionPanel, so they read the same words).
//
// S-12: "Sites" already means offices in Org Home. This panel always says "SharePoint site(s)",
// never a bare "site(s)" (microsoft-words.spec.ts holds every string to that rule).

import type { OrgMicrosoftConnectionStatusV1 } from '@aramo/org-connections';

/** The connection state the panel shows: the server's status, or NONE when there is no row. */
export type MicrosoftPanelState = OrgMicrosoftConnectionStatusV1 | 'NONE';

export const MICROSOFT_WORDS = {
  title: 'Microsoft 365',
  intro: 'Connect your organization’s Microsoft 365 so Aramo apps can use the SharePoint sites you choose.',
  loading: 'Checking Microsoft 365…',
  load_failed: 'We couldn’t read the Microsoft 365 connection.',
  retry: 'Try again',
  generic_error: 'Something went wrong. Try again.',

  // R-8 — ORG_MICROSOFT_ENABLED unset.
  not_available_title: 'Not available yet',
  not_available_text: 'Connecting Microsoft 365 isn’t available for your organization yet.',

  // R-6 — viewers without tenant:admin:integrations.
  read_only: 'Only your organization’s owners and admins can change this. Ask your organization’s admin.',

  status_label: 'Status',
  status: {
    NONE: 'Not connected',
    PENDING: 'Waiting for Microsoft approval',
    CONNECTED: 'Connected',
    REVOKED: 'Disconnected',
  } satisfies Record<MicrosoftPanelState, string>,
  ms_tenant: (id: string) => `Microsoft tenant ${id}`,

  connect: 'Connect Microsoft 365',
  connect_help: 'You sign in to Microsoft as an administrator who can approve apps for your organization.',
  connect_again: 'Connect again',

  disconnect: 'Disconnect',
  disconnect_confirm_title: 'Disconnect Microsoft 365?',
  disconnect_confirm_text: 'Aramo apps stop using your SharePoint sites at once.',
  disconnect_confirm: 'Disconnect',
  disconnected_title: 'Disconnected in Aramo',
  disconnected_text: 'One step is left in Microsoft. Aramo can’t remove its approval there for you:',

  cancel: 'Cancel',
  done: 'Done',
  on: 'On',
  off: 'Off',

  products_title: 'Which Aramo apps may use it',
  product_sign: 'Aramo Sign',
  product_sign_help: 'Files signed documents in a SharePoint site and lets people add documents from one.',
  product_ats: 'Aramo ATS',
  coming_later: 'Coming later',

  sites_title: 'SharePoint sites',
  sites_help: 'Aramo can use only the SharePoint sites you add here, nothing else in your Microsoft 365.',
  sites_empty: 'No SharePoint sites yet.',
  sites_need_connection: 'Connect Microsoft 365 first, then add SharePoint sites.',
  site_url_label: 'SharePoint site address',
  site_url_placeholder: 'https://contoso.sharepoint.com/sites/contracts',
  add_site: 'Add SharePoint site',
  add_site_help: 'Next you sign in to Microsoft once to give Aramo access to this SharePoint site only.',
  site_state: {
    granted: 'Access granted',
    waiting: 'Waiting for sign-in',
    removed: 'Access removed',
  },
  finish_sign_in: 'Sign in to Microsoft',
  remove_site: 'Remove',
  remove_site_label: (name: string) => `Remove the SharePoint site ${name}`,
  remove_site_confirm_title: (name: string) => `Remove the SharePoint site ${name}?`,
  remove_site_confirm_text:
    'Aramo apps stop using this SharePoint site at once. Then sign in to Microsoft once to remove the access there too.',
  remove_site_confirm: 'Remove',
  site_removed_title: (name: string) => `The SharePoint site ${name} is removed in Aramo`,
  site_removed_sign_in: 'Sign in to Microsoft to remove the access there too.',
  site_removed_manual: 'If you skip the sign-in, remove the access yourself in Microsoft:',

  // The one-time notice after Microsoft sends the admin back (MICROSOFT_RETURN_PARAM).
  returned: {
    connected: 'Microsoft 365 is connected.',
    site_granted: 'Aramo now has access to the SharePoint site.',
    site_removed: 'The SharePoint site access is removed in Microsoft too.',
    cancelled: 'The Microsoft sign-in was cancelled. Nothing changed.',
    error: 'Microsoft didn’t finish the step. Nothing changed.',
  } satisfies Record<MicrosoftReturnOutcome, string>,
  reasons: {
    consent_denied: 'The Microsoft administrator didn’t approve Aramo.',
    state_invalid: 'That sign-in link is no longer valid. Start again from this page.',
    state_expired: 'That sign-in link expired. Start again from this page.',
    tenant_mismatch: 'Your organization is already connected to a different Microsoft tenant. Disconnect it first.',
    not_business: 'Microsoft 365 can be connected only by a Business organization.',
    not_available: 'Connecting Microsoft 365 isn’t available for your organization yet.',
    not_connected: 'Connect Microsoft 365 first.',
    site_not_found: 'We couldn’t find that SharePoint site. Check the address.',
    site_not_in_tenant: 'That SharePoint site belongs to a different Microsoft tenant.',
    grant_failed: 'Microsoft didn’t give Aramo access to the SharePoint site.',
    ms_tenant_already_connected: 'That Microsoft tenant is already connected to another Aramo organization. One Microsoft tenant can connect to one organization.',
  } as Readonly<Record<string, string>>,
} as const;

// ── The return contract (callback → panel) ─────────────────────────────────────────────────────
//
// After Microsoft, org-service's fixed callback (ORG_MICROSOFT_CALLBACK_PATH) redirects the admin
// back to the panel page they started from, adding ONE query parameter (and a reason on failure):
//
//   ?microsoft=connected | site_granted | site_removed | cancelled | error [&reason=<code>]
//
// The panel shows the matching one-time notice, removes the parameters from the address, and then
// reads the truth with GET /v1/org/microsoft (status) — it never trusts the parameters for state.

export const MICROSOFT_RETURN_PARAM = 'microsoft';
export const MICROSOFT_RETURN_REASON_PARAM = 'reason';
export const MICROSOFT_RETURN_OUTCOMES = ['connected', 'site_granted', 'site_removed', 'cancelled', 'error'] as const;
export type MicrosoftReturnOutcome = (typeof MICROSOFT_RETURN_OUTCOMES)[number];

/** The two pages that host the panel (path on their own host) — where the callback sends people back. */
export const MICROSOFT_PANEL_RETURN_PATHS = {
  /** Org Home on the organization's Aramo address (tenant host). */
  org_home: '/org/microsoft',
  /** Sign Settings → Integrations on sign.aramo.ai (Business workspace). */
  sign_settings: '/sign/settings/integrations',
} as const;

export interface MicrosoftReturn {
  readonly outcome: MicrosoftReturnOutcome;
  readonly reason: string | null;
}

/** Parse the return parameters from a location search string, or null when absent/unknown. */
export function microsoftReturnOf(search: string): MicrosoftReturn | null {
  const p = new URLSearchParams(search);
  const raw = p.get(MICROSOFT_RETURN_PARAM);
  if (raw === null || !(MICROSOFT_RETURN_OUTCOMES as readonly string[]).includes(raw)) return null;
  const reason = p.get(MICROSOFT_RETURN_REASON_PARAM);
  return { outcome: raw as MicrosoftReturnOutcome, reason: reason !== null && reason !== '' ? reason : null };
}

/** The search string without the return parameters ('' or '?…'). */
export function withoutMicrosoftReturn(search: string): string {
  const p = new URLSearchParams(search);
  p.delete(MICROSOFT_RETURN_PARAM);
  p.delete(MICROSOFT_RETURN_REASON_PARAM);
  const rest = p.toString();
  return rest === '' ? '' : `?${rest}`;
}

/** The words for a refusal / return reason code, or null when the code is unknown. */
export function microsoftReasonText(reason: string | null | undefined): string | null {
  if (reason === null || reason === undefined) return null;
  return Object.prototype.hasOwnProperty.call(MICROSOFT_WORDS.reasons, reason) ? (MICROSOFT_WORDS.reasons[reason] ?? null) : null;
}

/** The one-time notice for a return: the reason's words when known, otherwise the outcome's. */
export function microsoftReturnNotice(r: MicrosoftReturn): { readonly ok: boolean; readonly text: string } {
  const ok = r.outcome === 'connected' || r.outcome === 'site_granted' || r.outcome === 'site_removed';
  if (ok) return { ok, text: MICROSOFT_WORDS.returned[r.outcome] };
  return { ok, text: microsoftReasonText(r.reason) ?? MICROSOFT_WORDS.returned[r.outcome] };
}
