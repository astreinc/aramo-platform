import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  buildOrgMicrosoftConnectionRequest,
  isOrgMicrosoftConnectionV1,
  orgS2sKey,
  type OrgMicrosoftConnectionV1,
  type OrgMicrosoftReaderV1,
} from '@aramo/org-connections';

import { ORG_SERVICE_DEFAULT_URL, ORG_SERVICE_URL_ENV } from './org-microsoft-token.client.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Amendment-A2-Close-Out-v1_0-LOCKED A2-2 (D-2 (a)) — Sign reads
// the organization's Microsoft 365 connection through org-service's signed, contract-tested route,
// never from org_integration (sign-service holds no grant there any more, A2-3):
//
//   GET /internal/org/microsoft/connection?tenant_id=<uuid>   aramo-org-s2s-v2, caller `sign`,
//                                                             ORG_S2S_KEY_SIGN (private network only)
//
// It implements the unchanged port OrgMicrosoftReaderV1 (ORG_MICROSOFT_READER_V1), so
// SignSharePointService does not change: 200 ⇒ the OrgMicrosoftConnectionV1 (shape-checked),
// 404 ⇒ null (no connection, what the in-process port answered). Anything else — an unset key,
// org-service unreachable, a refusal, a malformed answer — fails CLOSED (503 ORG_SERVICE_UNAVAILABLE);
// it is never read as "not connected" by mistake, and nothing is cached: every read is live.
// The request is built by the ONE helper the Pact consumer `sign-org-microsoft-connection` uses.

export const ORG_CONNECTION_FETCH = 'ORG_CONNECTION_FETCH';
export const ORG_CONNECTION_ENV = 'ORG_CONNECTION_ENV';
const TIMEOUT_MS = 10_000;

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

function unavailable(reason: string): AramoError {
  return new AramoError('ORG_SERVICE_UNAVAILABLE', 'The Microsoft 365 connection could not be read. Try again in a moment.', 503, {
    requestId: 'sign-service',
    details: { reason },
  });
}

@Injectable()
export class OrgMicrosoftConnectionClient implements OrgMicrosoftReaderV1 {
  private readonly logger = new Logger(OrgMicrosoftConnectionClient.name);
  private readonly fetchFn: FetchLike;
  private readonly env: NodeJS.ProcessEnv;

  constructor(@Optional() @Inject(ORG_CONNECTION_FETCH) fetchFn?: FetchLike, @Optional() @Inject(ORG_CONNECTION_ENV) env?: NodeJS.ProcessEnv) {
    this.fetchFn = fetchFn ?? ((url, init) => fetch(url, init));
    this.env = env ?? process.env;
  }

  private baseUrl(): string {
    const raw = (this.env[ORG_SERVICE_URL_ENV] ?? '').trim();
    return (raw === '' ? ORG_SERVICE_DEFAULT_URL : raw).replace(/\/+$/, '');
  }

  async connection(tenant_id: string, now: Date = new Date()): Promise<OrgMicrosoftConnectionV1 | null> {
    const secret = orgS2sKey('sign', this.env);
    if (secret === undefined) throw unavailable('not_configured');
    const req = buildOrgMicrosoftConnectionRequest({ baseUrl: this.baseUrl(), tenant_id, secret, nowSec: Math.floor(now.getTime() / 1000) });
    let res: Response;
    try {
      res = await this.fetchFn(req.url, { method: req.method, headers: req.headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      this.logger.warn(`organization Microsoft connection read failed (fail closed): ${e instanceof Error ? e.message : 'error'}`);
      throw unavailable('org_unreachable');
    }
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.status === 404) {
      const reason = (body as { error?: { details?: { reason?: unknown } } } | null)?.error?.details?.reason;
      if (reason === 'not_connected') return null;
      throw unavailable('org_unreachable');
    }
    if (!res.ok) {
      this.logger.warn(`organization Microsoft connection read refused (fail closed): status ${res.status}`);
      throw unavailable('org_unreachable');
    }
    if (!isOrgMicrosoftConnectionV1(body)) throw unavailable('org_malformed');
    return body;
  }
}
