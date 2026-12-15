import { Body, type CanActivate, Controller, type ExecutionContext, Get, Header, HttpCode, HttpStatus, Inject, Injectable, Logger, Post, Query, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import {
  AUTH_S2S_BODY_DIGEST_PARAM,
  AUTH_S2S_CALLER_HEADER,
  AUTH_S2S_SIGNATURE_HEADER,
  AUTH_S2S_TIMESTAMP_HEADER,
  AUTH_UUID_RE,
  authS2sBodyDigest,
  authS2sKey,
  authS2sRefusalStatus,
  authS2sRouteCallers,
  authSignInLinkFactsRequestProblem,
  authSignInLinksRemoveRequestProblem,
  verifyAuthServiceRequest,
  type AuthSignInIdpsV1,
  type AuthSignInLinkFactsRequestV1,
  type AuthSignInLinkFactsV1,
  type AuthSignInLinksRemovedV1,
  type AuthSignInLinksRemoveRequestV1,
} from '@aramo/auth-connections';

import { SIGN_IN_LINK_STORE, type SignInLinkStore } from './sign-in-link-store.adapter.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-2 / R-5 and PO ruling H1 (2026-12-15) — the
// sign-in link contracts auth-service serves (scheme aramo-auth-s2s-v1, @aramo/auth-connections). Private
// network only: nginx proxies only /auth/ and /.well-known/ to auth-service, never /internal/. The literal
// paths equal the @aramo/auth-connections AUTH_SIGN_IN_*_PATH constants (contract parity needs literals):
//
//   POST /internal/auth/sign-in-links/remove   caller org   H1 account retirement: every link of the user removed
//   POST /internal/auth/sign-in-links/facts    caller org   the retirement dependency check's sign-in facts
//   GET  /internal/auth/sign-in-links/idps     caller sign  the providers recorded on the user's links
//
// The work is the SIGN_IN_LINK_STORE port's (auth-service's own link data; the interim binding reads the
// identity-schema tables until the R-5 move to auth_storage).

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * auth-service's verifier for `aramo-auth-s2s-v1`: the declared caller must be on the route's list
 * (AUTH_S2S_ROUTE_CALLERS, exact path; 403 before the signature), the key is the DECLARED caller's
 * (AUTH_S2S_KEY_ORG / AUTH_S2S_KEY_SIGN), and caller, method, path, normalized query and timestamp (±300 s)
 * are verified in constant time (401). An unset key ⇒ 503 (auth-service also refuses to boot without its keys).
 */
@Injectable()
export class AuthS2sRequestGuard implements CanActivate {
  private readonly logger = new Logger(AuthS2sRequestGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request & { requestId?: string }>();
    const requestId = req.requestId ?? 'unknown';
    const raw = req.originalUrl ?? req.url;
    const q = raw.indexOf('?');
    const path = q === -1 ? raw : raw.slice(0, q);
    const verdict = verifyAuthServiceRequest({
      method: req.method,
      path,
      rawQuery: q === -1 ? '' : raw.slice(q + 1),
      callerHeader: firstHeader(req.headers[AUTH_S2S_CALLER_HEADER]),
      timestampHeader: firstHeader(req.headers[AUTH_S2S_TIMESTAMP_HEADER]),
      signatureHeader: firstHeader(req.headers[AUTH_S2S_SIGNATURE_HEADER]),
      allowedCallers: authS2sRouteCallers(path),
      keyFor: (caller) => authS2sKey(caller),
      nowSec: Math.floor(Date.now() / 1000),
    });
    if (verdict.ok) return true;
    this.logger.warn(`refused auth service request ${req.method} ${path}: ${verdict.reason}`);
    const status = authS2sRefusalStatus(verdict.reason);
    if (status === 503) {
      throw new AramoError('AUTH_SERVICE_UNAVAILABLE', 'auth service request authentication is not configured', 503, { requestId, details: { reason: 'not_configured' } });
    }
    if (status === 403) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'this service may not call this auth route', 403, { requestId, details: { reason: 'caller_not_allowed' } });
    }
    throw new AramoError('AUTH_REQUIRED', 'auth service request signature required', 401, { requestId });
  }
}

function invalid(field: string, requestId: string): AramoError {
  return new AramoError('VALIDATION_ERROR', `${field} is missing or not valid`, 400, { requestId, details: { reason: `invalid_${field}`, field } });
}

/** The signed body: digest present, the body matches it, then the shape check. */
function signedBody<T>(body: unknown, digest: string | undefined, problem: (v: unknown) => string | null, requestId: string): T {
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
    throw new AramoError('VALIDATION_ERROR', `${AUTH_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: AUTH_S2S_BODY_DIGEST_PARAM } });
  }
  if (authS2sBodyDigest(body ?? {}) !== digest) throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
  const p = problem(body);
  if (p !== null) throw invalid(p, requestId);
  return body as T;
}

@Controller('internal/auth/sign-in-links')
@UseGuards(AuthS2sRequestGuard)
export class AuthSignInLinksController {
  private readonly logger = new Logger(AuthSignInLinksController.name);

  constructor(@Inject(SIGN_IN_LINK_STORE) private readonly links: SignInLinkStore) {}

  @Post('remove')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async remove(@Body() body: unknown, @Query(AUTH_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<AuthSignInLinksRemovedV1> {
    const r = signedBody<AuthSignInLinksRemoveRequestV1>(body, digest, authSignInLinksRemoveRequestProblem, requestId);
    const removed = await this.links.removeAllForUser(r.user_id);
    // Counts only (never the subject or an email); the org request id ties it to the privacy request.
    this.logger.log(`sign-in links removed for an account retirement (request ${r.request_id}): ${removed.external_identities} links, ${removed.external_identity_idps} provider records, ${removed.pending_links} pending`);
    return { user_id: r.user_id, ...removed };
  }

  @Post('facts')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async facts(@Body() body: unknown, @Query(AUTH_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<AuthSignInLinkFactsV1> {
    const r = signedBody<AuthSignInLinkFactsRequestV1>(body, digest, authSignInLinkFactsRequestProblem, requestId);
    return { user_id: r.user_id, ...(await this.links.retirementFacts(r.user_id, r.emails)) };
  }

  @Get('idps')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async idps(@Query('user_id') userId: string | undefined, @RequestId() requestId: string): Promise<AuthSignInIdpsV1> {
    if (typeof userId !== 'string' || !AUTH_UUID_RE.test(userId)) throw invalid('user_id', requestId);
    const idps = [...new Set(await this.links.recordedIdps(userId))].sort();
    return { user_id: userId, idps };
  }
}
