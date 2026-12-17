// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — moved from libs/documents
// (documents.controller.ts): /v1/documents, served by ats-service over ats_documents. The generic create
// stores the document type's key and name with the document; it resolves them from documents-service's
// internal document-type contract (DOCUMENT_TYPE_REF_READER), never from `documents` tables.
import {
  Body,
  Inject,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';

import { DocumentsRepository } from './documents.repository.js';
import { DocumentIdempotencyService } from './idempotency.service.js';
import { DOCUMENT_TYPE_REF_READER, type DocumentTypeRefReader } from './document-type-ref.port.js';
import {
  DocumentIdempotencyConflictError,
  DocumentIllegalTransitionError,
  DocumentNotFoundError,
  DocumentTypeUnknownError,
} from './domain/errors.js';

const RESOURCE_TYPES = new Set([
  'TALENT',
  'REQUISITION',
  'COMPANY',
  'SUBMITTAL',
  'OFFER',
  'PLACEMENT',
  'PURCHASE_ORDER',
  'TENANT_ORGANIZATION',
  'CONTACT',
]);
const RELATIONSHIPS = new Set(['SUBJECT', 'REGARDING', 'CLIENT', 'SUPPORTS', 'OWNER', 'ISSUER', 'COUNTERPARTY']);
const EXECUTION_MODES = new Set(['NO_SIGNATURE', 'ACKNOWLEDGEMENT', 'SINGLE_SIGNATURE', 'MULTI_SIGNATURE']);
const SOURCE_KINDS = new Set(['TEMPLATE_GENERATED', 'UPLOADED', 'EXTERNAL_IMPORT']);

// Maps lib-local domain errors to registered AramoError codes. Keeps the
// domain layer HTTP-agnostic while the HTTP boundary owns status translation.
function toHttp(e: unknown, requestId: string): AramoError {
  if (e instanceof DocumentNotFoundError) {
    return new AramoError('DOCUMENT_NOT_FOUND', e.message, 404, { requestId });
  }
  if (e instanceof DocumentIllegalTransitionError) {
    return new AramoError('DOCUMENT_ILLEGAL_TRANSITION', e.message, 409, { requestId });
  }
  if (e instanceof DocumentIdempotencyConflictError) {
    return new AramoError('IDEMPOTENCY_KEY_CONFLICT', e.message, 409, { requestId });
  }
  // An unknown document type: before A3-1 the FK into documents rejected the insert, which answered
  // INTERNAL_ERROR 500 — kept as it was.
  if (e instanceof DocumentTypeUnknownError) {
    return new AramoError('INTERNAL_ERROR', e.message, 500, { requestId });
  }
  return e instanceof AramoError
    ? e
    : new AramoError('INTERNAL_ERROR', e instanceof Error ? e.message : String(e), 500, { requestId });
}

function validate(condition: boolean, message: string, requestId: string): void {
  if (!condition) throw new AramoError('VALIDATION_ERROR', message, 400, { requestId });
}

interface AssociationBody {
  resource_type: string;
  resource_id: string;
  relationship: string;
}

interface CreateDocumentBody {
  document_type_id: string;
  title: string;
  execution_mode: string;
  source_kind: string;
  associations?: AssociationBody[];
}

@Controller('v1/documents')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class DocumentsController {
  constructor(
    private readonly repo: DocumentsRepository,
    @Inject(DOCUMENT_TYPE_REF_READER) private readonly documentTypes: DocumentTypeRefReader,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document:create')
  async create(
    @AuthContext() auth: AuthContextType,
    @Body() body: CreateDocumentBody,
    @RequestId() requestId: string,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    validate(typeof body?.document_type_id === 'string', 'document_type_id is required', requestId);
    validate(typeof body?.title === 'string' && body.title.length > 0, 'title is required', requestId);
    validate(EXECUTION_MODES.has(body.execution_mode), 'invalid execution_mode', requestId);
    validate(SOURCE_KINDS.has(body.source_kind), 'invalid source_kind', requestId);
    for (const a of body.associations ?? []) {
      validate(RESOURCE_TYPES.has(a.resource_type), `invalid resource_type ${a.resource_type}`, requestId);
      validate(RELATIONSHIPS.has(a.relationship), `invalid relationship ${a.relationship}`, requestId);
    }
    const idem =
      idempotencyKey !== undefined && idempotencyKey.length > 0
        ? { key: idempotencyKey, request_hash: DocumentIdempotencyService.hashRequest(body) }
        : undefined;
    try {
      // A3-1 — the type's key and name come from documents-service (503 DOCUMENTS_SERVICE_UNAVAILABLE
      // passes through; an unknown id answers 500 as the old FK did).
      const type = await this.resolveType(body.document_type_id, requestId);
      return await this.repo.createDocument(
        {
          tenant_id: auth.tenant_id,
          document_type_id: body.document_type_id,
          document_type_key: type.key,
          document_type_name: type.name,
          title: body.title,
          execution_mode: body.execution_mode,
          source_kind: body.source_kind,
          created_by: auth.sub,
          associations: body.associations,
          request_id: requestId,
        },
        idem,
      );
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document:read')
  async list(@AuthContext() auth: AuthContextType) {
    return this.repo.listDocuments(auth.tenant_id);
  }

  private async resolveType(document_type_id: string, requestId: string): Promise<{ key: string; name: string }> {
    const ref = await this.documentTypes.documentTypeRef({ document_type_id, requestId });
    if (ref === null) throw new DocumentTypeUnknownError(document_type_id);
    return ref;
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document:read')
  async get(@AuthContext() auth: AuthContextType, @Param('id') id: string, @RequestId() requestId: string) {
    try {
      return await this.repo.getDocument(auth.tenant_id, id);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post(':id/prepare')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document:create')
  async prepare(@AuthContext() auth: AuthContextType, @Param('id') id: string, @RequestId() requestId: string) {
    try {
      return await this.repo.prepareDocument({ tenant_id: auth.tenant_id, document_id: id, actor_id: auth.sub, request_id: requestId });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post(':id/associations')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document:create')
  async addAssociation(
    @AuthContext() auth: AuthContextType,
    @Param('id') id: string,
    @Body() body: AssociationBody,
    @RequestId() requestId: string,
  ) {
    validate(RESOURCE_TYPES.has(body?.resource_type), `invalid resource_type ${body?.resource_type}`, requestId);
    validate(RELATIONSHIPS.has(body?.relationship), `invalid relationship ${body?.relationship}`, requestId);
    validate(typeof body?.resource_id === 'string', 'resource_id is required', requestId);
    try {
      return await this.repo.addAssociation({
        tenant_id: auth.tenant_id,
        document_id: id,
        resource_type: body.resource_type,
        resource_id: body.resource_id,
        relationship: body.relationship,
        created_by: auth.sub,
      });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get(':id/events')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document:read')
  async events(@AuthContext() auth: AuthContextType, @Param('id') id: string, @RequestId() requestId: string) {
    try {
      return await this.repo.listEvents(auth.tenant_id, id);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get(':id/artifacts')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document:read')
  async artifacts(
    @AuthContext() auth: AuthContextType,
    @Param('id') id: string,
    @RequestId() requestId: string,
    @Query('role') role?: string,
  ) {
    // OC-8 — optional artifact-role filter so a caller resolves a SPECIFIC role
    // (e.g. EXECUTED vs EXECUTION_CERTIFICATE) rather than the undifferentiated
    // collection. Tenant-scoped; role validated against the controlled vocabulary.
    if (role !== undefined && !DOCUMENT_ARTIFACT_ROLES.has(role)) {
      throw new AramoError('VALIDATION_ERROR', `unknown artifact role: ${role}`, 400, { requestId });
    }
    try {
      return await this.repo.listArtifacts(auth.tenant_id, id, role);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }
}

// The DocumentArtifact.artifact_role controlled vocabulary (mirrors the DB CHECK).
const DOCUMENT_ARTIFACT_ROLES = new Set<string>([
  'TEMPLATE_SOURCE',
  'SOURCE_UPLOAD',
  'RENDERED_UNSIGNED',
  'EXECUTED',
  'EXECUTION_CERTIFICATE',
  'PREVIEW',
  'ATTACHMENT',
]);
