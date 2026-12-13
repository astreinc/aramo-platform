import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, Post, Put, Query, Req, Res, UseFilters } from '@nestjs/common';
import type { Response } from 'express';
import { AramoError, AramoExceptionFilter, RequestId } from '@aramo/common';
import { AuthContext, type AuthContextType } from '@aramo/auth';
import { runAsIntegration } from '@aramo/sign';
import { ESIGN_SCOPE } from '@aramo/identity';

import { toHttp } from '../esign-http.controller.js';
import type { FromTemplateBody } from '../sender/sender-templates.service.js';

import { SignApiIdempotency } from './api-idempotency.js';
import { type CreateBody, type ListQuery, SignApiService } from './sign-api.service.js';
import { SignApiBoundary, type SignApiRequest, type SignIntegrationContext } from './sign-api.guard.js';
import { SignTokenService, type TokenRequest } from './sign-token.service.js';
import { SIGN_TOKEN_LIMIT_PER_MINUTE, SignApiRateLimiter } from './rate-limit.js';
import { GRANT_AUTHORIZATION_CODE, GRANT_REFRESH_TOKEN, SignUserGrantTokenService } from './user-grant-token.service.js';

// Sign Unified Product S-4 (directive §4.4) — the Sign token endpoint and the Sign
// API. First-party exposure first (D-13): these routes are served by sign-service
// on the internal network; public third-party exposure is a separate activation.

function integration(req: SignApiRequest, requestId: string): SignIntegrationContext {
  if (req.signIntegration === undefined) throw new AramoError('AUTH_REQUIRED', 'A valid Aramo Sign access token is required', 401, { requestId });
  return req.signIntegration;
}

// Accepts client credentials in the body or as HTTP Basic (RFC 6749 §2.3.1).
function withBasicAuth(body: TokenRequest, authorization: string | undefined): TokenRequest {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/.exec(authorization ?? '');
  if (m === null || m[1] === undefined) return body;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i <= 0) return body;
  return { ...body, client_id: decodeURIComponent(decoded.slice(0, i)), client_secret: decodeURIComponent(decoded.slice(i + 1)) };
}

// RFC 6749 §5.2 — { error, error_description } with the HTTP status of the refusal.
async function oauthErrors<T>(res: Response, fn: () => Promise<T>): Promise<T | Record<string, unknown>> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof AramoError)) throw e;
    const reason = typeof e.context.details?.['reason'] === 'string' ? (e.context.details['reason'] as string) : 'invalid_request';
    res.status(e.statusCode);
    if (e.statusCode === 401) res.setHeader('WWW-Authenticate', 'Basic realm="aramo-sign"');
    return { error: reason, error_description: e.message, details: { reason }, request_id: e.context.requestId };
  }
}

@Controller('v1/sign/oauth')
@UseFilters(AramoExceptionFilter)
export class SignOAuthController {
  constructor(
    private readonly tokens: SignTokenService,
    private readonly userGrants: SignUserGrantTokenService,
    private readonly limiter: SignApiRateLimiter,
  ) {}

  @Post('token')
  @HttpCode(HttpStatus.OK)
  async token(
    @Body() body: TokenRequest,
    @Headers('authorization') authorization: string | undefined,
    @RequestId() requestId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const req = withBasicAuth(body ?? {}, authorization);
    // Public API Phase 1 (R-5) — per-client limit on the token endpoint.
    if (typeof req.client_id === 'string' && req.client_id.length > 0 && req.client_id.length <= 200) {
      await this.limiter.consume(`client:${req.client_id}`, SIGN_TOKEN_LIMIT_PER_MINUTE, requestId, res);
    }
    // MCP Phase 2 (R-3) — the user-grant flows answer errors in RFC 6749 §5.2 form (OAuth clients
    // read `error` as a string), keeping details.reason. Other grants keep the Aramo envelope.
    if (req.grant_type === GRANT_AUTHORIZATION_CODE || req.grant_type === GRANT_REFRESH_TOKEN) return oauthErrors(res, () => this.tokens.issue(req, requestId));
    return this.tokens.issue(req, requestId);
  }

  // Public API Phase 1 (R-2) — RFC 7009 token revocation.
  @Post('revoke')
  @HttpCode(HttpStatus.OK)
  revoke(
    @Body() body: TokenRequest & { token?: unknown },
    @Headers('authorization') authorization: string | undefined,
    @RequestId() requestId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return oauthErrors(res, () => this.userGrants.revoke(withBasicAuth(body ?? {}, authorization), requestId));
  }
}

@Controller('v1/sign/api')
@UseFilters(AramoExceptionFilter)
export class SignApiController {
  constructor(
    private readonly api: SignApiService,
    private readonly idempotency: SignApiIdempotency,
  ) {}

  // Public API Phase 1 (R-6) — every call runs as its integration, so the audit events it
  // writes record the application and installation (and APPLICATION for an app acting alone).
  private async run<T>(requestId: string, req: SignApiRequest, fn: () => Promise<T>): Promise<T> {
    try {
      const integ = req.signIntegration;
      if (integ === undefined) return await fn();
      return await runAsIntegration({ application_id: integ.application_id, installation_id: integ.installation_id, mode: integ.mode, via: 'API' }, fn);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  // Public API Phase 1 (R-3) — a POST with an Idempotency-Key replays its first response.
  private once<T>(req: SignApiRequest, auth: AuthContextType, requestId: string, operation: string, request: unknown, status: number, fn: () => Promise<T>): Promise<T> {
    const key = req.header('idempotency-key');
    return this.run(requestId, req, () =>
      this.idempotency.run(
        { key, tenant_id: auth.tenant_id, actor_id: auth.sub, installation_id: integration(req, requestId).installation_id, operation, request, requestId, status },
        fn,
      ),
    );
  }

  // Retention and Purge directive (ebd41d99) W1 — the tenant retention setting over the API.
  @Get('retention-policy')
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_READ)
  getRetentionPolicy(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string) {
    return this.run(requestId, req, () => this.api.getRetentionPolicy(auth, integration(req, requestId), requestId));
  }

  @Put('retention-policy')
  @SignApiBoundary(ESIGN_SCOPE.SETTINGS_MANAGE)
  setRetentionPolicy(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string, @Body() body: { retention_days?: unknown; purge_level?: unknown }) {
    return this.run(requestId, req, () => this.api.setRetentionPolicy(auth, integration(req, requestId), body ?? {}, requestId));
  }

  @Get('availability')
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_READ)
  availability(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string) {
    return this.run(requestId, req, () => this.api.availability(auth, integration(req, requestId), requestId));
  }

  @Post('envelopes')
  @HttpCode(HttpStatus.CREATED)
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_CREATE)
  create(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string, @Body() body: CreateBody) {
    return this.once(req, auth, requestId, 'envelopes.create', body ?? {}, 201, () => this.api.create(auth, integration(req, requestId), body ?? {}, requestId));
  }

  // Public API Phase 1 (R-3) — list, templates, create from a template, recipients, documents.
  @Get('envelopes')
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_READ)
  list(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string, @Query() query: ListQuery) {
    return this.run(requestId, req, () => this.api.list(auth, integration(req, requestId), query ?? {}, requestId));
  }

  @Get('templates')
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_CREATE)
  templates(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string) {
    return this.run(requestId, req, () => this.api.listTemplates(auth, integration(req, requestId), requestId));
  }

  @Post('envelopes/from-template')
  @HttpCode(HttpStatus.CREATED)
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_CREATE)
  fromTemplate(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string, @Body() body: FromTemplateBody) {
    return this.once(req, auth, requestId, 'envelopes.from-template', body ?? {}, 201, () => this.api.createFromTemplate(auth, integration(req, requestId), body ?? {}, requestId));
  }

  @Put('envelopes/:id/recipients')
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_CREATE)
  recipients(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string, @Param('id') id: string, @Body() body: { signers?: unknown }) {
    return this.run(requestId, req, () => this.api.replaceRecipients(auth, integration(req, requestId), id, body ?? {}, requestId));
  }

  @Post('envelopes/:id/documents')
  @HttpCode(HttpStatus.CREATED)
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_CREATE)
  addDocument(
    @AuthContext() auth: AuthContextType,
    @Req() req: SignApiRequest,
    @RequestId() requestId: string,
    @Param('id') id: string,
    @Body() body: { title?: unknown; filename?: unknown; content_base64?: unknown },
  ) {
    return this.once(req, auth, requestId, `envelopes.${id}.documents`, body ?? {}, 201, () => this.api.addDocument(auth, integration(req, requestId), id, body ?? {}, requestId));
  }

  // Declared before `:id` so the literal path is not shadowed.
  @Get('envelopes/for-document')
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_READ)
  forDocument(
    @AuthContext() auth: AuthContextType,
    @Req() req: SignApiRequest,
    @RequestId() requestId: string,
    @Query('document_ref') documentRef?: string,
    @Query('document_revision_ref') revisionRef?: string,
  ) {
    if (typeof documentRef !== 'string' || typeof revisionRef !== 'string') {
      throw new AramoError('VALIDATION_ERROR', 'document_ref and document_revision_ref are required', 400, { requestId });
    }
    return this.run(requestId, req, () => this.api.forDocument(auth, integration(req, requestId), documentRef, revisionRef, requestId));
  }

  @Get('envelopes/:id')
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_READ)
  get(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string, @Param('id') id: string) {
    return this.run(requestId, req, () => this.api.get(auth, integration(req, requestId), id, requestId));
  }

  @Get('envelopes/:id/evidence')
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_READ)
  evidence(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string, @Param('id') id: string) {
    return this.run(requestId, req, () => this.api.evidence(auth, integration(req, requestId), id, requestId));
  }

  @Get('envelopes/:id/executed')
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_READ)
  executed(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string, @Param('id') id: string) {
    return this.run(requestId, req, () => this.api.executed(auth, integration(req, requestId), id, requestId));
  }

  @Post('envelopes/:id/send')
  @HttpCode(HttpStatus.OK)
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_SEND)
  send(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string, @Param('id') id: string) {
    return this.once(req, auth, requestId, `envelopes.${id}.send`, {}, 200, () => this.api.send(auth, integration(req, requestId), id, requestId));
  }

  @Post('envelopes/:id/remind')
  @HttpCode(HttpStatus.OK)
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_SEND)
  remind(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string, @Param('id') id: string, @Body() body: { signer_id?: unknown } = {}) {
    return this.once(req, auth, requestId, `envelopes.${id}.remind`, body ?? {}, 200, () => this.api.remind(auth, integration(req, requestId), id, requestId, body?.signer_id));
  }

  @Post('envelopes/:id/void')
  @HttpCode(HttpStatus.OK)
  @SignApiBoundary(ESIGN_SCOPE.ENVELOPE_SEND)
  void(@AuthContext() auth: AuthContextType, @Req() req: SignApiRequest, @RequestId() requestId: string, @Param('id') id: string, @Body() body: { reason?: unknown }) {
    return this.once(req, auth, requestId, `envelopes.${id}.void`, body ?? {}, 200, () => this.api.void(auth, integration(req, requestId), id, body?.reason, requestId));
  }
}
