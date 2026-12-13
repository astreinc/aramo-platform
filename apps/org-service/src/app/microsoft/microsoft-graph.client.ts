import { createHash, createSign, randomUUID } from 'node:crypto';

import { Inject, Injectable, Logger } from '@nestjs/common';

import {
  ORG_MICROSOFT_APP_CREDENTIAL_SOURCE,
  type OrgMicrosoftAppCredentialSource,
} from './microsoft-app-credential.source.js';
import { orgMicrosoftConfigFromEnv } from './microsoft-config.js';
import { ORG_MICROSOFT_FETCH, type OrgMicrosoftFetch } from './microsoft-http.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-3 / R-4 / R-5 — org-service's Graph
// client for the product-neutral "Aramo" app. It is the ONLY Microsoft client-credentials code:
//   - app-only tokens: client credentials with a CERTIFICATE (RS256 JWT client assertion, x5t),
//     scope https://graph.microsoft.com/.default (= the consented Sites.Selected);
//   - the admin consent URL (R-3, exactly the directive's form);
//   - the one-time delegated sign-in (PKCE, Sites.FullControl.All) that makes or removes a per-site
//     grant. The delegated token is returned to the caller, used for that grant and dropped: this
//     class never stores or logs a token, a code or a verifier (errors carry only HTTP status).
// All HTTP goes through the injectable fetch (tests mock it).

export const MICROSOFT_LOGIN_BASE = 'https://login.microsoftonline.com';
export const MICROSOFT_GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
export const GRAPH_SITES_SELECTED_SCOPE = 'https://graph.microsoft.com/Sites.Selected';
export const GRAPH_DEFAULT_SCOPE = 'https://graph.microsoft.com/.default';
export const GRAPH_SITES_FULL_CONTROL_SCOPE = 'https://graph.microsoft.com/Sites.FullControl.All';
const TIMEOUT_MS = 10_000;
const ASSERTION_LIFETIME_SEC = 600;

/** A Graph / login failure. `status` is the HTTP status (0 = network). Never carries a token. */
export class OrgMicrosoftGraphError extends Error {
  constructor(readonly operation: string, readonly status: number) {
    super(`microsoft ${operation} failed (${status})`);
  }
}

export interface OrgMicrosoftResolvedSite {
  site_id: string;
  site_url: string;
  display_name: string;
}

function b64urlJson(v: unknown): string {
  return Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
}

/** The `tid` claim of a Microsoft access token (payload decode only; the token came straight from
 *  Microsoft's token endpoint over TLS). null when it is not a readable JWT. */
export function tokenTenantId(accessToken: string): string | null {
  const parts = accessToken.split('.');
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
    return typeof payload['tid'] === 'string' ? payload['tid'] : null;
  } catch {
    return null;
  }
}

/** S256 PKCE challenge of a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

@Injectable()
export class OrgMicrosoftGraphClient {
  private readonly logger = new Logger(OrgMicrosoftGraphClient.name);

  constructor(
    @Inject(ORG_MICROSOFT_FETCH) private readonly fetchFn: OrgMicrosoftFetch,
    @Inject(ORG_MICROSOFT_APP_CREDENTIAL_SOURCE) private readonly credentials: OrgMicrosoftAppCredentialSource,
  ) {}

  // ── URLs the browser opens ──

  /** R-3 — exactly `…/organizations/v2.0/adminconsent?client_id=…&scope=https://graph.microsoft.com/Sites.Selected&redirect_uri=…&state=…`. */
  adminConsentUrl(state: string): string {
    const c = orgMicrosoftConfigFromEnv();
    return (
      `${MICROSOFT_LOGIN_BASE}/organizations/v2.0/adminconsent` +
      `?client_id=${encodeURIComponent(c.clientId)}` +
      `&scope=${GRAPH_SITES_SELECTED_SCOPE}` +
      `&redirect_uri=${c.callbackUrl}` +
      `&state=${encodeURIComponent(state)}`
    );
  }

  /** R-3 — the admin's one-time delegated sign-in (authorization code + PKCE S256) in THEIR tenant. */
  delegatedSignInUrl(msTenantId: string, state: string, codeChallenge: string): string {
    const c = orgMicrosoftConfigFromEnv();
    const q = new URLSearchParams({
      client_id: c.clientId,
      response_type: 'code',
      redirect_uri: c.callbackUrl,
      response_mode: 'query',
      scope: GRAPH_SITES_FULL_CONTROL_SCOPE,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return `${MICROSOFT_LOGIN_BASE}/${encodeURIComponent(msTenantId)}/oauth2/v2.0/authorize?${q.toString()}`;
  }

  // ── Tokens ──

  /** R-4 / R-5 — an app-only Graph token for one Microsoft tenant (client credentials + certificate). */
  async appToken(msTenantId: string): Promise<{ access_token: string; expires_in: number }> {
    const tokenUrl = this.tokenUrl(msTenantId);
    const form = new URLSearchParams({
      client_id: orgMicrosoftConfigFromEnv().clientId,
      grant_type: 'client_credentials',
      scope: GRAPH_DEFAULT_SCOPE,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: await this.clientAssertion(tokenUrl),
    });
    const body = await this.call('app_token', tokenUrl, 'POST', { 'content-type': 'application/x-www-form-urlencoded' }, form.toString());
    return this.readToken('app_token', body);
  }

  /** R-3 — redeem the admin's delegated code (PKCE + certificate assertion). The caller uses the
   *  token for ONE grant and drops it; it is never stored or logged. */
  async redeemDelegatedCode(msTenantId: string, code: string, codeVerifier: string): Promise<{ access_token: string; tid: string | null }> {
    const c = orgMicrosoftConfigFromEnv();
    const tokenUrl = this.tokenUrl(msTenantId);
    const form = new URLSearchParams({
      client_id: c.clientId,
      grant_type: 'authorization_code',
      code,
      redirect_uri: c.callbackUrl,
      code_verifier: codeVerifier,
      scope: GRAPH_SITES_FULL_CONTROL_SCOPE,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: await this.clientAssertion(tokenUrl),
    });
    const body = await this.call('delegated_token', tokenUrl, 'POST', { 'content-type': 'application/x-www-form-urlencoded' }, form.toString());
    const { access_token } = this.readToken('delegated_token', body);
    return { access_token, tid: tokenTenantId(access_token) };
  }

  // ── Graph (with a delegated token) ──

  /** R-3 step 1 — GET /sites/{host}:/{path}. */
  async resolveSite(accessToken: string, host: string, path: string): Promise<OrgMicrosoftResolvedSite> {
    const p = path === '' || path === '/' ? '' : `:${path.split('/').map((s) => encodeURIComponent(s)).join('/')}`;
    const url = `${MICROSOFT_GRAPH_BASE}/sites/${encodeURIComponent(host)}${p}`;
    const body = (await this.call('resolve_site', url, 'GET', this.bearer(accessToken))) as Record<string, unknown>;
    const id = body['id'];
    if (typeof id !== 'string' || id.length === 0) throw new OrgMicrosoftGraphError('resolve_site', 502);
    const webUrl = typeof body['webUrl'] === 'string' ? body['webUrl'] : `https://${host}${path}`;
    const name = typeof body['displayName'] === 'string' && body['displayName'].length > 0 ? body['displayName'] : webUrl;
    return { site_id: id, site_url: webUrl, display_name: name };
  }

  /** R-3 step 3 — POST /sites/{id}/permissions: role write for the "Aramo" app. Returns the permission id. */
  async grantSite(accessToken: string, siteId: string): Promise<string | null> {
    const c = orgMicrosoftConfigFromEnv();
    const body = (await this.call(
      'grant_site',
      `${MICROSOFT_GRAPH_BASE}/sites/${encodeURIComponent(siteId)}/permissions`,
      'POST',
      { ...this.bearer(accessToken), 'content-type': 'application/json' },
      JSON.stringify({ roles: ['write'], grantedToIdentities: [{ application: { id: c.clientId, displayName: 'Aramo' } }] }),
    )) as Record<string, unknown>;
    return typeof body['id'] === 'string' ? body['id'] : null;
  }

  /** R-3 remove — finds the "Aramo" app's permission on the site (when its id is not known) and deletes it.
   *  true = removed or already absent. */
  async removeSiteGrant(accessToken: string, siteId: string, permissionId: string | null): Promise<boolean> {
    const base = `${MICROSOFT_GRAPH_BASE}/sites/${encodeURIComponent(siteId)}/permissions`;
    let id = permissionId;
    if (id === null) {
      const list = (await this.call('list_site_permissions', base, 'GET', this.bearer(accessToken))) as Record<string, unknown>;
      const clientId = orgMicrosoftConfigFromEnv().clientId;
      const values = Array.isArray(list['value']) ? (list['value'] as Array<Record<string, unknown>>) : [];
      const mine = values.find((v) => {
        const ids = [...(Array.isArray(v['grantedToIdentitiesV2']) ? v['grantedToIdentitiesV2'] : []), ...(Array.isArray(v['grantedToIdentities']) ? v['grantedToIdentities'] : [])] as Array<Record<string, unknown>>;
        return ids.some((g) => (g['application'] as Record<string, unknown> | undefined)?.['id'] === clientId);
      });
      if (mine === undefined || typeof mine['id'] !== 'string') return true; // nothing to remove
      id = mine['id'];
    }
    try {
      await this.call('remove_site_grant', `${base}/${encodeURIComponent(id)}`, 'DELETE', this.bearer(accessToken));
    } catch (e) {
      if (e instanceof OrgMicrosoftGraphError && e.status === 404) return true;
      throw e;
    }
    return true;
  }

  // ── internals ──

  private tokenUrl(msTenantId: string): string {
    return `${MICROSOFT_LOGIN_BASE}/${encodeURIComponent(msTenantId)}/oauth2/v2.0/token`;
  }

  private bearer(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, accept: 'application/json' };
  }

  /** RS256 client assertion signed with the certificate's private key (x5t header). */
  async clientAssertion(audience: string): Promise<string> {
    const cred = await this.credentials.get();
    const clientId = orgMicrosoftConfigFromEnv().clientId;
    const now = Math.floor(Date.now() / 1000);
    const head = b64urlJson({ alg: 'RS256', typ: 'JWT', x5t: cred.x5t });
    const claims = b64urlJson({ aud: audience, iss: clientId, sub: clientId, jti: randomUUID(), nbf: now, iat: now, exp: now + ASSERTION_LIFETIME_SEC });
    const signature = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(cred.private_key_pem).toString('base64url');
    return `${head}.${claims}.${signature}`;
  }

  private readToken(operation: string, body: unknown): { access_token: string; expires_in: number } {
    const o = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const token = o['access_token'];
    const exp = typeof o['expires_in'] === 'number' ? o['expires_in'] : Number(o['expires_in']);
    if (typeof token !== 'string' || token.length === 0 || !Number.isFinite(exp) || exp <= 0) throw new OrgMicrosoftGraphError(operation, 502);
    return { access_token: token, expires_in: exp };
  }

  private async call(operation: string, url: string, method: string, headers: Record<string, string>, body?: string): Promise<unknown> {
    let res;
    try {
      res = await this.fetchFn(url, { method, headers, ...(body === undefined ? {} : { body }), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      this.logger.warn(`microsoft ${operation}: network error`);
      throw new OrgMicrosoftGraphError(operation, 0);
    }
    if (!res.ok) {
      this.logger.warn(`microsoft ${operation}: HTTP ${res.status}`);
      throw new OrgMicrosoftGraphError(operation, res.status);
    }
    if (res.status === 204) return {};
    try {
      return await res.json();
    } catch {
      return {};
    }
  }
}
