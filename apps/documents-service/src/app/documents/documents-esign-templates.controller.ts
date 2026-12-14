import { Controller, Get, HttpCode, HttpStatus, Query, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { EsignServiceRequestGuard } from '@aramo/documents-runtime';

import { SignTemplateLibraryService } from './sign-template-library.service.js';

// DOC-TEMPLATE-LIB-1 T-5 — Implementation Directive v1.0 (LOCKED) §7.1 (ADR-0034 D12;
// Conforming Amendment #9). The Documents template-library endpoints for Aramo Sign, in
// the SAME family as DocumentsEsignController: every route is callable ONLY by
// sign-service (EsignServiceRequestGuard, scheme aramo-sign-s2s-v1). The request carries
// no user and no scope — sign-service checks the caller's session (document_template:read,
// and sign:envelope:create for an envelope) BEFORE it calls. tenant_id is the
// caller-supplied scope, bound by the signature, and every read/write below is
// tenant-scoped (own tenant ∪ the Aramo defaults).
//
//   GET  v1/documents/esign/templates?tenant_id=[&client_id=]
//
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-6 — the former
// POST …/:id/preview and POST …/:id/render (documents-service filled the template, and render froze
// a Document in the `documents` schema) are REMOVED: Aramo Sign gets its chosen template through the
// ONE approved-template contract (POST /internal/documents/templates/approved, A2-1) and fills,
// renders and stores the document itself (A2-3 / A2-4). Only the list remains here.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bad(message: string, requestId: string, details?: Record<string, unknown>): AramoError {
  return new AramoError('VALIDATION_ERROR', message, 400, { requestId, ...(details !== undefined ? { details } : {}) });
}

function requireTenant(tenantId: unknown, requestId: string): string {
  if (typeof tenantId !== 'string' || !UUID_RE.test(tenantId)) throw bad('tenant_id is required', requestId);
  return tenantId;
}

function optionalUuid(v: unknown, field: string, requestId: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw bad(`${field} must be a uuid`, requestId, { field });
  return v;
}

@Controller('v1/documents/esign/templates')
@UseGuards(EsignServiceRequestGuard)
export class DocumentsEsignTemplatesController {
  constructor(private readonly library: SignTemplateLibraryService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async list(@Query('tenant_id') tenantId: string, @Query('client_id') clientId: string | undefined, @RequestId() requestId: string) {
    return this.library.list({
      tenant_id: requireTenant(tenantId, requestId),
      client_id: optionalUuid(clientId, 'client_id', requestId),
      requestId,
    });
  }
}
