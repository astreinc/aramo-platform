// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — moved unchanged from
// libs/documents (templates.controller.ts): /v1/document-requirements and /v1/document-packets group the
// ATS's documents and are served by ats-service over ats_documents. A new requirement stores its
// document type's key, resolved through documents-service's document-type contract
// (DOCUMENT_TYPE_REF_READER). The error mapping is the template controller's, restricted to the errors
// these routes raise (same codes and statuses).
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';

import { RequirementsRepository } from './requirements.repository.js';
import { DocumentPacketsRepository } from './packets.repository.js';
import { DOCUMENT_TYPE_REF_READER, type DocumentTypeRefReader } from './document-type-ref.port.js';
import {
  DocumentNotFoundError,
  DocumentPacketNotFoundError,
  DocumentRequirementAlreadySatisfiedError,
  DocumentRequirementNotFoundError,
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

function toHttp(e: unknown, requestId: string): AramoError {
  // A missing packet answered TEMPLATE_NOT_FOUND before the move (TemplateNotFoundError) — unchanged.
  if (e instanceof DocumentPacketNotFoundError) return new AramoError('TEMPLATE_NOT_FOUND', e.message, 404, { requestId });
  if (e instanceof DocumentRequirementNotFoundError) return new AramoError('DOCUMENT_REQUIREMENT_NOT_FOUND', e.message, 404, { requestId });
  if (e instanceof DocumentRequirementAlreadySatisfiedError) return new AramoError('DOCUMENT_REQUIREMENT_ALREADY_SATISFIED', e.message, 409, { requestId });
  if (e instanceof DocumentNotFoundError) return new AramoError('DOCUMENT_NOT_FOUND', e.message, 404, { requestId });
  // An unknown document type: before A3-1 the FK into documents rejected the insert (500) — unchanged.
  if (e instanceof DocumentTypeUnknownError) return new AramoError('INTERNAL_ERROR', e.message, 500, { requestId });
  return e instanceof AramoError
    ? e
    : new AramoError('INTERNAL_ERROR', e instanceof Error ? e.message : String(e), 500, { requestId });
}

function validate(condition: boolean, message: string, requestId: string): void {
  if (!condition) throw new AramoError('VALIDATION_ERROR', message, 400, { requestId });
}

interface CreateRequirementBody {
  document_type_id: string;
  resource_type: string;
  resource_id: string;
  relationship?: string;
}

@Controller('v1/document-requirements')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class DocumentRequirementsController {
  constructor(
    private readonly repo: RequirementsRepository,
    @Inject(DOCUMENT_TYPE_REF_READER) private readonly documentTypes: DocumentTypeRefReader,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document_requirement:manage')
  async create(@AuthContext() auth: AuthContextType, @Body() body: CreateRequirementBody, @RequestId() requestId: string) {
    validate(typeof body?.document_type_id === 'string', 'document_type_id is required', requestId);
    validate(RESOURCE_TYPES.has(body?.resource_type), `invalid resource_type ${body?.resource_type}`, requestId);
    validate(typeof body?.resource_id === 'string', 'resource_id is required', requestId);
    if (body.relationship !== undefined) {
      validate(RELATIONSHIPS.has(body.relationship), `invalid relationship ${body.relationship}`, requestId);
    }
    try {
      const type = await this.documentTypes.documentTypeRef({ document_type_id: body.document_type_id, requestId });
      if (type === null) throw new DocumentTypeUnknownError(body.document_type_id);
      return await this.repo.createRequirement({ tenant_id: auth.tenant_id, created_by: auth.sub, ...body, document_type_key: type.key });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_requirement:read')
  async list(
    @AuthContext() auth: AuthContextType,
    @Query('resource_type') resourceType?: string,
    @Query('resource_id') resourceId?: string,
  ) {
    return this.repo.listRequirements(auth.tenant_id, { resource_type: resourceType, resource_id: resourceId });
  }

  @Get(':id/check')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_requirement:read')
  async check(@AuthContext() auth: AuthContextType, @Param('id') id: string, @RequestId() requestId: string) {
    try {
      return await this.repo.checkRequirement(auth.tenant_id, id);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post(':id/satisfy')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_requirement:manage')
  async satisfy(
    @AuthContext() auth: AuthContextType,
    @Param('id') id: string,
    @Body() body: { document_id: string },
    @RequestId() requestId: string,
  ) {
    validate(typeof body?.document_id === 'string', 'document_id is required', requestId);
    try {
      return await this.repo.satisfyRequirement({ tenant_id: auth.tenant_id, id, document_id: body.document_id, actor_id: auth.sub });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post(':id/waive')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document_requirement:manage')
  async waive(
    @AuthContext() auth: AuthContextType,
    @Param('id') id: string,
    @Body() body: { reason: string },
    @RequestId() requestId: string,
  ) {
    validate(typeof body?.reason === 'string' && body.reason.length > 0, 'reason is required', requestId);
    try {
      return await this.repo.waiveRequirement({ tenant_id: auth.tenant_id, id, reason: body.reason, actor_id: auth.sub });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }
}

interface CreatePacketBody {
  packet_type: string;
  title: string;
}

interface AddPacketItemBody {
  document_id: string;
  sequence: number;
  required?: boolean;
}

@Controller('v1/document-packets')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class DocumentPacketsController {
  constructor(private readonly repo: DocumentPacketsRepository) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document:create')
  async create(@AuthContext() auth: AuthContextType, @Body() body: CreatePacketBody, @RequestId() requestId: string) {
    validate(typeof body?.packet_type === 'string' && body.packet_type.length > 0, 'packet_type is required', requestId);
    validate(typeof body?.title === 'string' && body.title.length > 0, 'title is required', requestId);
    return this.repo.createPacket({ tenant_id: auth.tenant_id, created_by: auth.sub, ...body });
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document:read')
  async list(@AuthContext() auth: AuthContextType) {
    return this.repo.listPackets(auth.tenant_id);
  }

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document:read')
  async get(@AuthContext() auth: AuthContextType, @Param('id') id: string, @RequestId() requestId: string) {
    try {
      return await this.repo.getPacket(auth.tenant_id, id);
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Post(':id/items')
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document:create')
  async addItem(
    @AuthContext() auth: AuthContextType,
    @Param('id') packetId: string,
    @Body() body: AddPacketItemBody,
    @RequestId() requestId: string,
  ) {
    validate(typeof body?.document_id === 'string', 'document_id is required', requestId);
    validate(typeof body?.sequence === 'number', 'sequence is required', requestId);
    try {
      return await this.repo.addPacketItem({
        tenant_id: auth.tenant_id,
        packet_id: packetId,
        document_id: body.document_id,
        sequence: body.sequence,
        required: body.required,
      });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }
}
