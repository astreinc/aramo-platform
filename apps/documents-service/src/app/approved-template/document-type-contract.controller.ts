import { Controller, Get, Header, HttpCode, HttpStatus, Param, UseGuards } from '@nestjs/common';
import { AramoError, RequestId } from '@aramo/common';
import { DocumentTypeCatalogRepository } from '@aramo/documents';
import { type DocumentTypeRefV1 } from '@aramo/documents-contracts';

import { TemplateContractGuard } from './template-contract.guard.js';

// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the ONE added read of the
// internal approved-template contract (literal = DOCUMENTS_DOCUMENT_TYPES_PATH):
//   GET internal/documents/document-types/:id → { id, key, name }
// The ATS stores a document's type key and name with the document (ats_documents, no FK into
// documents); a write that only carries a document_type_id learns them here. By id, as the old FK
// accepted any existing id. 404 DOCUMENT_TYPE_NOT_FOUND when unknown. Private network only, never
// proxied by nginx; TemplateContractGuard authenticates the caller (the same s2s schemes as the
// approved-template routes). Read-only.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Controller('internal/documents/document-types')
@UseGuards(TemplateContractGuard)
export class DocumentTypeContractController {
  constructor(private readonly types: DocumentTypeCatalogRepository) {}

  @Get(':id')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async documentType(@Param('id') id: string, @RequestId() requestId: string): Promise<DocumentTypeRefV1> {
    if (!UUID.test(id)) {
      throw new AramoError('VALIDATION_ERROR', 'id must be a uuid', 400, { requestId, details: { reason: 'invalid_document_type_id', field: 'id' } });
    }
    const ref = await this.types.findDocumentTypeRef(id);
    if (ref === null) {
      throw new AramoError('DOCUMENT_TYPE_NOT_FOUND', 'document type not found', 404, { requestId, details: { document_type_id: id } });
    }
    return ref;
  }
}
