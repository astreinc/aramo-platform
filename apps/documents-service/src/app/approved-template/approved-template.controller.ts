import { Body, Controller, Get, Header, HttpCode, HttpStatus, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import {
  DOCUMENTS_S2S_BODY_DIGEST_PARAM,
  documentsS2sBodyDigest,
  type ApprovedTemplateRequestV1,
  type ApprovedTemplateResponseV1,
  type TemplateVersionProvenanceV1,
} from '@aramo/documents-contracts';
import { ApprovedTemplateService } from '@aramo/documents-runtime';

import { TEMPLATE_CONTRACT_CALLER, TemplateContractGuard, type TemplateContractRequest } from './template-contract.guard.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — the ONE
// approved-template contract (literals = DOCUMENTS_APPROVED_TEMPLATE_PATH / _VERSIONS_PATH):
//   POST internal/documents/templates/approved?body_sha256=<hex>
//   GET  internal/documents/templates/versions/:versionId?tenant_id=<uuid>
// Private network only, never proxied by nginx; TemplateContractGuard authenticates the caller
// (aramo-documents-s2s-v1 ⇒ ats, aramo-sign-s2s-v1 ⇒ sign). The POST body is bound by the signed
// body_sha256. documents-service hands out the approved template; it never receives product data
// and never fills a template here (A1-1).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BODY_KEYS = ['actor_id', 'client_id', 'document_type_id', 'letterhead', 'product', 'tenant_id'];

function bad(message: string, requestId: string, details: Record<string, unknown>): AramoError {
  return new AramoError('VALIDATION_ERROR', message, 400, { requestId, details });
}

function nullableUuid(v: unknown): v is string | null {
  return v === null || (typeof v === 'string' && UUID.test(v));
}

export function parseApprovedTemplateBody(raw: unknown, requestId: string): ApprovedTemplateRequestV1 {
  const b = (typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const keys = Object.keys(b).sort();
  const shapeOk =
    keys.length === BODY_KEYS.length &&
    keys.every((k, i) => k === BODY_KEYS[i]) &&
    typeof b['tenant_id'] === 'string' &&
    UUID.test(b['tenant_id']) &&
    typeof b['document_type_id'] === 'string' &&
    UUID.test(b['document_type_id']) &&
    (b['product'] === 'ats' || b['product'] === 'sign') &&
    nullableUuid(b['client_id']) &&
    typeof b['letterhead'] === 'boolean' &&
    nullableUuid(b['actor_id']);
  if (!shapeOk) {
    throw bad('body must be { tenant_id, document_type_id, product, client_id, letterhead, actor_id }', requestId, { reason: 'invalid_body' });
  }
  return b as unknown as ApprovedTemplateRequestV1;
}

@Controller('internal/documents/templates')
@UseGuards(TemplateContractGuard)
export class ApprovedTemplateController {
  constructor(private readonly service: ApprovedTemplateService) {}

  @Post('approved')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async approved(
    @Body() body: unknown,
    @Query(DOCUMENTS_S2S_BODY_DIGEST_PARAM) digest: string | undefined,
    @Req() req: TemplateContractRequest,
    @RequestId() requestId: string,
  ): Promise<ApprovedTemplateResponseV1> {
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw bad(`${DOCUMENTS_S2S_BODY_DIGEST_PARAM} is required`, requestId, { reason: 'missing_body_digest', field: DOCUMENTS_S2S_BODY_DIGEST_PARAM });
    }
    if (documentsS2sBodyDigest(body ?? {}) !== digest) {
      throw new AramoError('AUTH_REQUIRED', 'request body does not match its signed digest', 401, { requestId });
    }
    const input = parseApprovedTemplateBody(body, requestId);
    // A product reads only templates tagged for itself.
    if (input.product !== req[TEMPLATE_CONTRACT_CALLER]) {
      throw bad('product does not match the calling service', requestId, { reason: 'product_mismatch', field: 'product' });
    }
    return this.service.approved(input, requestId);
  }

  @Get('versions/:versionId')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async version(
    @Param('versionId') versionId: string,
    @Query('tenant_id') tenantId: string | undefined,
    @RequestId() requestId: string,
  ): Promise<TemplateVersionProvenanceV1> {
    if (typeof tenantId !== 'string' || !UUID.test(tenantId)) throw bad('tenant_id must be a uuid', requestId, { reason: 'invalid_tenant_id', field: 'tenant_id' });
    if (!UUID.test(versionId)) throw bad('versionId must be a uuid', requestId, { reason: 'invalid_version_id', field: 'versionId' });
    const p = await this.service.versionProvenance(tenantId, versionId);
    if (p === null) throw new AramoError('TEMPLATE_NOT_FOUND', 'template version not found', 404, { requestId, details: { template_version_id: versionId } });
    return p;
  }
}
