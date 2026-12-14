import { Inject, Injectable } from '@nestjs/common';
import {
  DOCUMENT_STORAGE_PORT,
  type DocumentSourceProviderPort,
  type DocumentSourceRequest,
  type DocumentStoragePort,
} from '@aramo/sign';

import { DocumentSourceHttpAdapter } from './document-source-http.adapter.js';

// PX-V1 F1 (D-1) — mode-dispatching source resolver bound as the single
// DOCUMENT_SOURCE_PROVIDER_PORT. It keeps the two source contexts strictly
// separate:
//   OWNED    → bytes E-Sign owns in its own object storage (standalone path).
//   CORE_REF → a frozen Core Documents revision pulled over HTTP (legacy ATS
//              path), delegated UNCHANGED to DocumentSourceHttpAdapter.
// Aramo-Documents-Service-Amendment-A2-Sign-Fills-Its-Own-Templates-v1_0-LOCKED A2-8 — correction: it
// is the source MODE, not the envelope's origin, that decides. A standalone Sign envelope started from
// a template BEFORE A2 holds a CORE_REF document (the revision documents-service froze) and DOES pull
// it from apps/ats-service (read-only, temporary until the A2-7 copy into Sign storage). Since A2 a
// template-made document is OWNED (Sign renders and stores it), so a new envelope never triggers that
// fetch; uploads were always OWNED.
@Injectable()
export class EnvelopeDocumentSourceResolver implements DocumentSourceProviderPort {
  constructor(
    private readonly coreRef: DocumentSourceHttpAdapter,
    @Inject(DOCUMENT_STORAGE_PORT) private readonly owned: DocumentStoragePort,
  ) {}

  async getSourcePdf(input: DocumentSourceRequest): Promise<Uint8Array> {
    if (input.source_mode === 'OWNED') {
      if (typeof input.source_object_key !== 'string' || input.source_object_key.length === 0) {
        throw new Error('OWNED source fetch requires a source_object_key');
      }
      return this.owned.getOwnedSource(input.source_object_key);
    }
    return this.coreRef.getSourcePdf(input);
  }
}
