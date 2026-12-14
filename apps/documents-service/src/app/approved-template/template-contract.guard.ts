import { type CanActivate, type ExecutionContext, Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError } from '@aramo/common';
import {
  DOCUMENTS_S2S_SECRET_ENV,
  DOCUMENTS_S2S_SIGNATURE_HEADER,
  DOCUMENTS_S2S_TIMESTAMP_HEADER,
  ESIGN_S2S_SIGNATURE_HEADER,
  ESIGN_S2S_TIMESTAMP_HEADER,
  verifyDocumentsServiceRequest,
  verifyEsignServiceRequest,
  type ApprovedTemplateProduct,
} from '@aramo/documents-contracts';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 — who may call the
// approved-template contract (private network only; nginx exposes no /internal/ location):
//   - the ATS, signed `aramo-documents-s2s-v1` (DOCUMENTS_S2S_SIGNING_SECRET) ⇒ caller product `ats`;
//   - Aramo Sign, signed with its existing `aramo-sign-s2s-v1` (SIGN_WEBHOOK_SIGNING_SECRET) ⇒ `sign`.
// ONE contract both products can use. Verification is strict for both schemes (method, exact path,
// normalized query, ±300 s, constant time); the Sign log-mode compatibility setting of the older
// Sign routes does NOT apply to this new route. The verified caller is recorded on the request so
// the controller binds the product asked for to the caller (a product reads only its own templates).
//
// Outcomes: the presented scheme's secret unset ⇒ 503 (DOCUMENTS_SERVICE_UNAVAILABLE for the
// documents scheme, ESIGN_SERVICE_AUTH_UNAVAILABLE for the Sign scheme — fail closed); any other
// failure ⇒ 401 AUTH_REQUIRED.

export const TEMPLATE_CONTRACT_CALLER = 'aramoTemplateContractCaller';

export type TemplateContractRequest = Request & { requestId?: string; [TEMPLATE_CONTRACT_CALLER]?: ApprovedTemplateProduct };

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

@Injectable()
export class TemplateContractGuard implements CanActivate {
  private readonly logger = new Logger(TemplateContractGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<TemplateContractRequest>();
    const requestId = req.requestId ?? 'unknown';
    const raw = req.originalUrl ?? req.url;
    const q = raw.indexOf('?');
    const path = q === -1 ? raw : raw.slice(0, q);
    const rawQuery = q === -1 ? '' : raw.slice(q + 1);
    const nowSec = Math.floor(Date.now() / 1000);

    const docsSig = firstHeader(req.headers[DOCUMENTS_S2S_SIGNATURE_HEADER]);
    if (docsSig !== undefined) {
      const secret = process.env[DOCUMENTS_S2S_SECRET_ENV];
      if (secret === undefined || secret.length === 0) {
        throw new AramoError('DOCUMENTS_SERVICE_UNAVAILABLE', 'documents service request authentication is not configured', 503, {
          requestId,
          details: { reason: 'not_configured' },
        });
      }
      const verdict = verifyDocumentsServiceRequest({
        method: req.method,
        path,
        rawQuery,
        timestampHeader: firstHeader(req.headers[DOCUMENTS_S2S_TIMESTAMP_HEADER]),
        signatureHeader: docsSig,
        secret,
        nowSec,
      });
      if (verdict.ok) {
        req[TEMPLATE_CONTRACT_CALLER] = 'ats';
        return true;
      }
      this.logger.warn(`refused documents service request ${req.method} ${path}: ${verdict.reason}`);
      throw new AramoError('AUTH_REQUIRED', 'documents service request signature required', 401, { requestId });
    }

    const signSig = firstHeader(req.headers[ESIGN_S2S_SIGNATURE_HEADER]);
    if (signSig !== undefined) {
      const secret = process.env['SIGN_WEBHOOK_SIGNING_SECRET'];
      if (secret === undefined || secret.length === 0) {
        throw new AramoError('ESIGN_SERVICE_AUTH_UNAVAILABLE', 'sign-service request authentication is not configured', 503, { requestId });
      }
      const verdict = verifyEsignServiceRequest({
        method: req.method,
        path,
        rawQuery,
        timestampHeader: firstHeader(req.headers[ESIGN_S2S_TIMESTAMP_HEADER]),
        signatureHeader: signSig,
        secret,
        nowSec,
      });
      if (verdict.ok) {
        req[TEMPLATE_CONTRACT_CALLER] = 'sign';
        return true;
      }
      this.logger.warn(`refused sign-service template contract request ${req.method} ${path}: ${verdict.reason}`);
    }
    throw new AramoError('AUTH_REQUIRED', 'service request signature required', 401, { requestId });
  }
}
