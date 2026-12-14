// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1 — the two document errors
// BOTH sides raise, moved unchanged from libs/documents (domain/errors.ts re-exports them) so the ATS
// (libs/ats-documents) and documents-service throw and recognise the SAME classes (instanceof) without
// importing each other. Plain classes, no HTTP / Prisma dependency:
//   DocumentNotFoundError            -> DOCUMENT_NOT_FOUND (404)
//   DocumentStorageNotSupportedError -> a DocumentStoragePort capability not yet supported

export class DocumentNotFoundError extends Error {
  constructor(public readonly documentId: string) {
    super(`Document ${documentId} not found`);
    this.name = 'DocumentNotFoundError';
  }
}

// A DocumentStoragePort capability declared in the contract but not enforced in
// DOC-1a (S3 Object Lock / WORM / legal-hold / generic presigned write). The
// R27.1 storage-hardening increment implements these; until then the adapter
// fails loudly rather than silently no-op'ing an integrity control.
export class DocumentStorageNotSupportedError extends Error {
  constructor(public readonly capability: string) {
    super(`DocumentStoragePort capability not yet supported in DOC-1a: ${capability}`);
    this.name = 'DocumentStorageNotSupportedError';
  }
}
