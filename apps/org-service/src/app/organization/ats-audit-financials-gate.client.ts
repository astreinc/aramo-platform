import { Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuditFinancialsGate } from '@aramo/identity';
import {
  ATS_AUDIT_FINANCIALS_PATH,
  isAtsAuditFinancialsResponseV1,
  orgS2sKey,
  signOrgServiceRequest,
} from '@aramo/org-connections';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED M-4 — the financials-audit gate,
// decoupled: org-service never reads ATS tables. It asks ats-service over the private network
// (GET /internal/ats/settings/audit-financials, aramo-org-s2s-v2 signed as caller `org` with
// ORG_TO_ATS_S2S_KEY — Phase 3 Amendment A2-1) and FAILS CLOSED: an unreachable,
// unconfigured or malformed answer refuses the role change (503 ORG_SERVICE_UNAVAILABLE, "try
// again") — never allows it by mistake. Same rule as before the move (Settings S4): the grant is
// refused unless the ATS setting is on.

export const ATS_SERVICE_URL_ENV = 'ATS_SERVICE_URL';
const DEFAULT_ATS_SERVICE_URL = 'http://ats-service:3000';
const TIMEOUT_MS = 5_000;

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

@Injectable()
export class AtsAuditFinancialsGateClient implements AuditFinancialsGate {
  private readonly logger = new Logger(AtsAuditFinancialsGateClient.name);

  // Replaceable in tests (no DI token needed: Nest constructs this class with no arguments).
  fetchFn: FetchFn = (url, init) => fetch(url, init);

  async isFinancialsAuditEnabled(tenantId: string): Promise<boolean> {
    const secret = orgS2sKey('org');
    if (secret === undefined) throw this.unavailable('not_configured');
    const base = (process.env[ATS_SERVICE_URL_ENV] ?? DEFAULT_ATS_SERVICE_URL).replace(/\/+$/, '');
    const url = `${base}${ATS_AUDIT_FINANCIALS_PATH}?tenant_id=${encodeURIComponent(tenantId)}`;
    const headers = signOrgServiceRequest({ method: 'GET', url, caller: 'org', secret, nowSec: Math.floor(Date.now() / 1000) });
    let body: unknown;
    try {
      const res = await this.fetchFn(url, { method: 'GET', headers: { ...headers, accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`status ${res.status}`);
      body = await res.json();
    } catch (e) {
      this.logger.warn(`financials-audit read failed (fail closed): ${e instanceof Error ? e.message : 'error'}`);
      throw this.unavailable('ats_unreachable');
    }
    if (!isAtsAuditFinancialsResponseV1(body)) throw this.unavailable('ats_malformed');
    return body.enabled;
  }

  private unavailable(reason: string): AramoError {
    return new AramoError('ORG_SERVICE_UNAVAILABLE', 'The organization settings could not be checked. Try again in a moment.', 503, {
      requestId: 'org-service',
      details: { reason },
    });
  }
}
