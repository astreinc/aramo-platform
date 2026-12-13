import { Injectable, Logger, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { SignIntegrationRepository, SignUserGrantRepository, signBaseUrl, type SignApplicationRow, type SignCredentialRow, type InstallationFull } from '@aramo/sign';

import { SignClientMetadataResolver } from '../mcp/client-metadata.js';
import { SenderContextService } from '../sender/sender-context.service.js';

import { MCP_APPLICATION_KEY, SIGN_API_AUDIENCE, SIGN_AUTHORIZATION_CODE_TTL_SECONDS, SIGN_MCP_AUDIENCE, digest, isCodeChallenge, mcpResourceUrl, newAuthorizationCode } from './credentials.js';
import { effectiveAuthority } from './effective-authority.js';
import { SIGN_API_FEATURE, SIGN_MCP_FEATURE, SignPublicApiGate } from './public-api.gate.js';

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
  // MCP Phase 2 (R-3) — RFC 8707: the resource the tokens are for (the MCP server, or the API).
  resource?: unknown;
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
  audience: string;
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
    // MCP Phase 2 (R-2) — Client ID Metadata Documents (allowlisted hosts only).
    @Optional() private readonly clientMetadata?: SignClientMetadataResolver,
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
    const c = await this.check(auth, params, requestId, { install: params.decision === 'allow' });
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
      audience: c.audience,
    });
    this.log.log(`authorization granted tenant=${auth.tenant_id} user=${auth.sub} client=${c.cred.client_id} app=${c.cred.application.key} grant=${grant.id} scopes=${c.scopes.join(',')} request=${requestId}`);
    return { redirect_to: withParams(c.redirect_uri, { code, state: c.state }) };
  }

  private async check(auth: AuthContextType, params: AuthorizeParams, requestId: string, opts: { install: boolean } = { install: false }): Promise<Checked> {
    if (params.response_type !== 'code') throw refuse('invalid_request', requestId);
    const client_id = typeof params.client_id === 'string' && params.client_id.length <= 200 ? params.client_id : null;
    if (client_id === null) throw refuse('invalid_client', requestId);
    await this.clientMetadata?.ensure(client_id);
    const cred = await this.grants.findCredentialWithApplication(client_id);
    if (cred === null || cred.status !== 'ACTIVE' || (cred.expires_at !== null && cred.expires_at <= new Date()) || cred.application.status !== 'ACTIVE') {
      throw refuse('invalid_client', requestId);
    }
    const app = cred.application;
    if (!app.modes.includes('USER')) throw refuse('invalid_client', requestId);
    const redirect_uri = typeof params.redirect_uri === 'string' && params.redirect_uri.length <= 2048 ? params.redirect_uri : null;
    // MCP Phase 2 (R-2) — a client's own redirect URIs count with its application's.
    const registered = [...app.redirect_uris, ...(cred.redirect_uris ?? [])];
    if (redirect_uri === null || !redirectUriAllowed(redirect_uri, registered, cred.client_type === 'PUBLIC')) {
      throw refuse('invalid_redirect_uri', requestId);
    }
    const state = params.state === undefined ? null : typeof params.state === 'string' && params.state.length <= 1024 ? params.state : undefined;
    if (state === undefined) throw refuse('invalid_request', requestId);
    if (params.code_challenge_method !== 'S256' || !isCodeChallenge(params.code_challenge)) throw refuse('invalid_request', requestId);
    if (params.scope !== undefined && (typeof params.scope !== 'string' || params.scope.length > 1000)) throw refuse('invalid_scope', requestId);
    const requested = typeof params.scope === 'string' && params.scope.trim() !== '' ? params.scope.trim().split(/\s+/) : undefined;

    // MCP Phase 2 (R-3) — RFC 8707: the MCP resource gets MCP-audience tokens; no resource = the API.
    const mcpResource = mcpResourceUrl(signBaseUrl());
    if (params.resource !== undefined && params.resource !== mcpResource) throw refuse('invalid_target', requestId);
    const audience = params.resource === mcpResource ? SIGN_MCP_AUDIENCE : SIGN_API_AUDIENCE;
    const isMcpApp = app.key === MCP_APPLICATION_KEY;
    if (audience === SIGN_MCP_AUDIENCE && !isMcpApp) throw refuse('invalid_target', requestId);

    const tenant = await this.ctx.tenantOf(auth.tenant_id, requestId);
    // MCP Phase 2 (R-10) — a Personal user may connect the Aramo MCP app (only it).
    const personal = tenant.kind !== 'BUSINESS';
    if (personal && !isMcpApp) throw refuse('personal_account', requestId, 403);
    if (app.owner_tenant_id != null && app.owner_tenant_id !== auth.tenant_id) throw refuse('invalid_client', requestId);
    await this.gate.assertThirdParty(app.kind, auth.tenant_id, isMcpApp ? SIGN_MCP_FEATURE : SIGN_API_FEATURE, requestId);

    let installation =
      cred.installation_id !== null
        ? await this.integrations.findInstallationById(cred.installation_id)
        : await this.integrations.findInstallation(auth.tenant_id, app.id).then((i) => (i === null ? null : this.integrations.findInstallationById(i.id)));
    // R-10 — on a Personal user's decision, the MCP app is installed in their own tenant
    // (recorded, revocable). describe() never installs anything.
    if (installation === null && personal && isMcpApp && opts.install) {
      installation = await this.integrations.autoInstallIfAbsent({ tenant_id: auth.tenant_id, application_id: app.id, grants: app.requested_permissions });
    }
    const personalPending = installation === null && personal && isMcpApp && !opts.install;
    if (!personalPending && (installation === null || installation.tenant_id !== auth.tenant_id || installation.status !== 'ACTIVE')) {
      throw refuse('installation_required', requestId, 403);
    }
    // A Personal user who has not decided yet sees what the app would get (its requested permissions).
    const viewInstallation =
      installation ?? { status: 'ACTIVE', granted_permissions: app.requested_permissions, modes: ['USER'], integration_role: null, role_assertion_enabled: false };

    const authority = effectiveAuthority({
      mode: 'USER',
      application: app,
      installation: viewInstallation,
      ...(requested !== undefined ? { requested } : {}),
      user_sign_scopes: auth.scopes,
      user_platform_scopes: [],
    });
    if (!authority.ok) throw refuse(authority.reason, requestId, 403);
    return { cred, installation: installation as InstallationFull, redirect_uri, state, code_challenge: params.code_challenge, scopes: authority.scopes, organization: tenant.name, audience };
  }
}
