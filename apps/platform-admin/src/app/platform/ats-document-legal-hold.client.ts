import { Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  ATS_PRIVACY_S2S_SECRET_ENV,
  buildAtsDocumentLegalHoldsRequest,
  isAtsDocumentLegalHoldsV1,
} from '@aramo/documents-contracts';
import type { AtsDocumentLegalHoldReader } from '@aramo/identity';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-5 — platform-admin's ONE
// client of the private ATS privacy read API (GET /internal/ats/privacy/legal-holds, signed
// aramo-ats-privacy-s2s-v1 with ATS_PRIVACY_S2S_SIGNING_SECRET, at ATS_SERVICE_URL, default
// http://ats-service:3000). The privacy inspector's 'platform' scope gets the tenant's ATS document
// legal holds ONLY through it — platform-admin reads no ATS or documents table.
//
// Fails CLOSED: an unconfigured secret, an unreachable ATS, a non-2xx or a malformed body ⇒ 503
// ATS_SERVICE_UNAVAILABLE (the inspector reports the source as unreadable, never as "no hold").

export const ATS_SERVICE_URL_ENV = 'ATS_SERVICE_URL';
export const DEFAULT_ATS_SERVICE_URL = 'http://ats-service:3000';
// The Nest token the platform module binds the reader under (a test overrides it).
export const ATS_DOCUMENT_LEGAL_HOLD_READER = 'ATS_DOCUMENT_LEGAL_HOLD_READER';
const TIMEOUT_MS = 5_000;

export type AtsPrivacyFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class AtsDocumentLegalHoldHttpClient implements AtsDocumentLegalHoldReader {
  private readonly logger = new Logger(AtsDocumentLegalHoldHttpClient.name);

  constructor(
    private readonly fetchFn: AtsPrivacyFetch = (url, init) => fetch(url, init),
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async countOnLegalHold(tenant_id: string): Promise<number> {
    const secret = this.env[ATS_PRIVACY_S2S_SECRET_ENV];
    if (secret === undefined || secret.length === 0) throw unavailable('not_configured');
    const baseUrl = this.env[ATS_SERVICE_URL_ENV] ?? DEFAULT_ATS_SERVICE_URL;
    const req = buildAtsDocumentLegalHoldsRequest({ baseUrl, tenant_id, secret, nowSec: Math.floor(Date.now() / 1000) });
    let body: unknown;
    try {
      const res = await this.fetchFn(req.url, { method: req.method, headers: req.headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`status ${res.status}`);
      body = await res.json();
    } catch (e) {
      this.logger.warn(`ATS legal-hold read failed (fail closed): ${e instanceof Error ? e.message : 'error'}`);
      throw unavailable('ats_unreachable');
    }
    if (!isAtsDocumentLegalHoldsV1(body) || body.tenant_id !== tenant_id) throw unavailable('ats_malformed');
    return body.document_artifacts_on_legal_hold;
  }
}

function unavailable(reason: string): AramoError {
  return new AramoError('ATS_SERVICE_UNAVAILABLE', 'The ATS legal holds could not be read. Try again in a moment.', 503, {
    requestId: 'platform-privacy-inspector',
    details: { reason },
  });
}
