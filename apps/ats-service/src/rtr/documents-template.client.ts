import { Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import {
  DOCUMENTS_S2S_SECRET_ENV,
  buildApprovedTemplateRequest,
  buildTemplateVersionRequest,
  isApprovedTemplateResponseV1,
  isTemplateVersionProvenanceV1,
} from '@aramo/documents-contracts';
import { type LetterheadModel } from '@aramo/documents-rendering';
import { approvedTemplateFromResponse, type ResolvedRtrTemplate } from '@aramo/documents-runtime';

import { RIGHT_TO_REPRESENT_TYPE_ID } from './rtr-constants.js';

// Aramo-Documents-Service-Amendment-A1-Template-And-Org-Contracts-v1_0-LOCKED A1-2 / A1-4 — how the ATS
// gets the approved RTR template: ONLY through documents-service's approved-template contract
// (POST /internal/documents/templates/approved, GET …/versions/{id}), signed `aramo-documents-s2s-v1`
// with DOCUMENTS_S2S_SIGNING_SECRET, at DOCUMENTS_SERVICE_URL (default http://documents-service:3006,
// private network). The ATS reads no template data from `documents` tables or template storage; it
// fills, renders and stores the RTR itself (A1-1).
//
// Fail closed: unconfigured, unreachable, refused for any reason other than a typed template refusal,
// or malformed ⇒ 503 DOCUMENTS_SERVICE_UNAVAILABLE, BEFORE anything is written or sent. documents-
// service's typed refusals pass through with their code, status, message and details unchanged
// (RTR_TEMPLATE_NOT_CONFIGURED / TEMPLATE_SELECTION_REQUIRED 409, RTR_TEMPLATE_CONFIGURATION_INVALID
// 422), as does ORG_SERVICE_UNAVAILABLE 503 (documents-service could not read the tenant logo).

export const DOCUMENTS_SERVICE_URL_ENV = 'DOCUMENTS_SERVICE_URL';
export const DEFAULT_DOCUMENTS_SERVICE_URL = 'http://documents-service:3006';
// The Nest token the RTR module binds its ApprovedTemplateSource under (specs override it).
export const RTR_APPROVED_TEMPLATE_SOURCE = 'RTR_APPROVED_TEMPLATE_SOURCE';
const TIMEOUT_MS = 10_000;

// The codes documents-service answers that the ATS surfaces exactly as before A1.
const PASS_THROUGH: ReadonlySet<string> = new Set([
  'RTR_TEMPLATE_NOT_CONFIGURED',
  'TEMPLATE_SELECTION_REQUIRED',
  'RTR_TEMPLATE_CONFIGURATION_INVALID',
  'ORG_SERVICE_UNAVAILABLE',
]);

export interface ApprovedRtrTemplate {
  template: ResolvedRtrTemplate;
  letterhead: LetterheadModel | undefined;
}

/** The approved-template contract as the RTR orchestrator uses it (the HTTP client, or a spec stand-in). */
export interface ApprovedTemplateSource {
  approvedRtr(input: { tenant_id: string; client_id: string | null; letterhead: boolean; actor_id: string | null; requestId: string }): Promise<ApprovedRtrTemplate>;
  versionProvenance(input: { tenant_id: string; template_version_id: string; requestId: string }): Promise<{ name: string; version_number: number } | null>;
}

export type DocumentsFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

@Injectable()
export class DocumentsTemplateHttpClient implements ApprovedTemplateSource {
  private readonly logger = new Logger(DocumentsTemplateHttpClient.name);

  constructor(
    private readonly fetchFn: DocumentsFetch = (url, init) => fetch(url, init),
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async approvedRtr(input: { tenant_id: string; client_id: string | null; letterhead: boolean; actor_id: string | null; requestId: string }): Promise<ApprovedRtrTemplate> {
    const secret = this.secret(input.requestId);
    const req = buildApprovedTemplateRequest({
      baseUrl: this.baseUrl(),
      body: {
        tenant_id: input.tenant_id,
        document_type_id: RIGHT_TO_REPRESENT_TYPE_ID,
        product: 'ats',
        client_id: input.client_id,
        letterhead: input.letterhead,
        actor_id: input.actor_id,
      },
      secret,
      nowSec: Math.floor(Date.now() / 1000),
    });
    const body = await this.call(req, input.requestId, false);
    const decoded = body === null || !isApprovedTemplateResponseV1(body) ? null : approvedTemplateFromResponse(body);
    if (decoded === null) throw unavailable('documents_malformed', input.requestId);
    return decoded;
  }

  async versionProvenance(input: { tenant_id: string; template_version_id: string; requestId: string }): Promise<{ name: string; version_number: number } | null> {
    const secret = this.secret(input.requestId);
    const req = buildTemplateVersionRequest({
      baseUrl: this.baseUrl(),
      tenant_id: input.tenant_id,
      template_version_id: input.template_version_id,
      secret,
      nowSec: Math.floor(Date.now() / 1000),
    });
    const body = await this.call(req, input.requestId, true);
    if (body === null) return null;
    if (!isTemplateVersionProvenanceV1(body)) throw unavailable('documents_malformed', input.requestId);
    return { name: body.template_name, version_number: body.version_number };
  }

  private secret(requestId: string): string {
    const s = this.env[DOCUMENTS_S2S_SECRET_ENV];
    if (s === undefined || s.length === 0) throw unavailable('not_configured', requestId);
    return s;
  }

  private baseUrl(): string {
    return this.env[DOCUMENTS_SERVICE_URL_ENV] ?? DEFAULT_DOCUMENTS_SERVICE_URL;
  }

  // null ⇒ 404 (only when notFoundIsNull). A typed refusal is rethrown as the same AramoError.
  private async call(req: { url: string; method: string; headers: Record<string, string>; body?: string }, requestId: string, notFoundIsNull: boolean): Promise<unknown> {
    let res: Awaited<ReturnType<DocumentsFetch>>;
    try {
      res = await this.fetchFn(req.url, { method: req.method, headers: req.headers, ...(req.body !== undefined ? { body: req.body } : {}), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      this.logger.warn(`approved-template contract unreachable (fail closed): ${e instanceof Error ? e.message : 'error'}`);
      throw unavailable('documents_unreachable', requestId);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    if (res.ok) return body;
    if (notFoundIsNull && res.status === 404) return null;
    const refusal = typedRefusal(body, res.status, requestId);
    if (refusal !== null) throw refusal;
    this.logger.warn(`approved-template contract refused (fail closed): status ${res.status}`);
    throw unavailable('documents_unreachable', requestId);
  }
}

function typedRefusal(body: unknown, status: number, requestId: string): AramoError | null {
  const err = (body as { error?: { code?: unknown; message?: unknown; details?: unknown } } | undefined)?.error;
  if (err === undefined || typeof err.code !== 'string' || !PASS_THROUGH.has(err.code) || typeof err.message !== 'string') return null;
  const details = typeof err.details === 'object' && err.details !== null && !Array.isArray(err.details) ? (err.details as Record<string, unknown>) : undefined;
  return new AramoError(err.code as never, err.message, status, { requestId, ...(details !== undefined ? { details } : {}) });
}

function unavailable(reason: string, requestId: string): AramoError {
  return new AramoError('DOCUMENTS_SERVICE_UNAVAILABLE', 'The document template could not be read. Nothing was sent. Try again in a moment.', 503, {
    requestId,
    details: { reason },
  });
}
