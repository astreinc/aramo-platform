import { Injectable } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { DocumentExecutedWriteBackService } from '@aramo/ats-documents';

import { SignApiClient } from '../sign/sign-api.client.js';

import { EsignEnvelopePurgedError } from './esign-purge.js';

// DOC-4 (R-4-7) — the apps/ats-service side of the executed-artifact write-back seam.
//   EsignExecutedArtifactsClient — pulls executed bytes + certificate FROM
//                               sign-service (bytes never traverse the bus).
//   EsignWriteBackOrchestrator — on an executed event, pulls then calls the
//                               DocumentExecutedWriteBackService (the sole writer
//                               of EXECUTED / EXECUTION_CERTIFICATE artifacts).
//
// Documents Amendment A3-4 — correlation comes from the ATS's OWN routing record
// (SignatureRequestRoute: envelope → governed Document + frozen revision), never from
// a document reference stored in Sign. The ATS sends exactly ONE document per
// envelope (governed-document-signing.service.ts, ordinal 1), so the route maps the
// envelope's single executed document; any other shape is unmappable (422).

export const DOCUMENTS_ESIGN_PRISMA = 'DOCUMENTS_ESIGN_PRISMA';

interface ExecutedArtifactsBundle {
  envelope_id: string;
  documents: {
    envelope_document_id: string;
    executed_sha256: string;
    byte_size: number;
    executed_base64: string;
  }[];
  certificate: { certificate_sha256: string; byte_size: number; certificate_base64: string } | null;
}

@Injectable()
export class EsignExecutedArtifactsClient {
  constructor(private readonly sign: SignApiClient) {}

  // Addendum S6 ruling 1 — over the Sign API transport there is no recruiter: the
  // ATS authenticates as its own first-party client and presents the completion
  // event it was delivered; Sign returns a five-minute read grant for exactly this
  // envelope. Without the event the pull is refused. The unauthenticated internal
  // pull is retired (Domain Isolation V1 §3 H-2).
  async fetchExecuted(tenant_id: string, envelope_id: string, event_id?: string): Promise<ExecutedArtifactsBundle> {
    if (event_id === undefined) throw new Error(`esign executed pull for envelope ${envelope_id} needs its completion event`);
    const grant = await this.sign.eventGrant(event_id, tenant_id, envelope_id);
    try {
      return await this.sign.call<ExecutedArtifactsBundle>('GET', `/v1/sign/api/envelopes/${encodeURIComponent(envelope_id)}/executed`, grant);
    } catch (e) {
      // Retention and Purge W11 — Sign purged its copy (410 ENVELOPE_PURGED): terminal, never retried.
      if (e instanceof AramoError && e.code === 'ENVELOPE_PURGED') throw new EsignEnvelopePurgedError(envelope_id);
      throw e;
    }
  }
}

/** The executed bundle does not map to the routed revision (non-retryable → 422). */
export class EsignWriteBackUnmappableError extends Error {
  constructor(public readonly envelope_id: string, public readonly document_count: number) {
    super(`envelope ${envelope_id}: ${document_count} executed documents; the ATS routes exactly one document per envelope`);
    this.name = 'EsignWriteBackUnmappableError';
  }
}

export interface WriteBackResult {
  envelope_id: string;
  documents_written: number;
}

@Injectable()
export class EsignWriteBackOrchestrator {
  constructor(
    private readonly client: EsignExecutedArtifactsClient,
    private readonly writeBack: DocumentExecutedWriteBackService,
  ) {}

  // Idempotent: replaying the same executed event stores nothing new (the
  // write-back service dedups on (tenant, idempotency_key)).
  async writeBackEnvelope(input: {
    tenant_id: string;
    envelope_id: string;
    /** From the ATS routing record for this envelope. */
    document_id: string;
    /** From the ATS routing record for this envelope. */
    revision_id: string;
    correlation_id?: string;
    event_id?: string;
    requestId: string;
  }): Promise<WriteBackResult> {
    const bundle = await this.client.fetchExecuted(input.tenant_id, input.envelope_id, input.event_id);
    if (bundle.certificate === null) throw new Error(`envelope ${input.envelope_id} has no execution certificate`);
    if (bundle.documents.length !== 1) throw new EsignWriteBackUnmappableError(input.envelope_id, bundle.documents.length);
    const doc = bundle.documents[0]!;
    await this.writeBack.storeExecuted({
      tenant_id: input.tenant_id,
      document_id: input.document_id,
      revision_id: input.revision_id,
      executed_bytes: Buffer.from(doc.executed_base64, 'base64'),
      executed_sha256: doc.executed_sha256,
      certificate_bytes: Buffer.from(bundle.certificate.certificate_base64, 'base64'),
      certificate_sha256: bundle.certificate.certificate_sha256,
      actor_id: input.tenant_id, // system actor for the service-driven write-back
      requestId: input.requestId,
      idempotency_key: `esign-writeback:${input.envelope_id}:${doc.envelope_document_id}`,
      correlation_id: input.correlation_id,
    });
    return { envelope_id: input.envelope_id, documents_written: 1 };
  }
}
