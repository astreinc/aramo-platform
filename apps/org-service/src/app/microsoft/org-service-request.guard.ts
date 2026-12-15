import { type CanActivate, type ExecutionContext, Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError } from '@aramo/common';
import {
  ORG_S2S_CALLER_HEADER,
  ORG_S2S_SIGNATURE_HEADER,
  ORG_S2S_TIMESTAMP_HEADER,
  orgS2sKey,
  orgS2sRefusalStatus,
  orgS2sRouteCallers,
  verifyOrgServiceRequest,
  type OrgS2sCaller,
} from '@aramo/org-connections';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-4, Amendment A2-1 (LOCKED) —
// org-service's verifier for `aramo-org-s2s-v2` signed requests on its /internal/org/ routes.
//
//   1. The declared caller (x-aramo-org-s2s-caller) must be one this route lists
//      (@aramo/org-connections ORG_S2S_ROUTE_CALLERS, looked up by the exact path). An unknown
//      caller, or a caller not on the list, is refused 403 BEFORE the signature is checked.
//   2. The key is picked BY THE DECLARED CALLER: ORG_S2S_KEY_SIGN / ORG_S2S_KEY_ATS /
//      ORG_S2S_KEY_DOCUMENTS / ORG_S2S_KEY_AUTH / ORG_S2S_KEY_PLATFORM (D-7(b) S1). org-service never verifies with the org → ATS key.
//   3. Caller, method, exact path, the normalized query and the timestamp (±300 s) are verified in
//      constant time; anything else is 401. An unset key ⇒ 503 (org-service also refuses to boot
//      without its keys — main.ts assertOrgS2sKeys).
// /internal/ is never exposed by nginx (no location proxies it).

/** The request property the guard sets to the VERIFIED caller (D-7(b) R-4: per-caller command policies). */
export const ORG_S2S_VERIFIED_CALLER = 'orgS2sVerifiedCaller';

/** The caller the guard verified on this request (throws if the guard did not run: a wiring defect). */
export function verifiedOrgS2sCaller(req: Request): Exclude<OrgS2sCaller, 'org'> {
  const c = (req as unknown as Record<string, unknown>)[ORG_S2S_VERIFIED_CALLER];
  if (typeof c !== 'string' || c === 'org') throw new Error('organization S2S caller not verified on this request');
  return c as Exclude<OrgS2sCaller, 'org'>;
}

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/** The keys org-service verifies with: every product caller, never `org` (that key signs org → ATS). */
function productKey(caller: OrgS2sCaller): string | undefined {
  return caller === 'org' ? undefined : orgS2sKey(caller);
}

@Injectable()
export class OrgS2sRequestGuard implements CanActivate {
  private readonly logger = new Logger(OrgS2sRequestGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request & { requestId?: string }>();
    const requestId = req.requestId ?? 'unknown';
    const raw = req.originalUrl ?? req.url;
    const q = raw.indexOf('?');
    const path = q === -1 ? raw : raw.slice(0, q);
    const verdict = verifyOrgServiceRequest({
      method: req.method,
      path,
      rawQuery: q === -1 ? '' : raw.slice(q + 1),
      callerHeader: firstHeader(req.headers[ORG_S2S_CALLER_HEADER]),
      timestampHeader: firstHeader(req.headers[ORG_S2S_TIMESTAMP_HEADER]),
      signatureHeader: firstHeader(req.headers[ORG_S2S_SIGNATURE_HEADER]),
      allowedCallers: orgS2sRouteCallers(path),
      keyFor: productKey,
      nowSec: Math.floor(Date.now() / 1000),
    });
    if (verdict.ok) {
      (req as unknown as Record<string, unknown>)[ORG_S2S_VERIFIED_CALLER] = verdict.caller;
      return true;
    }
    this.logger.warn(`refused organization service request ${req.method} ${path}: ${verdict.reason}`);
    const status = orgS2sRefusalStatus(verdict.reason);
    if (status === 503) {
      throw new AramoError('ORG_SERVICE_UNAVAILABLE', 'organization service request authentication is not configured', 503, { requestId, details: { reason: 'not_configured' } });
    }
    if (status === 403) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'this service may not call this organization route', 403, { requestId, details: { reason: 'caller_not_allowed' } });
    }
    throw new AramoError('AUTH_REQUIRED', 'organization service request signature required', 401, { requestId });
  }
}
