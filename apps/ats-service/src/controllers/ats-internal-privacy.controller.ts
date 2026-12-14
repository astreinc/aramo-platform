import { type CanActivate, Controller, type ExecutionContext, Get, Header, Injectable, Logger, Query, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, RequestId } from '@aramo/common';
import { DocumentsRepository } from '@aramo/ats-documents';
import {
  ATS_PRIVACY_S2S_SECRET_ENV,
  ATS_PRIVACY_S2S_SIGNATURE_HEADER,
  ATS_PRIVACY_S2S_TIMESTAMP_HEADER,
  type AtsDocumentLegalHoldsV1,
  verifyAtsPrivacyRequest,
} from '@aramo/documents-contracts';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-5 — the private ATS privacy
// read API. The ATS owns its document data (ats_documents); platform-admin's privacy inspector asks
// here how many of a tenant's ATS document artifacts are under legal hold instead of reading
// another service's schema. Private network only (nginx exposes no /internal/ location), signed
// `aramo-ats-privacy-s2s-v1` with ATS_PRIVACY_S2S_SIGNING_SECRET (method, exact path, the tenant_id
// query and the timestamp are signed, so a captured request cannot be re-targeted to another tenant).
// Fails closed: no secret ⇒ 503 ATS_SERVICE_UNAVAILABLE; a missing or wrong signature ⇒ 401.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

@Injectable()
export class AtsPrivacyRequestGuard implements CanActivate {
  private readonly logger = new Logger(AtsPrivacyRequestGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request & { requestId?: string }>();
    const requestId = req.requestId ?? 'unknown';
    const secret = process.env[ATS_PRIVACY_S2S_SECRET_ENV];
    if (secret === undefined || secret.length === 0) {
      throw new AramoError('ATS_SERVICE_UNAVAILABLE', 'ATS privacy request authentication is not configured', 503, { requestId, details: { reason: 'not_configured' } });
    }
    const raw = req.originalUrl ?? req.url;
    const q = raw.indexOf('?');
    const path = q === -1 ? raw : raw.slice(0, q);
    const verdict = verifyAtsPrivacyRequest({
      method: req.method,
      path,
      rawQuery: q === -1 ? '' : raw.slice(q + 1),
      timestampHeader: firstHeader(req.headers[ATS_PRIVACY_S2S_TIMESTAMP_HEADER]),
      signatureHeader: firstHeader(req.headers[ATS_PRIVACY_S2S_SIGNATURE_HEADER]),
      secret,
      nowSec: Math.floor(Date.now() / 1000),
    });
    if (verdict.ok) return true;
    this.logger.warn(`refused ATS privacy request ${req.method} ${path}: ${verdict.reason}`);
    throw new AramoError('AUTH_REQUIRED', 'ATS privacy request signature required', 401, { requestId });
  }
}

// The literal path equals @aramo/documents-contracts ATS_DOCUMENT_LEGAL_HOLDS_PATH (contract parity needs a literal).
@Controller('internal/ats/privacy/legal-holds')
@UseGuards(AtsPrivacyRequestGuard)
export class AtsInternalPrivacyController {
  constructor(private readonly documents: DocumentsRepository) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async legalHolds(@Query('tenant_id') tenantId: string | undefined, @RequestId() requestId: string): Promise<AtsDocumentLegalHoldsV1> {
    if (tenantId === undefined || !UUID.test(tenantId)) {
      throw new AramoError('VALIDATION_ERROR', 'tenant_id is required', 400, { requestId, details: { reason: 'invalid_tenant_id', field: 'tenant_id' } });
    }
    return { tenant_id: tenantId, document_artifacts_on_legal_hold: await this.documents.countArtifactsOnLegalHold(tenantId) };
  }
}
