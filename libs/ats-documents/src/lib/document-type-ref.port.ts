// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — how the ATS learns a
// document type's key and name for a write that only carries a document_type_id (the generic
// POST /v1/documents and POST /v1/document-requirements): ONLY through documents-service's internal
// document-type contract (GET /internal/documents/document-types/{id}, aramo-documents-s2s-v1), never
// by reading `documents` tables. ats-service binds the HTTP client at its composition root; specs bind
// a stand-in. null = documents-service does not know the id; an unreachable / unconfigured service
// throws 503 DOCUMENTS_SERVICE_UNAVAILABLE (fail closed, nothing written).
export const DOCUMENT_TYPE_REF_READER = 'DOCUMENT_TYPE_REF_READER';

export interface DocumentTypeRef {
  id: string;
  key: string;
  name: string;
}

export interface DocumentTypeRefReader {
  documentTypeRef(input: { document_type_id: string; requestId: string }): Promise<DocumentTypeRef | null>;
}
