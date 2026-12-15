import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, UseFilters } from '@nestjs/common';
import { AramoError, AramoExceptionFilter, RequestId } from '@aramo/common';
import { AuthContext, type AuthContextType } from '@aramo/auth';
import { ESIGN_SCOPE, EsignSenderBoundary } from '@aramo/identity-contracts';
import { SignUserGrantRepository } from '@aramo/sign';

import { toHttp } from '../esign-http.controller.js';

import { SignOAuthAuthorizeService, type AuthorizeParams } from './oauth-authorize.service.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-2 and R-11 — the signed-in user's side
// of third-party authorization: the consent page's two calls, and Connected apps (the user's
// own grants, with Disconnect). Every Sign role holds sign:envelope:read, so every Sign user
// can reach these; what an application may do is decided per request by the service.

@Controller('v1/sign/oauth/authorize')
@UseFilters(AramoExceptionFilter)
export class SignOAuthAuthorizeController {
  constructor(private readonly authorize: SignOAuthAuthorizeService) {}

  private async run<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get()
  @EsignSenderBoundary(ESIGN_SCOPE.ENVELOPE_READ)
  describe(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Query() query: AuthorizeParams) {
    return this.run(requestId, () => this.authorize.describe(auth, query ?? {}, requestId));
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @EsignSenderBoundary(ESIGN_SCOPE.ENVELOPE_READ)
  decide(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Body() body: AuthorizeParams & { decision?: unknown }) {
    return this.run(requestId, () => this.authorize.decide(auth, body ?? {}, requestId));
  }
}

@Controller('v1/sign/me/connected-apps')
@UseFilters(AramoExceptionFilter)
export class SignConnectedAppsController {
  constructor(private readonly grants: SignUserGrantRepository) {}

  @Get()
  @EsignSenderBoundary(ESIGN_SCOPE.ENVELOPE_READ)
  async list(@AuthContext() auth: AuthContextType) {
    const rows = await this.grants.listForUser(auth.tenant_id, auth.sub);
    return {
      items: rows
        .filter((g) => g.installation.status === 'ACTIVE')
        .map((g) => ({
          id: g.id,
          application: { name: g.application.name, publisher: g.application.publisher },
          scopes: g.scopes,
          created_at: g.created_at.toISOString(),
          last_used_at: g.last_used_at?.toISOString() ?? null,
        })),
    };
  }

  @Post(':id/disconnect')
  @HttpCode(HttpStatus.OK)
  @EsignSenderBoundary(ESIGN_SCOPE.ENVELOPE_READ)
  async disconnect(@AuthContext() auth: AuthContextType, @RequestId() requestId: string, @Param('id') id: string) {
    const ok = /^[0-9a-f-]{36}$/i.test(id) && (await this.grants.revokeForUser(auth.tenant_id, auth.sub, id));
    if (!ok) throw new AramoError('NOT_FOUND', 'No such connected app', 404, { requestId });
    return { disconnected: true };
  }
}
