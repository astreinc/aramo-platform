import { Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { DOCUMENTS_S2S_SECRET_ENV, buildDocumentTypeRequest, isDocumentTypeRefV1 } from '@aramo/documents-contracts';

import { type DocumentTypeRef, type DocumentTypeRefReader } from './document-type-ref.port.js';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the ATS side of the
// document-type read of documents-service's internal contract (GET /internal/documents/document-types/
// {id}), signed `aramo-documents-s2s-v1` with DOCUMENTS_S2S_SIGNING_SECRET, at DOCUMENTS_SERVICE_URL
// (default http://documents-service:3006, private network) — the same service URL, secret and fail-closed
// rule as the ATS's approved-template client (apps/ats-service/src/rtr/documents-template.client.ts).
// 404 ⇒ null (unknown id). Unconfigured, unreachable, any other refusal or a malformed answer ⇒ 503
// DOCUMENTS_SERVICE_UNAVAILABLE, before anything is written.

const DOCUMENTS_SERVICE_URL_ENV = 'DOCUMENTS_SERVICE_URL';
const DEFAULT_DOCUMENTS_SERVICE_URL = 'http://documents-service:3006';
const TIMEOUT_MS = 10_000;

export type DocumentTypeRefFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

@Injectable()
export class DocumentTypeRefHttpClient implements DocumentTypeRefReader {
  private readonly logger = new Logger(DocumentTypeRefHttpClient.name);

  constructor(
    private readonly fetchFn: DocumentTypeRefFetch = (url, init) => fetch(url, init),
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async documentTypeRef(input: { document_type_id: string; requestId: string }): Promise<DocumentTypeRef | null> {
    const secret = this.env[DOCUMENTS_S2S_SECRET_ENV];
    if (secret === undefined || secret.length === 0) throw unavailable('not_configured', input.requestId);
    const req = buildDocumentTypeRequest({
      baseUrl: this.env[DOCUMENTS_SERVICE_URL_ENV] ?? DEFAULT_DOCUMENTS_SERVICE_URL,
      document_type_id: input.document_type_id,
      secret,
      nowSec: Math.floor(Date.now() / 1000),
    });
    let res: Awaited<ReturnType<DocumentTypeRefFetch>>;
    try {
      res = await this.fetchFn(req.url, { method: req.method, headers: req.headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      this.logger.warn(`document-type contract unreachable (fail closed): ${e instanceof Error ? e.message : 'error'}`);
      throw unavailable('documents_unreachable', input.requestId);
    }
    if (res.status === 404) return null;
    if (!res.ok) {
      this.logger.warn(`document-type contract refused (fail closed): status ${res.status}`);
      throw unavailable('documents_unreachable', input.requestId);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    if (!isDocumentTypeRefV1(body)) throw unavailable('documents_malformed', input.requestId);
    return { id: body.id, key: body.key, name: body.name };
  }
}

function unavailable(reason: string, requestId: string): AramoError {
  return new AramoError('DOCUMENTS_SERVICE_UNAVAILABLE', 'The document type could not be read. Nothing was saved. Try again in a moment.', 503, {
    requestId,
    details: { reason },
  });
}
