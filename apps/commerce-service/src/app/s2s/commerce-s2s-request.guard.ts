import { type CanActivate, type ExecutionContext, Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError } from '@aramo/common';
import {
  COMMERCE_S2S_CALLER_HEADER,
  COMMERCE_S2S_SIGNATURE_HEADER,
  COMMERCE_S2S_TIMESTAMP_HEADER,
  commerceS2sKey,
  commerceS2sRefusalStatus,
  commerceS2sRouteCallers,
  verifyCommerceServiceRequest,
  type CommerceS2sCaller,
} from '@aramo/commerce-contracts';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-2 — commerce-service's verifier for `aramo-commerce-s2s-v1`
// signed requests on its /internal/commerce/ routes (the OrgS2sRequestGuard precedent).
//
//   1. The declared caller (x-aramo-commerce-s2s-caller) must be one this route lists
//      (@aramo/commerce-contracts COMMERCE_S2S_ROUTE_CALLERS, looked up by the exact path). An unknown
//      caller, or a caller not on the list, is refused 403 BEFORE the signature is checked.
//   2. The key is picked BY THE DECLARED CALLER: COMMERCE_S2S_KEY_ATS / _SIGN / _ORG / _DOCUMENTS /
//      _PLATFORM.
//   3. Caller, method, exact path, the normalized query and the timestamp (±300 s) are verified in
//      constant time; anything else is 401. An unset key ⇒ 503 (commerce-service also refuses to
//      boot without its keys — main.ts assertCommerceS2sKeys).
// /internal/ is never exposed by nginx (no location proxies it).

/** The request property the guard sets to the VERIFIED caller. */
export const COMMERCE_S2S_VERIFIED_CALLER = 'commerceS2sVerifiedCaller';

/** The caller the guard verified on this request (throws if the guard did not run: a wiring defect). */
export function verifiedCommerceS2sCaller(req: Request): CommerceS2sCaller {
  const c = (req as unknown as Record<string, unknown>)[COMMERCE_S2S_VERIFIED_CALLER];
  if (typeof c !== 'string') throw new Error('commerce S2S caller not verified on this request');
  return c as CommerceS2sCaller;
}

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

@Injectable()
export class CommerceS2sRequestGuard implements CanActivate {
  private readonly logger = new Logger(CommerceS2sRequestGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request & { requestId?: string }>();
    const requestId = req.requestId ?? 'unknown';
    const raw = req.originalUrl ?? req.url;
    const q = raw.indexOf('?');
    const path = q === -1 ? raw : raw.slice(0, q);
    const verdict = verifyCommerceServiceRequest({
      method: req.method,
      path,
      rawQuery: q === -1 ? '' : raw.slice(q + 1),
      callerHeader: firstHeader(req.headers[COMMERCE_S2S_CALLER_HEADER]),
      timestampHeader: firstHeader(req.headers[COMMERCE_S2S_TIMESTAMP_HEADER]),
      signatureHeader: firstHeader(req.headers[COMMERCE_S2S_SIGNATURE_HEADER]),
      allowedCallers: commerceS2sRouteCallers(path),
      keyFor: (caller) => commerceS2sKey(caller),
      nowSec: Math.floor(Date.now() / 1000),
    });
    if (verdict.ok) {
      (req as unknown as Record<string, unknown>)[COMMERCE_S2S_VERIFIED_CALLER] = verdict.caller;
      return true;
    }
    this.logger.warn(`refused commerce service request ${req.method} ${path}: ${verdict.reason}`);
    const status = commerceS2sRefusalStatus(verdict.reason);
    if (status === 503) {
      throw new AramoError('COMMERCE_SERVICE_UNAVAILABLE', 'commerce service request authentication is not configured', 503, { requestId, details: { reason: 'not_configured' } });
    }
    if (status === 403) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'this service may not call this commerce route', 403, { requestId, details: { reason: 'caller_not_allowed' } });
    }
    throw new AramoError('AUTH_REQUIRED', 'commerce service request signature required', 401, { requestId });
  }
}
