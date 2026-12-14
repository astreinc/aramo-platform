import { createHash } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type {
  CreateEnvelopeRequest,
  EnvelopeSummary,
  EvidenceSummary,
  SignatureActor,
  SignatureProviderPort,
} from '@aramo/documents-contracts';

import { SignApiClient } from './sign-api.client.js';

// Addendum S6 — the Aramo Sign adapter over the AUTHENTICATED Sign API. Every
// user-initiated operation acts through the recruiter's verified delegation; there
// is no caller-supplied tenant authority. A user operation without an actor
// credential fails closed.
//
// Documents Amendment A3-4 — the ATS signs ONLY through Sign's public API
// (/v1/sign/api/*), and Sign owns every envelope file:
//   create   the ATS reads the frozen revision's PDF from its own document store,
//            proves the bytes match the revision's content hash, and UPLOADS them
//            (content_base64); Sign stores the file itself. No document reference
//            crosses the boundary, and Sign never pulls from the ATS.
//   lookup   "the live envelope for this document revision" is answered from the
//            ATS's OWN routing store (SignatureRequestRoute), then read from Sign by
//            envelope id — Sign keeps no ATS document reference to look up by.
// The private SIGN_ATS_TRANSPORT switch is retired: there is one transport.

/** Reads the frozen source PDF of a document revision (RevisionSourceService). */
export interface RevisionSourceReader {
  getSourceBase64(tenant_id: string, revision_id: string, requestId: string): Promise<string | null>;
}

/** The ATS routing lookup this adapter needs (SignatureRoutingRepository). */
export interface SignatureRouteReader {
  findRoute(tenant_id: string, document_id: string, document_revision_id: string): Promise<{ provider: string; provider_envelope_ref: string } | null>;
}

export const ESIGN_REVISION_SOURCE = 'ESIGN_REVISION_SOURCE';
export const ESIGN_ROUTE_READER = 'ESIGN_ROUTE_READER';

// Sign's non-terminal envelope statuses (a send that failed before acceptance stays DRAFT).
const NON_TERMINAL = new Set(['DRAFT', 'SENT', 'IN_PROGRESS']);

function sourceRefused(reason: 'source_unavailable' | 'source_hash_mismatch', document_revision_ref: string): AramoError {
  return new AramoError(
    'ESIGN_SEND_UNAVAILABLE',
    reason === 'source_unavailable'
      ? 'The document to sign is not available; prepare it again'
      : 'The document to sign does not match its frozen revision; prepare it again',
    409,
    { requestId: '', details: { reason, document_revision_ref } },
  );
}

function actorRequired(): AramoError {
  return new AramoError('ESIGN_SEND_UNAVAILABLE', 'This Aramo Sign action needs the signed-in recruiter', 409, {
    requestId: '',
    details: { reason: 'actor_required' },
  });
}

@Injectable()
export class EsignServiceApiProvider implements SignatureProviderPort {
  constructor(
    private readonly sign: SignApiClient,
    @Inject(ESIGN_REVISION_SOURCE) private readonly source: RevisionSourceReader,
    @Inject(ESIGN_ROUTE_READER) private readonly routes: SignatureRouteReader,
  ) {}

  private async grant(tenant_id: string, actor: SignatureActor | undefined) {
    if (actor === undefined) throw actorRequired();
    return this.sign.userGrant(actor, tenant_id);
  }

  async createEnvelope(req: CreateEnvelopeRequest, actor?: SignatureActor): Promise<EnvelopeSummary> {
    const g = await this.grant(req.tenant_id, actor);
    const documents = [];
    for (const d of req.documents) {
      const b64 = await this.source.getSourceBase64(req.tenant_id, d.document_revision_ref, '');
      if (b64 === null) throw sourceRefused('source_unavailable', d.document_revision_ref);
      const sha = createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex');
      if (sha !== d.source_sha256.toLowerCase()) throw sourceRefused('source_hash_mismatch', d.document_revision_ref);
      documents.push({ content_base64: b64, filename: `${d.document_revision_ref}.pdf`, title: d.title, ordinal: d.ordinal });
    }
    return this.sign.call<EnvelopeSummary>('POST', '/v1/sign/api/envelopes', g, {
      subject: req.subject,
      documents,
      signers: req.signers.map((s) => ({ name: s.name, email: s.email, signing_order: s.signing_order })),
      ...(req.fields !== undefined && req.fields.length > 0 ? { fields: req.fields } : {}),
    });
  }

  async sendEnvelope(tenant_id: string, envelope_id: string, _idempotency_key?: string, actor?: SignatureActor): Promise<EnvelopeSummary> {
    return this.sign.call<EnvelopeSummary>('POST', `/v1/sign/api/envelopes/${encodeURIComponent(envelope_id)}/send`, await this.grant(tenant_id, actor));
  }

  async getEnvelope(tenant_id: string, envelope_id: string, actor?: SignatureActor): Promise<EnvelopeSummary> {
    return this.sign.call<EnvelopeSummary>('GET', `/v1/sign/api/envelopes/${encodeURIComponent(envelope_id)}`, await this.grant(tenant_id, actor));
  }

  async voidEnvelope(tenant_id: string, envelope_id: string, reason: string, actor?: SignatureActor): Promise<EnvelopeSummary> {
    return this.sign.call<EnvelopeSummary>('POST', `/v1/sign/api/envelopes/${encodeURIComponent(envelope_id)}/void`, await this.grant(tenant_id, actor), { reason });
  }

  async getEvidence(tenant_id: string, envelope_id: string, actor?: SignatureActor): Promise<EvidenceSummary> {
    return this.sign.call<EvidenceSummary>('GET', `/v1/sign/api/envelopes/${encodeURIComponent(envelope_id)}/evidence`, await this.grant(tenant_id, actor));
  }

  // A3-4 — the ATS's own routing record names the envelope; Sign answers its status.
  // No route, another provider, a terminal envelope, or one Sign no longer shows this
  // recruiter (404) reads as "no live envelope".
  async findEnvelopeForDocument(tenant_id: string, document_ref: string, document_revision_ref: string, actor?: SignatureActor): Promise<EnvelopeSummary | null> {
    const g = await this.grant(tenant_id, actor);
    const route = await this.routes.findRoute(tenant_id, document_ref, document_revision_ref);
    if (route === null || route.provider !== 'aramo_sign') return null;
    let env: EnvelopeSummary;
    try {
      env = await this.sign.call<EnvelopeSummary>('GET', `/v1/sign/api/envelopes/${encodeURIComponent(route.provider_envelope_ref)}`, g);
    } catch (e) {
      if (e instanceof AramoError && e.statusCode === 404) return null;
      throw e;
    }
    return NON_TERMINAL.has(env.status) ? env : null;
  }

  async remindEnvelopeSigner(tenant_id: string, envelope_id: string, actor?: SignatureActor): Promise<EnvelopeSummary> {
    return this.sign.call<EnvelopeSummary>('POST', `/v1/sign/api/envelopes/${encodeURIComponent(envelope_id)}/remind`, await this.grant(tenant_id, actor));
  }

  // D-12 — Sign-owned availability for this recruiter's delegated authority.
  async availability(tenant_id: string, actor: SignatureActor): Promise<{
    available: boolean;
    reason: 'NOT_SUBSCRIBED' | 'LIMIT_REACHED' | null;
    allowance: { limit: number | null; unlimited: boolean; used: number; remaining: number | null; period_start: string; period_end: string; threshold: string } | null;
  }> {
    return this.sign.call('GET', '/v1/sign/api/availability', await this.sign.userGrant(actor, tenant_id));
  }
}
