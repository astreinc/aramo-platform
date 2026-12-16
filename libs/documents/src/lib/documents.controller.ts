// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — DocumentsController
// (/v1/documents, the ATS's documents) moved to libs/ats-documents; /v1/document-types (the template
// catalog) stays here, on DocumentTypeCatalogRepository.
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { AuthContext, JwtAuthGuard, type AuthContextType } from '@aramo/auth';
import { RequireScopes, RolesGuard } from '@aramo/authorization';
import { EntitlementGuard, RequireCapability } from '@aramo/commerce-contracts';

import { DocumentTypeCatalogRepository } from './document-type-catalog.repository.js';

const EXECUTION_MODES = new Set(['NO_SIGNATURE', 'ACKNOWLEDGEMENT', 'SINGLE_SIGNATURE', 'MULTI_SIGNATURE']);
const TYPE_SCOPES = new Set(['SYSTEM', 'TENANT', 'CLIENT']);

// Maps lib-local domain errors to registered AramoError codes. Keeps the
// domain layer HTTP-agnostic while the HTTP boundary owns status translation.
function toHttp(e: unknown, requestId: string): AramoError {
  return e instanceof AramoError
    ? e
    : new AramoError('INTERNAL_ERROR', e instanceof Error ? e.message : String(e), 500, { requestId });
}

function validate(condition: boolean, message: string, requestId: string): void {
  if (!condition) throw new AramoError('VALIDATION_ERROR', message, 400, { requestId });
}

interface CreateDocumentTypeBody {
  key: string;
  name: string;
  description?: string;
  scope: string;
  execution_mode_default: string;
  retention_class: string;
}

@Controller('v1/document-types')
@UseGuards(JwtAuthGuard, EntitlementGuard, RolesGuard)
@RequireCapability('core')
export class DocumentTypesController {
  constructor(private readonly repo: DocumentTypeCatalogRepository) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireScopes('document:manage')
  async create(
    @AuthContext() auth: AuthContextType,
    @Body() body: CreateDocumentTypeBody,
    @RequestId() requestId: string,
  ) {
    validate(typeof body?.key === 'string' && body.key.length > 0, 'key is required', requestId);
    validate(typeof body?.name === 'string' && body.name.length > 0, 'name is required', requestId);
    validate(TYPE_SCOPES.has(body.scope), 'invalid scope', requestId);
    validate(EXECUTION_MODES.has(body.execution_mode_default), 'invalid execution_mode_default', requestId);
    validate(typeof body?.retention_class === 'string' && body.retention_class.length > 0, 'retention_class is required', requestId);
    try {
      return await this.repo.createDocumentType({ tenant_id: auth.tenant_id, ...body });
    } catch (e) {
      throw toHttp(e, requestId);
    }
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @RequireScopes('document:read')
  async list(@AuthContext() auth: AuthContextType) {
    return this.repo.listDocumentTypes(auth.tenant_id);
  }
}
