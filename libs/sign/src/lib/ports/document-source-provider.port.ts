// DOC-4 (R-4-3) / PX-V1 F1 — E-Sign fetches the frozen source PDF bytes for
// executed-document production and the signer document view through this
// abstraction. Documents Amendment A3-3 — Sign owns every envelope file: the
// composition root (apps/sign-service) binds it to a resolver that reads OWNED
// sources from Sign's own bucket only. CORE_REF (a revision Sign pulled from the
// ATS by reference) is retired: the A3-6 copy job converts every old row to OWNED,
// and a CORE_REF row that is still found is refused (fail closed). The mode stays in
// the type because the column's history allows it.

export const DOCUMENT_SOURCE_PROVIDER_PORT = 'DOCUMENT_SOURCE_PROVIDER_PORT';

export type EnvelopeDocumentSourceMode = 'OWNED' | 'CORE_REF';

export interface DocumentSourceRequest {
  tenant_id: string;
  source_mode: EnvelopeDocumentSourceMode;
  // History only (rows converted from CORE_REF keep them); never used to read bytes.
  document_ref?: string | null;
  document_revision_ref?: string | null;
  // The Sign-bucket key of the OWNED source.
  source_object_key?: string | null;
}

export interface DocumentSourceProviderPort {
  // Returns the immutable source PDF bytes of the envelope document from Sign's own bucket.
  getSourcePdf(input: DocumentSourceRequest): Promise<Uint8Array>;
}
