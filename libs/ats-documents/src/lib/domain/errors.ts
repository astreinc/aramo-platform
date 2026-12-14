// ATS document domain errors (moved unchanged from libs/documents domain/errors.ts by
// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-1). The controller layer maps
// these to registered AramoError codes:
//   DocumentNotFoundError                    -> DOCUMENT_NOT_FOUND (404)   (@aramo/documents-contracts)
//   DocumentIllegalTransitionError           -> DOCUMENT_ILLEGAL_TRANSITION (409)
//   DocumentIdempotencyConflictError         -> IDEMPOTENCY_KEY_CONFLICT (409)
//   ExecutedArtifactHashMismatchError        -> DOCUMENT_EXECUTED_HASH_MISMATCH (422, the caller)
//   DocumentRequirementNotFoundError         -> DOCUMENT_REQUIREMENT_NOT_FOUND (404)
//   DocumentRequirementAlreadySatisfiedError -> DOCUMENT_REQUIREMENT_ALREADY_SATISFIED (409)
//   DocumentPacketNotFoundError              -> TEMPLATE_NOT_FOUND (404) — the code a missing packet
//                                               always answered (it was raised as TemplateNotFoundError)
// DocumentNotFoundError is the ONE shared class in @aramo/documents-contracts (re-exported here).
export { DocumentNotFoundError } from '@aramo/documents-contracts';

export class DocumentIllegalTransitionError extends Error {
  constructor(
    public readonly from: string,
    public readonly to: string,
  ) {
    super(`Illegal document transition ${from} -> ${to}`);
    this.name = 'DocumentIllegalTransitionError';
  }
}

// Mapped by the controller to IDEMPOTENCY_KEY_CONFLICT (409):
// same idempotency key replayed with a DIFFERENT request hash.
export class DocumentIdempotencyConflictError extends Error {
  constructor(public readonly key: string) {
    super(`Idempotency key ${key} was already used with a different request`);
    this.name = 'DocumentIdempotencyConflictError';
  }
}

// DOC-4 (R-4-7) — an executed-artifact write-back whose bytes do not match the
// asserted sha256 (integrity failure). The write-back MUST NOT store mismatched
// bytes; the caller maps this to DOCUMENT_EXECUTED_HASH_MISMATCH (422).
export class ExecutedArtifactHashMismatchError extends Error {
  constructor(public readonly role: string) {
    super(`Executed ${role} artifact bytes do not match the asserted sha256`);
    this.name = 'ExecutedArtifactHashMismatchError';
  }
}

export class DocumentRequirementNotFoundError extends Error {
  constructor(public readonly requirementId: string) {
    super(`DocumentRequirement ${requirementId} not found`);
    this.name = 'DocumentRequirementNotFoundError';
  }
}

export class DocumentRequirementAlreadySatisfiedError extends Error {
  constructor(public readonly requirementId: string, public readonly status: string) {
    super(`DocumentRequirement ${requirementId} is already ${status}`);
    this.name = 'DocumentRequirementAlreadySatisfiedError';
  }
}

// A packet that is not this tenant's (or does not exist). Same message and code as before the move
// (the packet methods raised TemplateNotFoundError), so the HTTP answer is unchanged.
export class DocumentPacketNotFoundError extends Error {
  constructor(public readonly packetId: string) {
    super(`DocumentTemplate ${packetId} not found`);
    this.name = 'DocumentPacketNotFoundError';
  }
}

// A document type id the documents-service contract does not know (generic writes resolve the type
// key through it; before A3-1 the FK into documents rejected such an id, which answered 500).
export class DocumentTypeUnknownError extends Error {
  constructor(public readonly documentTypeId: string) {
    super(`DocumentType ${documentTypeId} is unknown`);
    this.name = 'DocumentTypeUnknownError';
  }
}
