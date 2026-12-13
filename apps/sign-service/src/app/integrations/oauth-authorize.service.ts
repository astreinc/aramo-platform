import { Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { SignIntegrationRepository, SignUserGrantRepository, type SignApplicationRow, type SignCredentialRow, type InstallationFull } from '@aramo/sign';

import { SenderContextService } from '../sender/sender-context.service.js';

import { SIGN_AUTHORIZATION_CODE_TTL_SECONDS, digest, isCodeChallenge, newAuthorizationCode } from './credentials.js';
import { effectiveAuthority } from './effective-authority.js';
import { SIGN_API_FEATURE, SignPublicApiGate } from './public-api.gate.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-2 — the OAuth 2.0 authorization
// endpoint (authorization code + PKCE S256, RFC 6749 §4.1, RFC 7636), served for the consent
// page of the Sign web app. The signed-in user's Aramo session is the authentication; the
// page shows what `describe` returns and posts the decision to `decide`.
//
// Every rule is re-checked on `decide` (the page is never trusted):
//   - the client exists and is ACTIVE; its application is ACTIVE and allows USER mode;
//   - redirect_uri matches a registered URI exactly (a PUBLIC client may also use a
//     registered http loopback URI on any port — RFC 8252 §7.3);
//   - code_challenge_method is S256;
//   - the organization is a BUSINESS account (Personal: Phase 2 decides — R-2.8);
//   - the organization has an ACTIVE installation of the application (R-2.6); a private
//     application belongs to one organization;
//   - a third-party application is activated and in the organization's plan (R-7, R-9);
//   - the scopes = requested ∩ the user's own Sign authority ∩ the installation's grants.
// Refusals before the redirect URI is proven are shown on the page, never redirected.

export interface AuthorizeParams {
  response_type?: unknown;
  client_id?: unknown;
  redirect_uri?: unknown;
  scope?: unknown;
  state?: unknown;
  code_challenge?: unknown;
  code_challenge_method?: unknown;
}

export interface AuthorizeDescription {
  application: { name: string; publisher: string | null; description: string | null; kind: string };
  organization: { name: string };
  scopes: string[];
}

type Checked = {
  cred: SignCredentialRow & { application: SignApplicationRow };
  installation: InstallationFull;
  redirect_uri: string;
  state: string | null;
  code_challenge: string;
  scopes: string[];
  organization: string;
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function refuse(reason: string, requestId: string, status = 400): AramoError {
  const code = status === 403 ? 'INSUFFICIENT_PERMISSIONS' : 'VALIDATION_ERROR';
  return new AramoError(code, 'This authorization request cannot be completed', status, { requestId, details: { reason } });
}

/** Exact match, or (PUBLIC clients) a registered http loopback URI with any port. */
export function redirectUriAllowed(presented: string, registered: readonly string[], publicClient: boolean): boolean {
  if (registered.includes(presented)) return true;
  if (!publicClient) return false;
  let p: URL;
  try {
    p = new URL(presented);
  } catch {
    return false;
  }
  if (p.protocol !== 'http:' || !LOOPBACK_HOSTS.has(p.hostname) || p.hash !== '') return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return u.protocol === 'http:' && u.hostname === p.hostname && u.pathname === p.pathname && u.search === p.search;
    } catch {
      return false;
    }
  });
}

function withParams(uri: string, params: Record<string, string | null>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
  return u.toString();
}

@Injectable()
export class SignOAuthAuthorizeService {
  private readonly log = new Logger(SignOAuthAuthorizeService.name);

  constructor(
    private readonly integrations: SignIntegrationRepository,
    private readonly grants: SignUserGrantRepository,
    private readonly ctx: SenderContextService,
    private readonly gate: SignPublicApiGate,
  ) {}

  async describe(auth: AuthContextType, params: AuthorizeParams, requestId: string): Promise<AuthorizeDescription> {
    const c = await this.check(auth, params, requestId);
    return {
      application: { name: c.cred.application.name, publisher: c.cred.application.publisher, description: c.cred.application.description, kind: c.cred.application.kind },
      organization: { name: c.organization },
      scopes: c.scopes,
    };
  }

  /** Allow → a single-use code; Cancel → access_denied. Both return where the browser goes next. */
  async decide(auth: AuthContextType, params: AuthorizeParams & { decision?: unknown }, requestId: string): Promise<{ redirect_to: string }> {
    const c = await this.check(auth, params, requestId);
    if (params.decision !== 'allow') {
      this.log.log(`authorization denied tenant=${auth.tenant_id} user=${auth.sub} client=${c.cred.client_id} request=${requestId}`);
      return { redirect_to: withParams(c.redirect_uri, { error: 'access_denied', state: c.state }) };
    }
    const grant = await this.grants.upsertGrant({
      tenant_id: auth.tenant_id,
      user_id: auth.sub,
      application_id: c.cred.application_id,
      installation_id: c.installation.id,
      scopes: c.scopes,
    });
    const code = newAuthorizationCode();
    await this.grants.createCode({
      code_hash: digest(code),
      grant_id: grant.id,
      credential_id: c.cred.id,
      redirect_uri: c.redirect_uri,
      code_challenge: c.code_challenge,
      scopes: c.scopes,
      expires_at: new Date(Date.now() + SIGN_AUTHORIZATION_CODE_TTL_SECONDS * 1000),
    });
    this.log.log(`authorization granted tenant=${auth.tenant_id} user=${auth.sub} client=${c.cred.client_id} app=${c.cred.application.key} grant=${grant.id} scopes=${c.scopes.join(',')} request=${requestId}`);
    return { redirect_to: withParams(c.redirect_uri, { code, state: c.state }) };
  }

  private async check(auth: AuthContextType, params: AuthorizeParams, requestId: string): Promise<Checked> {
    if (params.response_type !== 'code') throw refuse('invalid_request', requestId);
    const client_id = typeof params.client_id === 'string' && params.client_id.length <= 200 ? params.client_id : null;
    if (client_id === null) throw refuse('invalid_client', requestId);
    const cred = await this.grants.findCredentialWithApplication(client_id);
    if (cred === null || cred.status !== 'ACTIVE' || (cred.expires_at !== null && cred.expires_at <= new Date()) || cred.application.status !== 'ACTIVE') {
      throw refuse('invalid_client', requestId);
    }
    const app = cred.application;
    if (!app.modes.includes('USER')) throw refuse('invalid_client', requestId);
    const redirect_uri = typeof params.redirect_uri === 'string' && params.redirect_uri.length <= 2048 ? params.redirect_uri : null;
    if (redirect_uri === null || !redirectUriAllowed(redirect_uri, app.redirect_uris, cred.client_type === 'PUBLIC')) {
      throw refuse('invalid_redirect_uri', requestId);
    }
    const state = params.state === undefined ? null : typeof params.state === 'string' && params.state.length <= 1024 ? params.state : undefined;
    if (state === undefined) throw refuse('invalid_request', requestId);
    if (params.code_challenge_method !== 'S256' || !isCodeChallenge(params.code_challenge)) throw refuse('invalid_request', requestId);
    if (params.scope !== undefined && (typeof params.scope !== 'string' || params.scope.length > 1000)) throw refuse('invalid_scope', requestId);
    const requested = typeof params.scope === 'string' && params.scope.trim() !== '' ? params.scope.trim().split(/\s+/) : undefined;

    const tenant = await this.ctx.tenantOf(auth.tenant_id, requestId);
    if (tenant.kind !== 'BUSINESS') throw refuse('personal_account', requestId, 403);
    if (app.owner_tenant_id !== null && app.owner_tenant_id !== auth.tenant_id) throw refuse('invalid_client', requestId);

    const installation =
      cred.installation_id !== null
        ? await this.integrations.findInstallationById(cred.installation_id)
        : await this.integrations.findInstallation(auth.tenant_id, app.id).then((i) => (i === null ? null : this.integrations.findInstallationById(i.id)));
    if (installation === null || installation.tenant_id !== auth.tenant_id || installation.status !== 'ACTIVE') {
      throw refuse('installation_required', requestId, 403);
    }
    await this.gate.assertThirdParty(app.kind, auth.tenant_id, SIGN_API_FEATURE, requestId);

    const authority = effectiveAuthority({
      mode: 'USER',
      application: app,
      installation,
      ...(requested !== undefined ? { requested } : {}),
      user_sign_scopes: auth.scopes,
      user_platform_scopes: [],
    });
    if (!authority.ok) throw refuse(authority.reason, requestId, 403);
    return { cred, installation, redirect_uri, state, code_challenge: params.code_challenge, scopes: authority.scopes, organization: tenant.name };
  }
}
