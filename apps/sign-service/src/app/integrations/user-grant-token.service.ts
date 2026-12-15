import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { OrgEffectiveAuthorizationResponseV1 } from '@aramo/org-connections';
import { SignIntegrationRepository, SignUserGrantRepository, type UserGrantWithApp } from '@aramo/sign';

import { SignClientMetadataResolver } from '../mcp/client-metadata.js';

import {
  SIGN_ACCESS_TOKEN_TTL_SECONDS,
  SIGN_API_AUDIENCE,
  SIGN_MCP_AUDIENCE,
  SIGN_REFRESH_TOKEN_IDLE_SECONDS,
  digest,
  newAccessToken,
  newRefreshToken,
  pkceMatches,
  secretMatches,
} from './credentials.js';
import { effectiveAuthority } from './effective-authority.js';
import { SIGN_API_FEATURE, SIGN_MCP_FEATURE, SignPublicApiGate } from './public-api.gate.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-2 — the token-endpoint grants that
// act for a user who allowed an application on the consent page:
//   authorization_code  RFC 6749 §4.1.3 + RFC 7636: the code (single use, 60 s), the same
//                       redirect_uri, and the PKCE verifier. A PUBLIC client sends no secret;
//                       a CONFIDENTIAL client must authenticate.
//   refresh_token       RFC 6749 §6: rotating; a rotated token presented again revokes the
//                       whole grant (theft signal). The scope may only narrow.
// Each issue re-checks the grant, the installation, the application, the switch and plan
// (R-7, R-9), and the user's CURRENT Sign authority (resolved server-side), so a removed role
// or a revoked installation stops the application on its next token.
// Revocation (RFC 7009): a refresh token revokes its grant; an access token revokes itself.

export const GRANT_AUTHORIZATION_CODE = 'authorization_code';
export const GRANT_REFRESH_TOKEN = 'refresh_token';

export interface UserGrantTokenRequest {
  grant_type?: unknown;
  client_id?: unknown;
  client_secret?: unknown;
  code?: unknown;
  redirect_uri?: unknown;
  code_verifier?: unknown;
  refresh_token?: unknown;
  scope?: unknown;
}

export interface UserGrantTokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope: string;
  tenant_id: string;
  installation_id: string;
  mode: 'USER';
  refresh_token: string;
}

const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);

function refuse(code: 'AUTH_REQUIRED' | 'INSUFFICIENT_PERMISSIONS' | 'VALIDATION_ERROR', status: number, reason: string, requestId: string, message: string): AramoError {
  return new AramoError(code, message, status, { requestId, details: { reason } });
}
const invalidClient = (requestId: string) => refuse('AUTH_REQUIRED', 401, 'invalid_client', requestId, 'Client authentication failed');
const invalidGrant = (requestId: string) => refuse('VALIDATION_ERROR', 400, 'invalid_grant', requestId, 'The grant is not valid');

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-1 — a delegated grant holds no access
// token, so its refresh asks org-service's authorization endpoint for the user's Sign scopes at the
// CURRENT authorization version (OrgEffectiveAuthorizationHttpClient.resolveCurrent; typed divergence
// D7B-S1-DV-1). No identity table is read here.
export const SIGN_CURRENT_AUTHORIZATION = 'SIGN_CURRENT_AUTHORIZATION';
export interface SignCurrentAuthorization {
  resolveCurrent(input: { tenant_id: string; principal_id: string; consumer_type: 'sign'; actor_kind: 'user' }): Promise<OrgEffectiveAuthorizationResponseV1>;
}

@Injectable()
export class SignUserGrantTokenService {
  private readonly log = new Logger(SignUserGrantTokenService.name);

  constructor(
    private readonly grants: SignUserGrantRepository,
    private readonly integrations: SignIntegrationRepository,
    private readonly gate: SignPublicApiGate,
    @Inject(SIGN_CURRENT_AUTHORIZATION) private readonly currentAuthorization: SignCurrentAuthorization,
    // MCP Phase 2 (R-2) — Client ID Metadata Documents (allowlisted hosts only).
    @Optional() private readonly clientMetadata?: SignClientMetadataResolver,
  ) {}

  private async client(req: UserGrantTokenRequest, requestId: string) {
    const client_id = str(req.client_id, 200);
    if (client_id === undefined) throw invalidClient(requestId);
    await this.clientMetadata?.ensure(client_id);
    const cred = await this.grants.findCredentialWithApplication(client_id);
    const now = new Date();
    if (cred === null || cred.status !== 'ACTIVE' || (cred.expires_at !== null && cred.expires_at <= now) || cred.application.status !== 'ACTIVE') {
      throw invalidClient(requestId);
    }
    if (cred.client_type === 'PUBLIC') {
      if (req.client_secret !== undefined) throw invalidClient(requestId);
    } else {
      const secret = str(req.client_secret, 200);
      if (secret === undefined || !secretMatches(secret, cred.secret_hash)) throw invalidClient(requestId);
    }
    return cred;
  }

  async issue(req: UserGrantTokenRequest, requestId: string): Promise<UserGrantTokenResponse> {
    const cred = await this.client(req, requestId);
    const now = new Date();
    let grant: UserGrantWithApp;
    let scopes: string[];
    // MCP Phase 2 (R-3) — the audience follows the grant's resource (code → refresh → access).
    let audience: string = SIGN_API_AUDIENCE;

    if (req.grant_type === GRANT_AUTHORIZATION_CODE) {
      const code = str(req.code, 200);
      if (code === undefined) throw refuse('VALIDATION_ERROR', 400, 'invalid_request', requestId, 'code is required');
      const r = await this.grants.redeemCode(digest(code), now);
      if (!r.ok) {
        this.log.warn(`authorization code refused client=${cred.client_id} reason=${r.reason} request=${requestId}`);
        throw invalidGrant(requestId);
      }
      if (r.code.credential_id !== cred.id || req.redirect_uri !== r.code.redirect_uri || !pkceMatches(req.code_verifier, r.code.code_challenge)) {
        throw invalidGrant(requestId);
      }
      grant = r.grant;
      scopes = r.code.scopes;
      audience = r.code.audience ?? SIGN_API_AUDIENCE;
    } else if (req.grant_type === GRANT_REFRESH_TOKEN) {
      const token = str(req.refresh_token, 200);
      if (token === undefined) throw refuse('VALIDATION_ERROR', 400, 'invalid_request', requestId, 'refresh_token is required');
      const r = await this.grants.rotateRefreshToken(digest(token), now);
      if (!r.ok) {
        this.log.warn(`refresh token refused client=${cred.client_id} reason=${r.reason} request=${requestId}`);
        throw invalidGrant(requestId);
      }
      if (r.previous.credential_id !== cred.id) throw invalidGrant(requestId);
      grant = r.grant;
      scopes = r.previous.scopes;
      audience = r.previous.audience ?? SIGN_API_AUDIENCE;
      if (req.scope !== undefined) {
        if (typeof req.scope !== 'string' || req.scope.length > 1000) throw refuse('VALIDATION_ERROR', 400, 'invalid_scope', requestId, 'scope must be a space-separated string');
        const narrowed = req.scope.trim().split(/\s+/).filter((s) => s !== '');
        if (narrowed.some((s) => !scopes.includes(s))) throw refuse('VALIDATION_ERROR', 400, 'invalid_scope', requestId, 'A refresh can only narrow the scope');
        scopes = narrowed;
      }
    } else {
      throw refuse('VALIDATION_ERROR', 400, 'unsupported_grant_type', requestId, 'Unsupported grant_type');
    }

    if (grant.revoked_at !== null || grant.application_id !== cred.application_id) throw invalidGrant(requestId);
    if (cred.installation_id !== null && cred.installation_id !== grant.installation_id) throw invalidGrant(requestId);
    const installation = await this.integrations.findInstallationById(grant.installation_id);
    if (installation === null || installation.status !== 'ACTIVE' || installation.tenant_id !== grant.tenant_id) throw invalidGrant(requestId);
    await this.gate.assertThirdParty(cred.application.kind, grant.tenant_id, audience === SIGN_MCP_AUDIENCE ? SIGN_MCP_FEATURE : SIGN_API_FEATURE, requestId);

    // The user's CURRENT Sign authority: a removed role narrows (or ends) the application's access.
    const current = await this.currentUserSignScopes(grant.tenant_id, grant.user_id);
    const authority = effectiveAuthority({ mode: 'USER', application: cred.application, installation, user_sign_scopes: current, user_platform_scopes: [] });
    const effective = authority.ok ? scopes.filter((s) => authority.scopes.includes(s)).sort() : [];
    if (effective.length === 0) {
      this.log.warn(`user grant has no authority left grant=${grant.id} client=${cred.client_id} request=${requestId}`);
      throw invalidGrant(requestId);
    }

    const access = newAccessToken();
    await this.integrations.createToken({
      token_hash: digest(access),
      credential_id: cred.id,
      installation_id: installation.id,
      tenant_id: grant.tenant_id,
      mode: 'USER',
      subject_id: grant.user_id,
      external_actor: null,
      external_role: null,
      scopes: effective,
      audience,
      expires_at: new Date(now.getTime() + SIGN_ACCESS_TOKEN_TTL_SECONDS * 1000),
      grant_id: grant.id,
    });
    const refresh = newRefreshToken();
    await this.grants.createRefreshToken({
      token_hash: digest(refresh),
      grant_id: grant.id,
      credential_id: cred.id,
      scopes: effective,
      expires_at: new Date(now.getTime() + SIGN_REFRESH_TOKEN_IDLE_SECONDS * 1000),
      audience,
    });
    await this.grants.touchGrant(grant.id).catch(() => undefined);
    await this.integrations.touchCredential(cred.id).catch(() => undefined);
    this.log.log(`user grant token issued client=${cred.client_id} app=${cred.application.key} tenant=${grant.tenant_id} grant=${grant.id} grant_type=${String(req.grant_type)} scopes=${effective.join(',')} request=${requestId}`);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: SIGN_ACCESS_TOKEN_TTL_SECONDS,
      scope: effective.join(' '),
      tenant_id: grant.tenant_id,
      installation_id: installation.id,
      mode: 'USER',
      refresh_token: refresh,
    };
  }

  // RFC 7009 — always 200 for a well-formed request from an authenticated client, whether or
  // not the token was known (never reveals token existence).
  async revoke(req: UserGrantTokenRequest & { token?: unknown }, requestId: string): Promise<Record<string, never>> {
    const cred = await this.client(req, requestId);
    const token = str(req.token, 200);
    if (token === undefined) throw refuse('VALIDATION_ERROR', 400, 'invalid_request', requestId, 'token is required');
    if (token.startsWith('sgr_')) {
      const row = await this.grants.findRefreshToken(digest(token));
      if (row !== null && row.credential_id === cred.id) {
        await this.grants.revokeGrantById(row.grant_id);
        this.log.log(`grant revoked by client client=${cred.client_id} grant=${row.grant_id} request=${requestId}`);
      }
    } else if (token.startsWith('sgt_')) {
      const row = await this.integrations.findTokenByHash(digest(token));
      if (row !== null && row.credential_id === cred.id) await this.integrations.revokeAccessToken(row.id);
    }
    return {};
  }

  // Fail closed: anything but `ok` (unreachable org-service, timeout, unknown user) yields no scopes.
  private async currentUserSignScopes(tenant_id: string, user_id: string): Promise<string[]> {
    try {
      const r = await this.currentAuthorization.resolveCurrent({ tenant_id, principal_id: user_id, consumer_type: 'sign', actor_kind: 'user' });
      return r.status === 'ok' ? r.scopes : [];
    } catch {
      return [];
    }
  }

}
