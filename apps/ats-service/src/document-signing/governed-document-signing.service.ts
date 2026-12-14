import { Injectable } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { DocumentsRepository, RenderService } from '@aramo/ats-documents';
import { type RenderModel } from '@aramo/documents-rendering';
import type { ProviderFieldInput, SignatureActor } from '@aramo/documents-contracts';

import type { SignatureRouter } from './signature-router.js';

// GOVERNED DOCUMENT SIGNING — the single reusable application-level capability that owns the
// common mechanics of preparing, sending, reminding, and reading the state of a governed,
// e-signed document (PO/architecture ruling, Offer & Start). Business domains stay authoritative
// for WHY a document exists and WHEN it is required — Offer owns the OFFER_LETTER lifecycle,
// Pre-start/DocumentRequirement owns CLIENT_NDA, RTR owns right-to-represent — and each passes
// authoritative inputs (document type, resolved render model, associations, recipient). This
// layer owns HOW: create + freeze an immutable revision, duplicate-envelope-guarded send,
// same-envelope reminder, derived signing state, executed artifact + certificate. It is NOT a
// workflow engine and holds no business state; Documents owns document/revision/artifact, E-sign
// owns signer/envelope/execution. Extracted from the RTR + offer-document orchestrators so send/
// remind/signing-state mechanics are defined once, not re-implemented per document type.

export interface GovernedSigner {
  readonly email: string;
  readonly name: string;
}

export interface GovernedDocumentAssociation {
  readonly resource_type: string;
  readonly resource_id: string;
  readonly relationship: string;
}

export interface GovernedSigningState {
  readonly document_id: string;
  readonly status: string;
  readonly document_status: string;
  readonly preview_available: boolean;
  readonly executed_available: boolean;
  readonly certificate_available: boolean;
}

// Addendum S6 ruling 2 — the actor credential reaches ONLY the native Aramo Sign
// provider; an external provider (DocuSign, Adobe) never receives it.
function actorFor(provider: string, actor: SignatureActor | undefined): SignatureActor | undefined {
  return provider === 'aramo_sign' ? actor : undefined;
}

@Injectable()
export class GovernedDocumentSigningService {
  constructor(
    private readonly documents: DocumentsRepository,
    private readonly render: RenderService,
    // Multi-Provider directive §D/§E — the provider is chosen per request: new
    // requests go to the tenant's selected provider after the availability check;
    // existing requests stay with the provider frozen on them.
    private readonly router: SignatureRouter,
  ) {}

  // The SINGLE canonical derived signing status (DOC-5/DOC-6/journey parity): a read-model label
  // over the write-back-authoritative Document.status — no second stored authority.
  deriveStatus(documentStatus: string): string {
    if (documentStatus === 'EXECUTED') return 'EXECUTED';
    if (documentStatus === 'PREPARED' || documentStatus === 'EXECUTION_PENDING') return 'AWAITING_SIGNATURE';
    if (documentStatus === 'DRAFT') return 'REQUESTED';
    return documentStatus;
  }

  // prepare — create the governed Document (+ associations) and FREEZE an immutable revision now
  // from the domain-resolved render model. Freezing at prepare time (not send time) makes send
  // idempotent + duplicate-envelope-guardable against a stable revision.
  async prepare(input: {
    tenant_id: string;
    document_type_id: string;
    // Documents Amendment A3-1 — the type's key and name, stored with the document (ats_documents).
    document_type_key: string;
    document_type_name: string;
    title: string;
    execution_mode: string;
    source_kind: string;
    created_by: string;
    requestId: string;
    associations: readonly GovernedDocumentAssociation[];
    render: RenderModel;
    // Durable provenance (INV-2) — the pinned template version, when the domain rendered from a
    // governed template (RTR). Omitted for inline-model documents (offer letter).
    template_version_id?: string;
    // Pipeline & RTR Recon Remediation Directive v1.0 R2 (DEF-8) — reuse the live DRAFT for the same
    // type + associations instead of creating a duplicate (race-safe). Opt-in (RTR); offer letters
    // keep creating a fresh document.
    reuse_live_draft?: boolean;
  }): Promise<{ document_id: string; revision_id: string; reused?: boolean }> {
    if (input.reuse_live_draft === true) {
      const { document, reused } = await this.documents.createDocumentReusingDraft({
        tenant_id: input.tenant_id,
        document_type_id: input.document_type_id,
        document_type_key: input.document_type_key,
        document_type_name: input.document_type_name,
        title: input.title,
        execution_mode: input.execution_mode,
        source_kind: input.source_kind,
        created_by: input.created_by,
        associations: input.associations.map((a) => ({ ...a })),
        request_id: input.requestId,
      });
      if (reused) {
        // A reused draft keeps its frozen revision (no re-render, INV-3). Only a draft whose
        // freeze never completed gets one now.
        const current = await this.documents.getCurrentRevision(input.tenant_id, document.id);
        if (current !== null) return { document_id: document.id, revision_id: current.id, reused: true };
      }
      try {
        const frozen = await this.render.generateRevision({
          tenant_id: input.tenant_id,
          document_id: document.id,
          actor_id: input.created_by,
          requestId: input.requestId,
          template_version_id: input.template_version_id,
          model: input.render,
        });
        return { document_id: document.id, revision_id: frozen.revision_id, reused };
      } catch (e) {
        // A concurrent request reused this draft and froze it first (unique revision number):
        // the draft now has its one frozen revision — return it, never a second.
        const winner = reused ? await this.documents.getCurrentRevision(input.tenant_id, document.id) : null;
        if (winner !== null) return { document_id: document.id, revision_id: winner.id, reused: true };
        throw e;
      }
    }
    const doc = await this.documents.createDocument({
      tenant_id: input.tenant_id,
      document_type_id: input.document_type_id,
      document_type_key: input.document_type_key,
      document_type_name: input.document_type_name,
      title: input.title,
      execution_mode: input.execution_mode,
      source_kind: input.source_kind,
      created_by: input.created_by,
      associations: input.associations.map((a) => ({ ...a })),
      request_id: input.requestId,
    });
    const rendered = await this.render.generateRevision({
      tenant_id: input.tenant_id,
      document_id: doc.id,
      actor_id: input.created_by,
      requestId: input.requestId,
      template_version_id: input.template_version_id,
      model: input.render,
    });
    return { document_id: doc.id, revision_id: rendered.revision_id };
  }

  // send — consume the frozen revision, duplicate-envelope-guard (a repeat returns the existing
  // non-terminal envelope, never a second), transition DRAFT→PREPARED (idempotent), then create +
  // send the envelope. The caller supplies the authoritative subject/recipient (server-resolved).
  async send(input: {
    tenant_id: string;
    document_id: string;
    subject: string;
    execution_mode: string;
    recipient: GovernedSigner;
    created_by: string;
    requestId: string;
    actor?: SignatureActor;
  }): Promise<{ document_id: string; envelope_id: string; status: string }> {
    const revision = await this.documents.getCurrentRevision(input.tenant_id, input.document_id);
    if (revision === null || revision.content_sha256 === null) {
      throw new AramoError('VALIDATION_ERROR', 'document has no prepared revision to send; prepare it first', 422, {
        requestId: input.requestId,
        details: { document_id: input.document_id },
      });
    }
    // Duplicate-envelope guard (W1-C1/§19): never mint a second active envelope for the same
    // (tenant, document, frozen revision). >1 live ⇒ ESIGN_ENVELOPE_AMBIGUOUS from the port.
    const frozen = await this.router.forDocument(input.tenant_id, input.document_id, revision.id);
    const frozenActor = actorFor(frozen.provider, input.actor);
    const existing = await frozen.port.findEnvelopeForDocument(input.tenant_id, input.document_id, revision.id, frozenActor);
    if (existing !== null) {
      // A DRAFT envelope is one whose send was refused or failed before acceptance
      // (e.g. the Aramo Sign allowance was used up): send it now rather than report
      // it as already sent. Anything else is in flight and is returned as is.
      if (existing.status === 'DRAFT') {
        const sent = await frozen.port.sendEnvelope(input.tenant_id, existing.envelope_id, undefined, frozenActor);
        return { document_id: input.document_id, envelope_id: existing.envelope_id, status: sent.status };
      }
      return { document_id: input.document_id, envelope_id: existing.envelope_id, status: existing.status };
    }
    // The talent's signature fields come from the signature block the renderer drew on
    // the frozen revision (DOC-TEMPLATE-ADMIN-RTR-1 A1 / B2 — geometry frozen in the
    // render_manifest). A signature-mode document without that block is refused BEFORE
    // anything is prepared or created: an envelope with no signature field would let a
    // click complete the signing with nothing signed.
    const fields = signatureFieldsFromManifest(revision.render_manifest);
    if (input.execution_mode !== 'ACKNOWLEDGEMENT' && !fields.some((f) => f.field_type === 'SIGNATURE')) {
      throw new AramoError(
        'VALIDATION_ERROR',
        'this document has no signature area for the signer; request a new document and send that one',
        422,
        { requestId: input.requestId, details: { document_id: input.document_id, reason: 'no_signature_field' } },
      );
    }
    // Asserted BEFORE anything is prepared or created: a refused send leaves no trace.
    const target = await this.router.forNewSend(input.tenant_id, input.requestId, input.actor);
    const targetActor = actorFor(target.provider, input.actor);
    await this.documents.prepareDocument({
      tenant_id: input.tenant_id,
      document_id: input.document_id,
      actor_id: input.created_by,
      request_id: input.requestId,
    });
    const envelope = await target.port.createEnvelope({
      tenant_id: input.tenant_id,
      subject: input.subject,
      execution_mode: input.execution_mode,
      created_by: input.created_by,
      documents: [
        {
          document_ref: input.document_id,
          document_revision_ref: revision.id,
          source_sha256: revision.content_sha256,
          title: input.subject,
          ordinal: 1,
        },
      ],
      signers: [{ email: input.recipient.email, name: input.recipient.name, signing_order: 1 }],
      fields,
    }, targetActor);
    await this.router.recordRoute({
      tenant_id: input.tenant_id,
      document_id: input.document_id,
      document_revision_id: revision.id,
      provider: target.provider,
      provider_envelope_ref: envelope.envelope_id,
    });
    const sent = await target.port.sendEnvelope(input.tenant_id, envelope.envelope_id, undefined, targetActor);
    await this.router.recordAccepted(input.tenant_id, target.provider);
    return { document_id: input.document_id, envelope_id: envelope.envelope_id, status: sent.status };
  }

  // remind — same-envelope reminder against the SAME frozen revision + SAME envelope. Allowed ONLY
  // while AWAITING_SIGNATURE (E-sign additionally enforces SENT/IN_PROGRESS). Never re-renders,
  // re-templates, or mints a new envelope. envelope_id is reverse-resolved server-side.
  async remind(input: {
    tenant_id: string;
    document_id: string;
    requestId: string;
    actor?: SignatureActor;
  }): Promise<{ document_id: string; status: string; reminder_sent: true }> {
    const doc = await this.documents.getDocument(input.tenant_id, input.document_id);
    const derived = this.deriveStatus(doc.status);
    if (derived !== 'AWAITING_SIGNATURE') {
      throw new AramoError('ESIGN_REMINDER_NOT_ALLOWED', `document is ${derived}, not awaiting signature`, 409, {
        requestId: input.requestId,
        details: { document_id: input.document_id },
      });
    }
    const revision = await this.documents.getCurrentRevision(input.tenant_id, input.document_id);
    if (revision === null) {
      throw new AramoError('ESIGN_REMINDER_NOT_ALLOWED', 'document has no frozen revision to remind', 409, {
        requestId: input.requestId,
        details: { document_id: input.document_id },
      });
    }
    const frozen = await this.router.forDocument(input.tenant_id, input.document_id, revision.id);
    const remindActor = actorFor(frozen.provider, input.actor);
    const envelope = await frozen.port.findEnvelopeForDocument(input.tenant_id, input.document_id, revision.id, remindActor);
    if (envelope === null) {
      throw new AramoError('ESIGN_ENVELOPE_NOT_FOUND_FOR_DOCUMENT', 'no active signature envelope for this document', 404, {
        requestId: input.requestId,
        details: { document_id: input.document_id },
      });
    }
    await frozen.port.remindEnvelopeSigner(input.tenant_id, envelope.envelope_id, remindActor);
    return { document_id: input.document_id, status: derived, reminder_sent: true };
  }

  // getSigningState — derived status + artifact availability (preview/executed/certificate). The
  // read projection a recruiter surface consumes; stores no second authority.
  async getSigningState(tenant_id: string, document_id: string): Promise<GovernedSigningState> {
    const doc = await this.documents.getDocument(tenant_id, document_id);
    const [unsigned, executed, certificate] = await Promise.all([
      this.documents.listArtifacts(tenant_id, document_id, 'RENDERED_UNSIGNED'),
      this.documents.listArtifacts(tenant_id, document_id, 'EXECUTED'),
      this.documents.listArtifacts(tenant_id, document_id, 'EXECUTION_CERTIFICATE'),
    ]);
    return {
      document_id,
      status: this.deriveStatus(doc.status),
      document_status: doc.status,
      preview_available: unsigned.length > 0,
      executed_available: executed.length > 0,
      certificate_available: certificate.length > 0,
    };
  }
}

// The signer's fields over the frozen signature block: SIGNATURE and SIGN_DATE,
// required, on document 1 for the single signer. SIGNER_NAME is not a field — the
// renderer already printed the talent's name in that column. Coordinates are the
// renderer's own (0-based page, bottom-left origin, PDF points), the same space the
// Sign service stamps in.
function signatureFieldsFromManifest(manifest: unknown): ProviderFieldInput[] {
  const raw = (manifest as { signature_fields?: unknown } | null)?.signature_fields;
  if (!Array.isArray(raw)) return [];
  const out: ProviderFieldInput[] = [];
  for (const f of raw as Array<Record<string, unknown>>) {
    const type = f['field_type'];
    if (type !== 'SIGNATURE' && type !== 'SIGN_DATE') continue;
    const [page, x, y, width, height] = [f['page_number'], f['x'], f['y'], f['width'], f['height']];
    if (typeof page !== 'number' || typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') continue;
    out.push({ document_ordinal: 1, signer_signing_order: 1, field_type: type, page_number: page, x, y, width, height, required: true });
  }
  return out;
}
