import { createHash, randomBytes } from 'node:crypto';

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { RefreshTokenService } from '@aramo/auth-storage';
import { PLATFORM_TENANT_SENTINEL_ID, SIGNUP_PROOF_IDPS } from '@aramo/auth';

import { AccountLinkService, type PendingLinkOffer } from './account-link.service.js';
import { AUDIT_SINK, type AuditSink } from './audit-sink.port.js';
import { readHostBindingMode, type HostBindingClass } from './host-binding.js';
import {
  CognitoVerifierService,
  CognitoVerificationError,
} from './cognito-verifier.service.js';
import { JwtIssuerService } from './jwt-issuer.service.js';
import { PkceService } from './pkce.service.js';
import {
  PRINCIPAL_DIRECTORY,
  type PrincipalDirectory,
} from './principal-directory.port.js';
import { deriveRedirectUri } from './redirect-uri.js';

// PR-8.0a-Reground §8.2 callback orchestrator. Returns a discriminated
// result; the controller maps each variant to HTTP response, cookies, and
// pkce_state-cookie clearing. Best-effort audit emission inside the
// success branch (failure does not block the flow per §3 Topic 1).

const PKCE_TTL_SECONDS = 600;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const REFRESH_TOKEN_BYTES = 32;

// FIX-PORTAL-SCOPES-1 (D1) — the scope set stamped on a portal session. This is
// the SINGLE SOURCE OF TRUTH for a real portal JWT's scopes; RolesGuard checks the
// JWT claim, so this list MUST carry every portal:* scope any portal surface
// demands (reads AND writes), or that surface 403s against a real session (the
// F-P4b-1 bug: this was a stale 2-read-scope list while P2/P3 shipped write
// surfaces). It must stay ≡ the portal:* scopes the portal role is granted in the
// libs/identity seed — a structural parity test
// (session-scope-parity.spec) asserts that, derived programmatically, so it can
// never silently drift again. ADD-not-rename: a new seed portal:* scope (once its
// role grant lands) is added here + the parity test keeps the two in lockstep.
export const PORTAL_SESSION_SCOPES: string[] = [
  'portal:profile:read',
  'portal:profile:edit',
  'portal:consent:read',
  'portal:consent:write',
  'portal:verification:read',
  'portal:dispute:read',
  'portal:dispute:write',
];

export interface CallbackInput {
  // AUTHZ-2: 'platform' is the 4th consumer_type (Lead ruling 3 —
  // extend auth-service, no second auth stack). At Gate 6 the platform
  // login flow uses the SEPARATE Cognito user pool (Lead ruling 4 A1);
  // the env-var routing per-consumer is a readiness-track follow-on
  // (real Cognito + IAM + 2 pools before PROD), since the proofs use
  // JwtIssuerService directly to mint platform JWTs (mocked Cognito).
  consumer: 'recruiter' | 'portal' | 'ingestion' | 'platform' | 'sign' | 'org';
  code: string | undefined;
  state: string | undefined;
  cognitoError: string | undefined;
  cognitoErrorDescription: string | undefined;
  pkceStateCipher: string | undefined;
  // PR-3.1 §3d.1: the base derived from the callback request's VALIDATED host
  // (null for an unvalidated host → the exchange redirect_uri falls back to the
  // env chain). The controller computes it (sharing one lookup) and threads it
  // here so the exchange redirect_uri == the authorize redirect_uri.
  derivedBase?: string | null;
  // IC-2 PR-4 — the CALLBACK request's host class + host context (from the same
  // HostBaseResolver call that yields derivedBase). Compared with the context
  // sealed into the PKCE state at login; the SEALED context is what the port
  // binds against. undefined/null = unvalidated host.
  hostClass?: HostBindingClass | null;
  contextId?: string | null;
  // AUTH-SIGNIN-1 Amendment A1 (LOCKED) — the callback runs on the central relay
  // host: resolve the principal but DO NOT mint (the organization host mints at
  // hand-back). Only a state sealed with a `handback` block is accepted in this mode,
  // and a `handback` state is refused anywhere else.
  relay?: boolean;
}

export type CallbackResult =
  | {
      kind: 'success';
      accessJwt: string;
      refreshTokenPlaintext: string;
      // D-ORG-2 — the deep link sealed at login (already sanitized), or null.
      returnTo: string | null;
      // Apple Go-Live A1 L-4 proof (a) — the outcome of attaching the pending
      // link sealed at login: `linked` (the provider) or `refused` (the reason).
      // The sign-in itself succeeds either way.
      link?: { linked?: string; refused?: string };
    }
  // Apple Go-Live R-5 (web) — a signup-intent sign-in with no account: the
  // verified email and shared name go to the Personal signup page in the URL
  // fragment. No session, no link, no pending link.
  | {
      kind: 'signup_handoff';
      email: string;
      given_name: string | null;
      family_name: string | null;
      // SIGNUP-PROVIDER-FIRST-1 PF-1 — the provider, and the signed proof (Google / Apple only; else null).
      idp?: string | null;
      proof?: string | null;
    }
  // Apple Go-Live A1 L-4 path 1 — the provider was (or was not) attached to the
  // signed-in principal sealed at login. No session is minted at this callback.
  | { kind: 'linked'; idp: string; returnTo: string | null }
  | { kind: 'link_refused'; reason: string; returnTo: string | null }
  // AUTH-SIGNIN-1 Amendment A1 — relay mode: the principal is resolved for the sealed
  // organization host; nothing is minted here (no session on the relay host).
  | {
      kind: 'resolved_for_handback';
      principalId: string;
      contextId: string;
      returnTo: string | null;
      handback: { target_host: string; nonce_hash: string };
    }
  | {
      kind: 'validation_error';
      reason: string;
      cognitoError?: string;
      cognitoErrorDescription?: string;
    }
  // IC-2 PR-4 (Auth-Decoupling PR-4 Amendment A1 §2 item 2): the historical
  // `tenant_selection_required` member (HTTP 409 TENANT_SELECTION_REQUIRED) is
  // RETIRED — a User has exactly one tenant (IC-1); the defensive multi-tenant
  // case is an auth_error (`tenant_resolution_ambiguous`), never a chooser.
  // §5 Auth-Hardening D2 P4: user/config-class failures (a rejected IdP
  // token, an identity that is not provisioned, no active membership) — the
  // controller maps these to a clean 4xx with details.reason so the first
  // login is debuggable, NOT a blank 500. Distinct from internal_error,
  // which stays reserved for genuine server/infra faults (token-exchange,
  // refresh-token persist, JWT sign, JWKS/network verification failures).
  | {
      kind: 'auth_error';
      reason: string;
      // Apple Go-Live A1 L-2 — a pending link was written for this denial; the
      // controller returns the handle in the /login URL fragment only.
      link?: PendingLinkOffer;
    }
  | {
      kind: 'internal_error';
      reason: string;
    };

// The PreSignUp trigger (infrastructure/cognito-triggers/pre-signup/v2) refuses an
// external identity whose provider has not verified its email — e.g. a Microsoft
// account with no mailbox (`xms_edov` false). Cognito returns that refusal to the
// callback as `error_description` "PreSignUp failed with error Your sign-in
// provider has not verified your email address.". It is surfaced as its own
// VALIDATION_ERROR reason so the sign-in page can say what happened instead of
// "Sign-in was canceled". Classification only: the trigger's decision, the error
// code and the HTTP status are unchanged.
export const IDP_EMAIL_UNVERIFIED_REASON = 'idp_email_unverified';
const UNVERIFIED_EMAIL_REFUSAL = /not verified your email/i;

// Cognito refuses to create a federated user when the provider did not send a
// pool-required attribute (the pool requires name, given_name, family_name and
// profile): it returns `error_description` "attributes required: [family_name]".
// Its own reason, so the sign-in page can say the provider did not share a full
// name instead of "Sign-in was canceled". Classification only.
export const IDP_PROFILE_INCOMPLETE_REASON = 'idp_profile_incomplete';
const REQUIRED_ATTRIBUTES_REFUSAL = /attributes required/i;

export function cognitoErrorReason(description: string | undefined): string {
  if (description === undefined) return 'cognito_error';
  if (UNVERIFIED_EMAIL_REFUSAL.test(description)) return IDP_EMAIL_UNVERIFIED_REASON;
  if (REQUIRED_ATTRIBUTES_REFUSAL.test(description)) return IDP_PROFILE_INCOMPLETE_REASON;
  return 'cognito_error';
}

@Injectable()
export class SessionOrchestratorService {
  private readonly logger = new Logger(SessionOrchestratorService.name);

  constructor(
    private readonly pkce: PkceService,
    private readonly cognito: CognitoVerifierService,
    @Inject(PRINCIPAL_DIRECTORY)
    private readonly principals: PrincipalDirectory,
    private readonly refreshTokens: RefreshTokenService,
    private readonly jwtIssuer: JwtIssuerService,
    @Inject(AUDIT_SINK) private readonly auditSink: AuditSink,
    // Apple Go-Live A1 — proven account linking (optional: a composition root
    // that does not bind the linking port keeps today's callback exactly).
    @Optional() private readonly links?: AccountLinkService,
  ) {}

  async handleCallback(input: CallbackInput): Promise<CallbackResult> {
    if (input.cognitoError !== undefined) {
      return {
        kind: 'validation_error',
        reason: cognitoErrorReason(input.cognitoErrorDescription),
        cognitoError: input.cognitoError,
        cognitoErrorDescription: input.cognitoErrorDescription,
      };
    }
    if (input.pkceStateCipher === undefined || input.pkceStateCipher.length === 0) {
      return { kind: 'validation_error', reason: 'pkce_state_missing' };
    }

    let payload;
    try {
      payload = this.pkce.decryptState(input.pkceStateCipher);
    } catch {
      return { kind: 'validation_error', reason: 'pkce_state_decrypt_failed' };
    }
    if (input.state === undefined || payload.state !== input.state) {
      return { kind: 'validation_error', reason: 'state_mismatch' };
    }
    if (payload.consumer !== input.consumer) {
      return { kind: 'validation_error', reason: 'consumer_mismatch' };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      payload.issued_at > nowSec ||
      nowSec - payload.issued_at > PKCE_TTL_SECONDS
    ) {
      return { kind: 'validation_error', reason: 'pkce_state_expired' };
    }
    if (input.code === undefined || input.code.length === 0) {
      return { kind: 'validation_error', reason: 'cognito_code_missing' };
    }
    // AUTH-SIGNIN-1 Amendment A1 — a relay state is only valid on the relay host,
    // and the relay host accepts only a relay state.
    const handback = payload.handback ?? null;
    if ((input.relay === true) !== (handback !== null)) {
      return { kind: 'validation_error', reason: 'relay_state_mismatch' };
    }

    // IC-2 PR-4 (F-5/F-8) — host-context agreement between login and callback.
    // A cookie minted before PR-4 carries no host_class (LEGACY → unbound; the
    // port receives undefined and the adapter's unbound rule applies, F-8). A
    // sealed cookie must agree with the callback host (same browser host by
    // construction via the host-only cookie); a disagreement is a binding
    // failure: denied under enforce BEFORE the code exchange, logged under log.
    const legacyPkce = payload.host_class === undefined;
    const sealedHostClass: HostBindingClass | null = payload.host_class ?? null;
    const sealedContextId: string | null = payload.context_id ?? null;
    if (!legacyPkce) {
      const callbackHostClass = input.hostClass ?? null;
      const callbackContextId = input.contextId ?? null;
      if (sealedHostClass !== callbackHostClass || sealedContextId !== callbackContextId) {
        const mode = readHostBindingMode();
        this.logger.warn(
          JSON.stringify({
            event: 'auth.host_binding',
            stage: 'callback_agreement',
            mode,
            outcome: 'host_tenant_mismatch',
            consumer: input.consumer,
            sealed_host_class: sealedHostClass,
            callback_host_class: callbackHostClass,
          }),
        );
        if (mode === 'enforce') {
          return { kind: 'auth_error', reason: 'host_tenant_mismatch' };
        }
      }
    }

    let idToken: string;
    try {
      // Amendment v1.2 (Workstream D): derive the exchange redirect_uri from the
      // consumer validated at callback (input.consumer === payload.consumer here,
      // post consumer-compare) — identical to the login-time derivation, so
      // OAuth's exchange==authorize redirect_uri invariant holds by construction.
      idToken = await this.exchangeCognitoCode(
        input.code,
        payload.verifier,
        input.consumer,
        input.derivedBase,
      );
    } catch (err) {
      this.logger.warn(`cognito exchange failed: ${(err as Error).message}`);
      return { kind: 'internal_error', reason: 'cognito_exchange_failed' };
    }

    let cognito;
    try {
      cognito = await this.cognito.verify(idToken);
    } catch (err) {
      this.logger.warn(`cognito verification failed: ${(err as Error).message}`);
      // P4: a token-content rejection (email_not_verified, missing claim,
      // wrong token_use) is a 4xx auth_error; signature / JWKS / network /
      // iss / aud / exp failures (plain Errors from jose) stay 500.
      if (err instanceof CognitoVerificationError) {
        if (payload.link_user_id) return { kind: 'link_refused', reason: err.reason, returnTo: payload.link_return ?? null };
        return { kind: 'auth_error', reason: err.reason };
      }
      return { kind: 'internal_error', reason: 'cognito_verification_failed' };
    }

    // Apple Go-Live A1 L-4 path 1 — "Add <provider>" while signed in: the new
    // identity is attached to the principal sealed at login (proof c). No session
    // is resolved or minted here; the existing session stays as it is.
    if (typeof payload.link_user_id === 'string' && payload.link_user_id.length > 0) {
      const returnTo = payload.link_return ?? null;
      if (this.links === undefined) return { kind: 'link_refused', reason: 'link_unavailable', returnTo };
      try {
        const attached = await this.links.attachSignedIn(payload.link_user_id, cognito);
        return attached.ok ? { kind: 'linked', idp: attached.idp, returnTo } : { kind: 'link_refused', reason: attached.reason, returnTo };
      } catch (err) {
        this.logger.warn(`signed-in link failed: ${(err as Error).message}`);
        return { kind: 'link_refused', reason: 'link_failed', returnTo };
      }
    }

    // Auth-Decoupling PR-4 (ADR-0021 §2): ONE call resolves the verified identity
    // into a session context (R-P4-1). The adapter performs reconcile-by-sub,
    // reconcile-by-verified-email + sub-link, membership activation, tenant
    // selection, status gating, site stamping, and scope resolution — auth no
    // longer knows what a tenant, a site, or a SUSPENDED status is. `consumer`
    // goes TO the port; the adapter decides the platform status-gate exemption.
    // The mapping below is mechanical — CallbackResult + every HTTP response are
    // UNCHANGED (behaviour-preserving, R-P4-3).
    // IC-2 PR-4: the SEALED (login-time) host context rides to the port; a
    // legacy cookie passes undefined (unbound) so the adapter's F-8 rule applies.
    const resolution = await this.principals.resolveSession({
      provider: 'cognito',
      provider_subject: cognito.sub,
      verified_email: cognito.email,
      consumer: input.consumer,
      idp: cognito.idp,
      ...(legacyPkce
        ? {}
        : { host_class: sealedHostClass, context_id: sealedContextId }),
    });
    if (resolution.kind === 'denied') {
      // user_not_provisioned · no_active_tenant · tenant_suspended · tenant_closed
      // · tenant_resolution_ambiguous · host_tenant_mismatch ·
      // host_class_consumer_mismatch · host_unbound (IC-2 PR-4)
      // Apple Go-Live R-5 — a signup-intent sign-in with no account hands the
      // verified email + shared name to the signup page: no session, no pending link.
      if (payload.intent === 'signup' && resolution.reason === 'user_not_provisioned') {
        // SIGNUP-PROVIDER-FIRST-1 PF-1 — Google / Apple (whose verified email the verifier already
        // required) also get a signed proof, so signup can skip the email code.
        const idp = cognito.idp ?? null;
        const proof =
          idp !== null && SIGNUP_PROOF_IDPS.includes(idp)
            ? await this.jwtIssuer.signSignupProof({ email: cognito.email, idp, sub: cognito.sub }).catch(() => null)
            : null;
        return { kind: 'signup_handoff', email: cognito.email, given_name: cognito.given_name ?? null, family_name: cognito.family_name ?? null, idp, proof };
      }
      // Apple Go-Live A1 L-2 — offer a pending link (never a session or a link).
      const offer = this.links === undefined ? null : await this.links.offerPendingLink(resolution.reason, cognito);
      return offer === null ? { kind: 'auth_error', reason: resolution.reason } : { kind: 'auth_error', reason: resolution.reason, link: offer };
    }
    // resolved → mint. principal_id/context_id are opaque (a user id / tenant id);
    // site_id rides in claims when a site-scoped membership stamped one.
    const principalId = resolution.principal_id;
    const contextId = resolution.context_id;

    // AUTH-SIGNIN-1 Amendment A1 — relay: stop here. The organization host mints at
    // hand-back (re-proving eligibility); nothing is minted on the relay host.
    if (handback !== null) {
      return { kind: 'resolved_for_handback', principalId, contextId, returnTo: payload.return_to ?? null, handback };
    }

    const minted = await this.mintSession({
      consumer: input.consumer,
      principalId,
      contextId,
      // HF-AUTH-1 — the compact token carries the authorization revision, not scopes.
      authzVersion: resolution.authz_version,
      siteId: resolution.claims?.['site_id'] ?? null,
    });
    if (minted.kind !== 'minted') return minted;
    const { accessJwt, refreshTokenPlaintext } = minted;

    // Apple Go-Live A1 L-4 proof (a) — this sign-in proved principal U through a
    // provider already linked to it: attach the pending identity sealed at login.
    // A refusal never fails the sign-in.
    let link: { linked?: string; refused?: string } | undefined;
    if (typeof payload.link_handle === 'string' && payload.link_handle.length > 0 && this.links !== undefined) {
      const attached = await this.links.attachAfterSignIn(payload.link_handle, principalId);
      link = attached.ok ? { linked: attached.idp } : { refused: attached.reason };
    }

    return {
      kind: 'success',
      accessJwt,
      refreshTokenPlaintext,
      returnTo: payload.return_to ?? null,
      ...(link !== undefined ? { link } : {}),
    };
  }

  /**
   * Mint a browser session (refresh token + access JWT + identity.session.issued).
   * Used by the callback and, for the central relay (AUTH-SIGNIN-1 Amendment A1), by
   * the organization host's hand-back.
   */
  async mintSession(input: {
    consumer: CallbackInput['consumer'];
    principalId: string;
    contextId: string;
    authzVersion: number;
    siteId: string | null;
  }): Promise<{ kind: 'minted'; accessJwt: string; refreshTokenPlaintext: string } | { kind: 'internal_error'; reason: string }> {
    const refreshTokenPlaintext = randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
    const refreshTokenHash = sha256Base64Url(refreshTokenPlaintext);
    const expires_at = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000);

    let stored;
    try {
      stored = await this.refreshTokens.create({
        user_id: input.principalId,
        tenant_id: input.contextId,
        consumer_type: input.consumer,
        token_hash: refreshTokenHash,
        expires_at,
      });
    } catch (err) {
      this.logger.warn(`refresh token persist failed: ${(err as Error).message}`);
      return { kind: 'internal_error', reason: 'refresh_token_persist_failed' };
    }

    let accessJwt: string;
    try {
      accessJwt = await this.jwtIssuer.sign({
        sub: input.principalId,
        consumer_type: input.consumer,
        tenant_id: input.contextId,
        authz_version: input.authzVersion,
        ...(input.siteId !== null ? { site_id: input.siteId } : {}),
      });
    } catch (err) {
      this.logger.warn(`jwt sign failed: ${(err as Error).message}`);
      return { kind: 'internal_error', reason: 'jwt_sign_failed' };
    }

    // session.issued — emitted by AUTH (auth issued the session) via AuditSink.
    await this.auditSink.record({
      event_type: 'identity.session.issued',
      actor_id: input.principalId,
      context_id: input.contextId,
      subject_id: input.principalId,
      payload: { refresh_token_id: stored.id },
    });
    return { kind: 'minted', accessJwt, refreshTokenPlaintext };
  }

  /**
   * AUTH-SIGNIN-1 Amendment A1 — the organization host's hand-back: re-prove the
   * principal's eligibility in the tenant (the refresh path's resolveScopes: user and
   * membership active, tenant not suspended/closed) and read the CURRENT authz
   * version and site claim, then mint on this host.
   */
  async mintForHandback(input: {
    consumer: CallbackInput['consumer'];
    principalId: string;
    contextId: string;
  }): Promise<{ kind: 'minted'; accessJwt: string; refreshTokenPlaintext: string } | { kind: 'auth_error' | 'internal_error'; reason: string }> {
    let resolved;
    try {
      resolved = await this.principals.resolveScopes({ principal_id: input.principalId, context_id: input.contextId, consumer: input.consumer });
    } catch (err) {
      this.logger.warn(`handback eligibility failed: ${(err as Error).message}`);
      return { kind: 'internal_error', reason: 'handback_resolve_failed' };
    }
    if (resolved.kind === 'denied') return { kind: 'auth_error', reason: resolved.reason };
    return this.mintSession({
      consumer: input.consumer,
      principalId: input.principalId,
      contextId: input.contextId,
      authzVersion: resolved.authz_version,
      siteId: resolved.claims?.['site_id'] ?? null,
    });
  }

  private async exchangeCognitoCode(
    code: string,
    verifier: string,
    consumer: CallbackInput['consumer'],
    derivedBase?: string | null,
  ): Promise<string> {
    const domain = process.env['AUTH_COGNITO_DOMAIN'];
    const clientId = process.env['AUTH_COGNITO_CLIENT_ID'];
    // Amendment v1.2 (Workstream D): derive per-consumer, matching the authorize
    // redirect_uri (same consumer, same base). OAuth requires the two be equal.
    // PR-3.1 §3d.1: the validated-host base (threaded from the callback request)
    // wins over the env chain — identical to the login host, so equal.
    const redirectUri = deriveRedirectUri(consumer, derivedBase);
    if (
      domain === undefined ||
      clientId === undefined ||
      redirectUri === null
    ) {
      throw new Error('cognito-exchange-env-missing');
    }
    const url = `https://${domain}/oauth2/token`;
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      // Include Cognito's OAuth error body (e.g. {"error":"invalid_grant"}) in
      // the message — it's server-log only (the orchestrator maps this to a
      // generic 500 for the client) and is the difference between a debuggable
      // and an opaque token-exchange failure. The body carries no secret.
      const errBody = await res.text().catch(() => '');
      throw new Error(
        `cognito-token-status-${res.status}: ${errBody.slice(0, 300)}`,
      );
    }
    const json = (await res.json()) as { id_token?: string };
    if (typeof json.id_token !== 'string' || json.id_token.length === 0) {
      throw new Error('cognito-token-missing-id-token');
    }
    return json.id_token;
  }

  /**
   * Portal P1 — establish a passwordless PORTAL session for an already-resolved
   * PortalUser (the caller consumes the login token + finds/mints the user).
   * Platform-STYLE keying (Portal ruling 4): the access JWT and refresh token
   * carry `consumer_type='portal'` and the PLATFORM_TENANT_SENTINEL_ID as
   * tenant_id — portal sessions have NO real tenant, so the sentinel satisfies the
   * required-string tenant contract; consumer_type='portal' is the distinguishing
   * axis, and the real tenant is resolved per-record by the OPEN-4 chain in P2.
   * Reuses the exact JWT + refresh-token keying the Cognito callback uses (same
   * constants, same hashing). No Cognito, no PKCE, and no identity audit — this is
   * a portal-rail event, not an identity-rail one.
   */
  async establishPortalSession(input: {
    portal_user_id: string;
  }): Promise<{ accessJwt: string; refreshTokenPlaintext: string }> {
    const accessJwt = await this.jwtIssuer.sign({
      sub: input.portal_user_id,
      consumer_type: 'portal',
      tenant_id: PLATFORM_TENANT_SENTINEL_ID,
      // HF-AUTH-1 — portal authorization is FIXED (PORTAL_SESSION_SCOPES) and never
      // grows with the RBAC catalog, so its authz revision is pinned to 1. The
      // guard's resolver returns the fixed portal set for a version-1 portal token.
      authz_version: 1,
    });
    const refreshTokenPlaintext = randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
    const refreshTokenHash = sha256Base64Url(refreshTokenPlaintext);
    const expires_at = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000);
    await this.refreshTokens.create({
      user_id: input.portal_user_id,
      tenant_id: PLATFORM_TENANT_SENTINEL_ID,
      consumer_type: 'portal',
      token_hash: refreshTokenHash,
      expires_at,
    });
    return { accessJwt, refreshTokenPlaintext };
  }
}

function sha256Base64Url(input: string): string {
  return createHash('sha256').update(input).digest('base64url');
}
