// COMMERCE-OWNER-1 (LOCKED bddec0fe) S4a — the one Aramo Sign origin, for the billing return URLs and the
// renewal-notice link now built in commerce-service. Resolution mirrors libs/sign signBaseUrl (inlined, as
// org-service's sign-signup and libs/identity's delegation token do: commerce-service may not import the
// scope:boundary Sign library).
//
//   ARAMO_SIGN_BASE_URL        the setting (e.g. https://sign.aramo.ai)
//   SIGN_WEB_BASE_URL          honoured as a fallback
//   SIGN_SENDER_WEB_BASE_URL   honoured as a last fallback
export function signBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const key of ['ARAMO_SIGN_BASE_URL', 'SIGN_WEB_BASE_URL', 'SIGN_SENDER_WEB_BASE_URL']) {
    const v = env[key]?.trim();
    if (v !== undefined && v !== '') return v.replace(/\/+$/, '');
  }
  return null;
}

/** The production default where a link is always needed (billing return URLs). */
export const DEFAULT_SIGN_BASE_URL = 'https://sign.aramo.ai';
