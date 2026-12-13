import { Body, Controller, Header, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { ORG_S2S_BODY_DIGEST_PARAM, orgS2sBodyDigest, type OrgMicrosoftTokenResponseV1 } from '@aramo/org-connections';

import { OrgMicrosoftConnectionService } from './microsoft-connection.service.js';
import { OrgS2sRequestGuard } from './org-service-request.guard.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 — the token endpoint for products
// (Sign): POST /internal/org/microsoft/token?body_sha256=<hex> (literal = ORG_MICROSOFT_TOKEN_PATH),
// private network only, never proxied by nginx. Authenticated by `aramo-org-s2s-v1`
// (OrgS2sRequestGuard); the JSON body { tenant_id, product: 'sign' } is bound by the signed
// body_sha256 (the aramo-sign-s2s-v1 studio precedent), so a captured request cannot be replayed
// with another tenant and the whole request is stale after ±300 s. Answers an app-only Graph token
// for a CONNECTED connection with sign_enabled, from the in-memory cache when still valid.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('internal/org/microsoft/token')
@UseGuards(OrgS2sRequestGuard)
export class OrgMicrosoftInternalTokenController {
  constructor(private readonly service: OrgMicrosoftConnectionService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async token(@Body() body: unknown, @Query(ORG_S2S_BODY_DIGEST_PARAM) digest: string | undefined, @RequestId() requestId: string): Promise<OrgMicrosoftTokenResponseV1> {
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new AramoError('VALIDATION_ERROR', `${ORG_S2S_BODY_DIGEST_PARAM} is required`, 400, { requestId, details: { reason: 'missing_body_digest', field: ORG_S2S_BODY_DIGEST_PARAM } });
    }
    if (orgS2sBodyDigest(body ?? {}) !== digest) {
      throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
    }
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const tenantId = b['tenant_id'];
    if (typeof tenantId !== 'string' || !UUID.test(tenantId) || b['product'] !== 'sign' || Object.keys(b).length !== 2) {
      throw new AramoError('VALIDATION_ERROR', 'body must be { tenant_id: <uuid>, product: "sign" }', 400, { requestId, details: { reason: 'invalid_body' } });
    }
    return this.service.mintToken(tenantId, requestId);
  }
}
