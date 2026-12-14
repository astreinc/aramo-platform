import { type CanActivate, type ExecutionContext, Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError } from '@aramo/common';
import {
  ORG_S2S_SECRET_ENV,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  verifyOrgServiceRequest,
} from '@aramo/org-connections';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4 — org-service's verifier for
// `aramo-org-s2s-v1` signed requests (the guard pattern of ats-service's OrgServiceRequestGuard,
// /internal/ats/settings/audit-financials). Method, exact path, the normalized query and the
// timestamp (±300 s) are verified in constant time with ORG_S2S_SIGNING_SECRET. Unset secret ⇒ 503
// (fail closed). /internal/ is never exposed by nginx (no location proxies it).

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

@Injectable()
export class OrgS2sRequestGuard implements CanActivate {
  private readonly logger = new Logger(OrgS2sRequestGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request & { requestId?: string }>();
    const requestId = req.requestId ?? 'unknown';
    const secret = process.env[ORG_S2S_SECRET_ENV];
    if (secret === undefined || secret.length === 0) {
      throw new AramoError('ORG_SERVICE_UNAVAILABLE', 'organization service request authentication is not configured', 503, { requestId, details: { reason: 'not_configured' } });
    }
    const raw = req.originalUrl ?? req.url;
    const q = raw.indexOf('?');
    const path = q === -1 ? raw : raw.slice(0, q);
    const verdict = verifyOrgServiceRequest({
      method: req.method,
      path,
      rawQuery: q === -1 ? '' : raw.slice(q + 1),
      timestampHeader: firstHeader(req.headers[ORG_S2S_TIMESTAMP_HEADER]),
      signatureHeader: firstHeader(req.headers[ORG_S2S_SIGNATURE_HEADER]),
      secret,
      nowSec: Math.floor(Date.now() / 1000),
    });
    if (verdict.ok) return true;
    this.logger.warn(`refused organization service request ${req.method} ${path}: ${verdict.reason}`);
    throw new AramoError('AUTH_REQUIRED', 'organization service request signature required', 401, { requestId });
  }
}
