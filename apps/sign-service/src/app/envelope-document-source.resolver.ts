import { Inject, Injectable } from '@nestjs/common';
import {
  DOCUMENT_STORAGE_PORT,
  type DocumentSourceProviderPort,
  type DocumentSourceRequest,
  type DocumentStoragePort,
} from '@aramo/sign';

// PX-V1 F1 (D-1) — the source resolver bound as the single DOCUMENT_SOURCE_PROVIDER_PORT.
// Aramo-Documents-Service-Amendment-A3-Complete-Separation-v1_0-LOCKED A3-3 — Sign owns every
// one of its envelope files, old and new: every source is OWNED and read from Sign's own
// bucket. Sign pulls no file from the ATS (the CORE_REF pull and DocumentSourceHttpAdapter are
// removed). A row that is still CORE_REF was missed by the A3-6 copy job: it is refused with a
// clear error (fail closed), never fetched from elsewhere.
export class EnvelopeDocumentNotOwnedError extends Error {
  constructor(source_mode: string) {
    super(
      `envelope document source_mode=${source_mode} is not readable: Sign reads only OWNED sources from its own bucket (Documents Amendment A3-3 — run the A3-6 copy job)`,
    );
    this.name = 'EnvelopeDocumentNotOwnedError';
  }
}

@Injectable()
export class EnvelopeDocumentSourceResolver implements DocumentSourceProviderPort {
  constructor(@Inject(DOCUMENT_STORAGE_PORT) private readonly owned: DocumentStoragePort) {}

  async getSourcePdf(input: DocumentSourceRequest): Promise<Uint8Array> {
    if (input.source_mode !== 'OWNED') throw new EnvelopeDocumentNotOwnedError(input.source_mode);
    if (typeof input.source_object_key !== 'string' || input.source_object_key.length === 0) {
      throw new Error('OWNED source fetch requires a source_object_key');
    }
    return this.owned.getOwnedSource(input.source_object_key);
  }
}
