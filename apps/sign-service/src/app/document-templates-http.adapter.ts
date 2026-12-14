import { Injectable, Logger } from '@nestjs/common';
import { AramoError, type ErrorCode } from '@aramo/common';
import {
  SIGN_TEMPLATE_LIBRARY_PATH,
  buildApprovedTemplateRequest,
  isApprovedTemplateResponseV1,
  signEsignServiceRequest,
  type SignTemplateListResponse,
  type SignTemplatePreviewResponse,
} from '@aramo/documents-contracts';
import { approvedForFill, type ApprovedForFill, type FilledTemplateDocument } from '@aramo/template-fill';

import { documentsServiceBaseUrl } from './documents-service-url.js';

// DOC-TEMPLATE-LIB-1 T-5 — Implementation Directive v1.0 (LOCKED) §7 (ADR-0034 D12). The ONLY way
// Aramo Sign reaches the shared template library: documents-service over the signed
// service-to-service channel (aramo-sign-s2s-v1, keyed by SIGN_WEBHOOK_SIGNING_SECRET). Sign never
// reads or writes the documents schema. Fail closed: without the secret no request is sent.
//
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED — two reads only:
//   - list      GET  /v1/documents/esign/templates (the template list; A2-5: variable keys only);
//   - approved  POST /internal/documents/templates/approved (A2-1: the ONE approved-template
//               contract, product `sign`, the user's chosen `template_id`; body bound by the signed
//               body_sha256). The answer is decoded and re-validated with the shared fill-in library.
// documents-service no longer fills, renders or stores Sign documents: Sign fills its templates
// itself (SignTemplateFillService, @aramo/template-fill) and stores the PDF as an OWNED
// sign.EnvelopeDocument (A2-3 / A2-4).
//
// A typed refusal ({ error: { code, message, details } }) is passed through with its status, so the
// sender sees the real reason (e.g. TEMPLATE_NOT_FOUND). A2 acceptance 5 — documents-service
// unreachable, unconfigured or answering something malformed ⇒ 503 DOCUMENTS_SERVICE_UNAVAILABLE
// (a clear error; nothing is created or sent).

// The Sign template operations SenderTemplatesService uses (bound to SignTemplateFillService).
export const DOCUMENT_TEMPLATES_PORT = 'DOCUMENT_TEMPLATES_PORT';

export interface DocumentTemplatesPort {
  // A2-5 — the list with the organization values filled from the organization-branding contract
  // (`organization_values: false` skips that read: a caller that only needs the roles).
  list(input: { tenant_id: string; requestId: string; organization_values?: boolean }): Promise<SignTemplateListResponse>;
  preview(input: { tenant_id: string; template_id: string; values: Readonly<Record<string, string>>; include_pdf: boolean; actor_id: string; requestId: string }): Promise<SignTemplatePreviewResponse>;
  // "Use": the template-made PDF and what the envelope is built from (nothing is stored here).
  render(input: { tenant_id: string; template_id: string; values: Readonly<Record<string, string>>; actor_id: string; requestId: string }): Promise<FilledTemplateDocument>;
}

// The documents-service reads behind the port.
export const DOCUMENT_TEMPLATES_CONTRACT = 'DOCUMENT_TEMPLATES_CONTRACT';

export interface DocumentTemplatesContract {
  list(input: { tenant_id: string; requestId: string }): Promise<SignTemplateListResponse>;
  approved(input: { tenant_id: string; template_id: string; letterhead: boolean; actor_id: string; requestId: string }): Promise<ApprovedForFill>;
}

const TIMEOUT_MS = 10_000;

function unavailable(reason: string, requestId: string): AramoError {
  return new AramoError('DOCUMENTS_SERVICE_UNAVAILABLE', 'Templates are unavailable right now. Try again in a moment.', 503, {
    requestId,
    details: { reason },
  });
}

@Injectable()
export class DocumentTemplatesHttpAdapter implements DocumentTemplatesContract {
  private readonly logger = new Logger(DocumentTemplatesHttpAdapter.name);

  private baseUrl(): string {
    return documentsServiceBaseUrl();
  }

  async list(input: { tenant_id: string; requestId: string }): Promise<SignTemplateListResponse> {
    const secret = this.secret(input.requestId);
    const q = new URLSearchParams({ tenant_id: input.tenant_id });
    const url = `${this.baseUrl()}${SIGN_TEMPLATE_LIBRARY_PATH}?${q.toString()}`;
    const headers = signEsignServiceRequest({ method: 'GET', url, secret, nowSec: Math.floor(Date.now() / 1000) });
    return (await this.call(url, { method: 'GET', headers }, input.requestId)) as SignTemplateListResponse;
  }

  async approved(input: { tenant_id: string; template_id: string; letterhead: boolean; actor_id: string; requestId: string }): Promise<ApprovedForFill> {
    const secret = this.secret(input.requestId);
    const req = buildApprovedTemplateRequest({
      baseUrl: this.baseUrl(),
      scheme: 'sign',
      body: {
        tenant_id: input.tenant_id,
        document_type_id: null,
        product: 'sign',
        client_id: null,
        letterhead: input.letterhead,
        actor_id: input.actor_id,
        template_id: input.template_id,
      },
      secret,
      nowSec: Math.floor(Date.now() / 1000),
    });
    const body = await this.call(req.url, { method: req.method, headers: req.headers, body: req.body }, input.requestId);
    const decoded = isApprovedTemplateResponseV1(body) ? approvedForFill(body) : null;
    if (decoded === null) {
      this.logger.warn('approved-template answer malformed (fail closed)');
      throw unavailable('documents_malformed', input.requestId);
    }
    return decoded;
  }

  private secret(requestId: string): string {
    const secret = process.env['SIGN_WEBHOOK_SIGNING_SECRET'];
    if (secret === undefined || secret.length === 0) {
      throw new AramoError('ESIGN_SERVICE_AUTH_UNAVAILABLE', 'templates are unavailable: sign-service requests to Documents are not configured', 503, {
        requestId,
      });
    }
    return secret;
  }

  private async call(url: string, init: { method: string; headers: Record<string, string>; body?: string }, requestId: string): Promise<unknown> {
    const headers: Record<string, string> = { ...init.headers, 'x-request-id': requestId };
    let res: Response;
    try {
      res = await fetch(url, {
        method: init.method,
        headers: init.body !== undefined ? { ...headers, 'content-type': 'application/json' } : headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      this.logger.warn(`documents-service unreachable (fail closed): ${e instanceof Error ? e.message : String(e)}`);
      throw unavailable('documents_unreachable', requestId);
    }
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (res.ok) return parsed;
    // A refusal of sign-service ITSELF (signature / service auth) is a server fault, never
    // the sender's session: it must not read as 401/403 to the browser.
    if (res.status === 401 || res.status === 403) {
      throw new AramoError('INTERNAL_ERROR', `the document template service refused sign-service (HTTP ${res.status})`, 502, { requestId });
    }
    const err = (parsed as { error?: { code?: unknown; message?: unknown; details?: unknown } } | null)?.error;
    if (err !== undefined && typeof err.code === 'string' && typeof err.message === 'string') {
      throw new AramoError(err.code as ErrorCode, err.message, res.status, {
        requestId,
        ...(err.details !== null && typeof err.details === 'object' ? { details: err.details as Record<string, unknown> } : {}),
      });
    }
    this.logger.warn(`documents-service answered HTTP ${res.status} (fail closed)`);
    throw unavailable('documents_unreachable', requestId);
  }
}
