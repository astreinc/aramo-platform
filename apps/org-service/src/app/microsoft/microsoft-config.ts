import { ORG_MICROSOFT_CALLBACK_PATH, ORG_MICROSOFT_ENABLED_ENV } from '@aramo/org-connections';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-3 / R-5 / R-8 — the organization
// Microsoft 365 connection's configuration, read from env once per use (no module-load work).
//
//   ORG_MICROSOFT_ENABLED=1          the switch (R-8). Unset ⇒ status says available:false and every
//                                    write and the token endpoint are refused (503).
//   ORG_MICROSOFT_CLIENT_ID          the "Aramo" Entra app's client id (P3-2). Not a secret.
//   ORG_MICROSOFT_PUBLIC_BASE_URL    the Sign host that carries the ONE fixed callback; default
//                                    https://sign.aramo.ai (R-3). Non-prod points it elsewhere. Its
//                                    parent domain is the organization-address root (sign.aramo.ai →
//                                    aramo.ai) used to validate the Org Home return host.
//   ARAMO_ENV                        names the Secrets Manager id aramo/<env>/org/microsoft-app (R-5).

export const ORG_MICROSOFT_CLIENT_ID_ENV = 'ORG_MICROSOFT_CLIENT_ID';
export const ORG_MICROSOFT_PUBLIC_BASE_URL_ENV = 'ORG_MICROSOFT_PUBLIC_BASE_URL';
export const DEFAULT_ORG_MICROSOFT_PUBLIC_BASE_URL = 'https://sign.aramo.ai';

/** The panel pages the callback returns to (libs/org-admin-web MICROSOFT_PANEL_RETURN_PATHS). */
export const SIGN_SETTINGS_RETURN_PATH = '/sign/settings/integrations';
export const ORG_HOME_RETURN_PATH = '/org/microsoft';

export interface OrgMicrosoftConfig {
  enabled: boolean;
  clientId: string;
  /** e.g. https://sign.aramo.ai (no trailing slash). */
  publicBaseUrl: string;
  /** e.g. sign.aramo.ai */
  signHost: string;
  /** e.g. aramo.ai — the organization Aramo addresses are <subdomain>.<rootDomain>. */
  rootDomain: string;
  /** https://sign.aramo.ai/v1/org/microsoft/callback */
  callbackUrl: string;
  /** aramo/<env>/org/microsoft-app */
  secretId: string;
}

export function orgMicrosoftConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OrgMicrosoftConfig {
  const rawBase = (env[ORG_MICROSOFT_PUBLIC_BASE_URL_ENV] ?? '').trim();
  let base = DEFAULT_ORG_MICROSOFT_PUBLIC_BASE_URL;
  if (rawBase.length > 0) {
    try {
      const u = new URL(rawBase);
      if (u.protocol === 'https:' || (u.protocol === 'http:' && u.hostname === 'localhost')) base = u.origin;
    } catch {
      // a malformed value falls back to the production default (never an attacker-chosen host)
    }
  }
  const signHost = new URL(base).hostname.toLowerCase();
  const dot = signHost.indexOf('.');
  const rootDomain = dot === -1 ? signHost : signHost.slice(dot + 1);
  return {
    enabled: env[ORG_MICROSOFT_ENABLED_ENV] === '1',
    clientId: (env[ORG_MICROSOFT_CLIENT_ID_ENV] ?? '').trim(),
    publicBaseUrl: base,
    signHost,
    rootDomain,
    callbackUrl: `${base}${ORG_MICROSOFT_CALLBACK_PATH}`,
    secretId: `aramo/${(env['ARAMO_ENV'] ?? 'local').trim() || 'local'}/org/microsoft-app`,
  };
}
