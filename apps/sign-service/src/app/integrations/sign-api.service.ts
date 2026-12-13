import { randomUUID } from 'node:crypto';

import { Inject, Injectable, Optional } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import {
  DOCUMENT_STORAGE_PORT,
  type DocumentStoragePort,
  EnvelopeNotFoundError,
  EsignRepository,
  EsignSenderRepository,
  RETENTION_DAYS_MAX,
  RETENTION_DAYS_MIN,
  SignPurgeRepository,
  isPurgeLevel,
  purgeStateFor,
} from '@aramo/sign';
import { ESIGN_SCOPE } from '@aramo/identity';
import { EMAIL_PATTERN, VOID_REASON_MAX, voidReasonProblem } from '@aramo/sign-client';
import { AllowanceService, ESIGN_ENVELOPE_ALLOWANCE, SIGN_PRODUCT_KEY } from '@aramo/subscription';
import { SafePdfPipeline, UnsafePdfError, flattenPdfForm } from '@aramo/documents-rendering';
import type { ProviderFieldInput } from '@aramo/documents-contracts';
import { PDFDocument } from 'pdf-lib';

import { AramoSignStorageGate } from '../billing/aramo-sign-storage.gate.js';
import { type CreatedDocumentRef, type CreatedSignerRef, resolveAndValidateFields } from '../envelope-field-mapper.js';
import { NativeAramoSignatureProvider } from '../native-aramo-signature.provider.js';
import { SignPurgeService } from '../retention/sign-purge.service.js';
import { SenderEnvelopeService } from '../sender/sender-envelope.service.js';
import { SenderTemplatesService, type FromTemplateBody } from '../sender/sender-templates.service.js';

import type { SignIntegrationContext } from './sign-api.guard.js';

// Sign Unified Product S-4 (directive §4.4.5) — the Sign API: one versioned
// contract for every integrating application (the ATS first). Every operation
// runs as the token's principal, in the token's tenant, and is limited to:
//   - installation isolation: an integration acts ONLY on envelopes its own
//     application created (this installation, or — for envelopes created before
//     installations existed — the same application key in the same tenant);
//   - ownership: its own envelopes, or any of them with sign:envelope:read:all /
//     sign:envelope:manage:all;
//   - metering: every send goes through the native provider's allowance gate.
// Reference documents (Aramo Core Documents) are for FIRST_PARTY applications
// only; any application may upload PDFs.

const MAX_TITLE = 200;
const MAX_SIGNERS = 10;
const EMAIL_RE = EMAIL_PATTERN;

export interface CreateBody {
  subject?: unknown;
  documents?: unknown;
  signers?: unknown;
  fields?: unknown;
  send?: unknown;
  // Multi-Signer §4 — PARALLEL (default) | SEQUENTIAL.
  routing_mode?: unknown;
}

function bad(requestId: string, message: string, details?: Record<string, unknown>): AramoError {
  return new AramoError('VALIDATION_ERROR', message, 400, { requestId, ...(details !== undefined ? { details } : {}) });
}

// The recipient rules of the Sign API (create and replace): a name and a valid email each,
// no repeated email, signing positions exactly 1..N.
function normalizeSigners(raw_signers: unknown, requestId: string): { name: string; email: string; signing_order: number }[] {
  if (!Array.isArray(raw_signers) || raw_signers.length === 0 || raw_signers.length > MAX_SIGNERS) throw bad(requestId, `signers: 1 to ${MAX_SIGNERS} required`);
  const signers = (raw_signers as unknown[]).map((raw: unknown, i: number) => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const name = typeof o['name'] === 'string' ? o['name'].trim() : '';
    const email = typeof o['email'] === 'string' ? o['email'].trim() : '';
    if (name === '' || name.length > MAX_TITLE) throw bad(requestId, `signer ${i + 1} needs a name`, { index: i });
    if (!EMAIL_RE.test(email) || email.length > 254) throw bad(requestId, `signer ${i + 1} needs a valid email`, { index: i });
    const order = o['signing_order'] === undefined ? i + 1 : o['signing_order'];
    if (typeof order !== 'number' || !Number.isInteger(order) || order < 1) throw bad(requestId, `signer ${i + 1}: signing_order must be a positive integer`, { index: i });
    return { name, email, signing_order: order };
  });
  // Multi-Signer §6 — refused before any write: a repeated email, and signing
  // positions that are not exactly 1..N (unique and contiguous).
  const emails = new Set<string>();
  for (const [i, s] of signers.entries()) {
    const k = s.email.toLowerCase();
    if (emails.has(k)) throw bad(requestId, `signer ${i + 1} repeats an email already on this envelope`, { index: i, reason: 'duplicate_signer_email' });
    emails.add(k);
  }
  const orders = signers.map((s) => s.signing_order).sort((a, b) => a - b);
  if (orders.some((o, i) => o !== i + 1)) throw bad(requestId, 'signing_order values must be 1 to N with no gaps or repeats', { reason: 'invalid_signing_order' });
  return signers;
}

const LIST_LIMIT_MAX = 100;
const STATUSES = new Set(['DRAFT', 'SENT', 'IN_PROGRESS', 'COMPLETED', 'DECLINED', 'VOIDED', 'EXPIRED']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ListQuery {
  status?: unknown;
  updated_since?: unknown;
  cursor?: unknown;
  limit?: unknown;
}

@Injectable()
export class SignApiService {
  private readonly safePdf = new SafePdfPipeline();

  constructor(
    private readonly repo: EsignRepository,
    private readonly provider: NativeAramoSignatureProvider,
    private readonly allowance: AllowanceService,
    private readonly storageGate: AramoSignStorageGate,
    @Inject(DOCUMENT_STORAGE_PORT) private readonly storage: DocumentStoragePort,
    // Retention and Purge directive (ebd41d99) W1/§3.7 — the retention setting over the API
    // and the envelope's purge state. Optional: absent in tests that do not wire it.
    @Optional() private readonly purges?: SignPurgeRepository,
    @Optional() private readonly purgeEngine?: SignPurgeService,
    // Public API Phase 1 (R-3) — templates and draft editing reuse the Sign rules in place.
    @Optional() private readonly templates?: SenderTemplatesService,
    @Optional() private readonly drafts?: EsignSenderRepository,
    // Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-9 — the person's sending conditions.
    @Optional() private readonly senders?: SenderEnvelopeService,
  ) {}

  // D-12 — the Sign-owned availability contract (replaces direct subscription reads).
  async availability(auth: AuthContextType, integ?: SignIntegrationContext, requestId = '') {
    if (integ !== undefined) this.assertNotEventGrant(integ, requestId);
    const status = await this.allowance.getStatus(auth.tenant_id, SIGN_PRODUCT_KEY, ESIGN_ENVELOPE_ALLOWANCE);
    if (!status.subscribed) return { available: false, reason: 'NOT_SUBSCRIBED' as const, allowance: null };
    const allowance = {
      limit: status.limit,
      unlimited: status.limit === null,
      used: status.used,
      remaining: status.remaining,
      period_start: status.period_start.toISOString(),
      period_end: status.period_end.toISOString(),
      threshold: status.threshold,
    };
    const exhausted = status.remaining !== null && status.remaining <= 0;
    return { available: !exhausted, reason: exhausted ? ('LIMIT_REACHED' as const) : null, allowance };
  }

  // Addendum S6 — an event-bound grant reads ONE envelope's executed documents and
  // completion evidence, and nothing else (no availability, list, create, send,
  // remind, void or general read).
  private assertNotEventGrant(integ: SignIntegrationContext, requestId: string): void {
    if (integ.grant_kind === 'EVENT_ARTIFACT') {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'This grant only reads one completed document', 403, { requestId, details: { reason: 'grant_restricted' } });
    }
  }

  private async artifactEnvelope(auth: AuthContextType, integ: SignIntegrationContext, envelope_id: string, requestId: string) {
    if (integ.grant_kind !== 'EVENT_ARTIFACT') return this.visible(auth, integ, envelope_id, requestId);
    if (integ.bound_envelope_id !== envelope_id) throw new AramoError('ENVELOPE_NOT_FOUND', `envelope ${envelope_id} not found`, 404, { requestId });
    try {
      return await this.repo.getEnvelope(auth.tenant_id, envelope_id);
    } catch (e) {
      if (e instanceof EnvelopeNotFoundError) throw new AramoError('ENVELOPE_NOT_FOUND', `envelope ${envelope_id} not found`, 404, { requestId });
      throw e;
    }
  }

  // Loads the envelope only if this integration may see it (isolation + ownership).
  private async visible(auth: AuthContextType, integ: SignIntegrationContext, envelope_id: string, requestId: string) {
    this.assertNotEventGrant(integ, requestId);
    let env;
    try {
      env = await this.repo.getEnvelope(auth.tenant_id, envelope_id);
    } catch (e) {
      if (e instanceof EnvelopeNotFoundError) throw new AramoError('ENVELOPE_NOT_FOUND', `envelope ${envelope_id} not found`, 404, { requestId });
      throw e;
    }
    const sameInstallation = env.installation_id === integ.installation_id;
    const legacySameApp = env.installation_id === null && env.source_application === integ.application_key;
    const owned = env.created_by === auth.sub;
    const readAll = auth.scopes.includes(ESIGN_SCOPE.ENVELOPE_READ_ALL);
    if (!(sameInstallation || legacySameApp) || !(owned || readAll)) {
      throw new AramoError('ENVELOPE_NOT_FOUND', `envelope ${envelope_id} not found`, 404, { requestId });
    }
    return env;
  }

  private async changeable(auth: AuthContextType, integ: SignIntegrationContext, envelope_id: string, requestId: string) {
    const env = await this.visible(auth, integ, envelope_id, requestId);
    if (env.created_by !== auth.sub && !auth.scopes.includes(ESIGN_SCOPE.ENVELOPE_MANAGE_ALL)) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Only the envelope’s sender can change it', 403, {
        requestId,
        details: { reason: 'envelope_not_owned', missing_scopes: [ESIGN_SCOPE.ENVELOPE_MANAGE_ALL] },
      });
    }
    return env;
  }

  async get(auth: AuthContextType, integ: SignIntegrationContext, id: string, requestId: string) {
    await this.visible(auth, integ, id, requestId);
    const envelope = await this.provider.getEnvelope(auth.tenant_id, id);
    if (this.purges === undefined) return envelope;
    // §3.7 — DocuSign purgeState (documents_queued … documents_dequeued, or executed) and its due date.
    const s = await this.purges.status(auth.tenant_id, id);
    return {
      ...envelope,
      purge_state: s === null ? null : purgeStateFor(s.state, s.level),
      purge_due_at: s === null || s.state !== 'QUEUED' ? null : s.due_at.toISOString(),
    };
  }

  // Retention and Purge directive (ebd41d99) W1 — the tenant's retention setting over the Sign
  // API (the installation's tenant). Reading needs sign:envelope:read; writing needs
  // sign:settings:manage (the installation's Sign role, e.g. sign_admin). Writes are refused
  // while purge is disabled (SIGN_PURGE_ENABLED unset), exactly as in the sender workspace.
  async getRetentionPolicy(auth: AuthContextType, integ: SignIntegrationContext, requestId: string) {
    this.assertNotEventGrant(integ, requestId);
    const p = await this.retention(requestId).getPolicy(auth.tenant_id);
    return {
      retention_days: p.retention_days,
      purge_level: p.purge_level,
      updated_at: p.updated_at !== null ? p.updated_at.toISOString() : null,
      can_edit: this.purgeEngine?.enabled === true && auth.scopes.includes(ESIGN_SCOPE.SETTINGS_MANAGE),
    };
  }

  async setRetentionPolicy(auth: AuthContextType, integ: SignIntegrationContext, body: { retention_days?: unknown; purge_level?: unknown }, requestId: string) {
    this.assertNotEventGrant(integ, requestId);
    if (this.purgeEngine?.enabled !== true) {
      throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'Document retention and purge are not enabled', 403, { requestId, details: { reason: 'purge_not_enabled' } });
    }
    const days = body?.retention_days;
    if (!(days === null || (typeof days === 'number' && Number.isInteger(days) && days >= RETENTION_DAYS_MIN && days <= RETENTION_DAYS_MAX))) {
      throw new AramoError('VALIDATION_ERROR', `retention_days must be null (keep forever) or an integer ${RETENTION_DAYS_MIN}..${RETENTION_DAYS_MAX}`, 400, { requestId, details: { reason: 'invalid_retention_days' } });
    }
    const level = body?.purge_level ?? 'DOCUMENTS';
    if (!isPurgeLevel(level)) throw new AramoError('VALIDATION_ERROR', 'purge_level is not recognised', 400, { requestId, details: { reason: 'invalid_purge_level' } });
    const p = await this.retention(requestId).setPolicy(auth.tenant_id, { retention_days: days, purge_level: level }, auth.sub);
    return { retention_days: p.retention_days, purge_level: p.purge_level, updated_at: p.updated_at !== null ? p.updated_at.toISOString() : null, can_edit: true };
  }

  private retention(requestId: string): SignPurgeRepository {
    if (this.purges === undefined) throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'Document retention is not available', 403, { requestId, details: { reason: 'purge_not_enabled' } });
    return this.purges;
  }

  async evidence(auth: AuthContextType, integ: SignIntegrationContext, id: string, requestId: string) {
    await this.artifactEnvelope(auth, integ, id, requestId);
    return this.provider.getEvidence(auth.tenant_id, id);
  }

  async executed(auth: AuthContextType, integ: SignIntegrationContext, id: string, requestId: string) {
    await this.artifactEnvelope(auth, integ, id, requestId);
    return this.provider.getExecutedArtifacts(auth.tenant_id, id);
  }

  async forDocument(auth: AuthContextType, integ: SignIntegrationContext, document_ref: string, revision_ref: string, requestId: string) {
    this.assertNotEventGrant(integ, requestId);
    const envelope = await this.provider.findEnvelopeForDocument(auth.tenant_id, document_ref, revision_ref);
    if (envelope === null) return { envelope: null };
    try {
      await this.visible(auth, integ, envelope.envelope_id, requestId);
    } catch {
      return { envelope: null };
    }
    return { envelope };
  }

  async send(auth: AuthContextType, integ: SignIntegrationContext, id: string, requestId: string) {
    await this.changeable(auth, integ, id, requestId);
    // Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-9 — an application acting AS a person sends under
    // that person's own sending conditions (one rule, one place: SenderEnvelopeService). An
    // application acting alone (APPLICATION mode, e.g. the ATS) is unchanged.
    if (integ.mode === 'USER') await this.senders?.assertPersonMaySendViaApi(auth, requestId);
    return this.provider.sendEnvelope(auth.tenant_id, id, auth.sub);
  }

  async remind(auth: AuthContextType, integ: SignIntegrationContext, id: string, requestId: string, signer_id?: unknown) {
    await this.changeable(auth, integ, id, requestId);
    if (signer_id !== undefined && typeof signer_id !== 'string') throw bad(requestId, 'signer_id must be a string', { field: 'signer_id' });
    return this.provider.remindEnvelopeSigner(auth.tenant_id, id, auth.sub, signer_id);
  }

  async void(auth: AuthContextType, integ: SignIntegrationContext, id: string, reason: unknown, requestId: string) {
    if (typeof reason !== 'string' || voidReasonProblem(reason) !== null) throw bad(requestId, `reason is required (at most ${VOID_REASON_MAX} characters)`);
    await this.changeable(auth, integ, id, requestId);
    return this.provider.voidEnvelope(auth.tenant_id, id, reason.trim(), auth.sub);
  }

  async create(auth: AuthContextType, integ: SignIntegrationContext, body: CreateBody, requestId: string) {
    this.assertNotEventGrant(integ, requestId);
    const subject = typeof body?.subject === 'string' ? body.subject.trim() : '';
    if (subject === '' || subject.length > MAX_TITLE) throw bad(requestId, `subject is required (at most ${MAX_TITLE} characters)`);
    if (!Array.isArray(body.documents) || body.documents.length === 0 || body.documents.length > 20) throw bad(requestId, 'documents: 1 to 20 required');
    if (!Array.isArray(body.signers) || body.signers.length === 0 || body.signers.length > MAX_SIGNERS) throw bad(requestId, `signers: 1 to ${MAX_SIGNERS} required`);
    if (body.send !== undefined && typeof body.send !== 'boolean') throw bad(requestId, 'send must be a boolean');
    if (body.send === true && !auth.scopes.includes(ESIGN_SCOPE.ENVELOPE_SEND)) {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Sending needs sign:envelope:send', 403, { requestId, details: { missing_scopes: [ESIGN_SCOPE.ENVELOPE_SEND] } });
    }
    // Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-9 — create-and-send acting as a person: the
    // person's sending conditions are checked before anything is written.
    if (body.send === true && integ.mode === 'USER') await this.senders?.assertPersonMaySendViaApi(auth, requestId);

    const signers = normalizeSigners(body.signers, requestId);
    if (body.routing_mode !== undefined && body.routing_mode !== 'PARALLEL' && body.routing_mode !== 'SEQUENTIAL') {
      throw bad(requestId, 'routing_mode must be PARALLEL or SEQUENTIAL', { field: 'routing_mode' });
    }
    const routing_mode = (body.routing_mode ?? 'PARALLEL') as 'PARALLEL' | 'SEQUENTIAL';

    // Validate every document BEFORE any write (uploads are accepted into memory).
    type Doc =
      | { kind: 'reference'; document_ref: string; document_revision_ref: string; title: string; source_sha256: string; ordinal: number }
      | { kind: 'upload'; bytes: Uint8Array; title: string; filename: string; ordinal: number; pages: { width: number; height: number }[] };
    const docs: Doc[] = [];
    let attachmentsRemoved = 0;
    for (const [i, raw] of (body.documents as unknown[]).entries()) {
      const o = (raw ?? {}) as Record<string, unknown>;
      const title = (typeof o['title'] === 'string' && o['title'].trim() !== '' ? o['title'].trim() : `Document ${i + 1}`).slice(0, MAX_TITLE);
      const ordinal = typeof o['ordinal'] === 'number' && Number.isInteger(o['ordinal']) ? (o['ordinal'] as number) : i;
      if (typeof o['document_ref'] === 'string' || typeof o['document_revision_ref'] === 'string') {
        if (integ.application_kind !== 'FIRST_PARTY') {
          throw bad(requestId, `document ${i + 1}: referenced documents are available to Aramo applications only; upload the PDF instead`, { index: i, reason: 'reference_not_allowed' });
        }
        if (typeof o['document_ref'] !== 'string' || typeof o['document_revision_ref'] !== 'string' || typeof o['source_sha256'] !== 'string') {
          throw bad(requestId, `document ${i + 1}: document_ref, document_revision_ref and source_sha256 are required`, { index: i });
        }
        docs.push({ kind: 'reference', document_ref: o['document_ref'], document_revision_ref: o['document_revision_ref'], title, source_sha256: o['source_sha256'], ordinal });
      } else {
        if (typeof o['content_base64'] !== 'string' || o['content_base64'].length === 0) throw bad(requestId, `document ${i + 1}: content_base64 (a PDF) is required`, { index: i });
        let accepted: Uint8Array;
        try {
          // PDF-ATTACH-1 ATT-2 — attached files are removed before the gate.
          const out = await this.safePdf.acceptRemovingAttachments(new Uint8Array(Buffer.from(o['content_base64'], 'base64')));
          accepted = out.bytes;
          attachmentsRemoved += out.attachments_removed;
        } catch (e) {
          if (e instanceof UnsafePdfError) throw bad(requestId, `document ${i + 1} can't be used: ${e.message}`, { index: i, reason: 'unsafe_pdf', pdf_problem: e.problem });
          throw e;
        }
        // FORM-FLATTEN-1 FF-3 — after the gate accepts: a fillable PDF's live form is drawn
        // into its pages (a digitally signed form is kept as it is).
        accepted = (await flattenPdfForm(accepted, { keepSigned: true })).bytes;
        const pdf = await PDFDocument.load(accepted);
        const filename = typeof o['filename'] === 'string' && o['filename'] !== '' ? o['filename'].slice(0, 200) : 'document.pdf';
        docs.push({ kind: 'upload', bytes: accepted, title, filename, ordinal, pages: pdf.getPages().map((p) => ({ width: p.getWidth(), height: p.getHeight() })) });
      }
    }
    if (new Set(docs.map((d) => d.ordinal)).size !== docs.length) throw bad(requestId, 'document ordinals must be unique');

    // Fields are validated in full BEFORE anything is written.
    if (body.fields !== undefined && !Array.isArray(body.fields)) throw bad(requestId, 'fields must be an array');
    const fields = (body.fields ?? []) as ProviderFieldInput[];
    if (fields.length > 500) throw bad(requestId, 'at most 500 fields');
    for (const [i, f] of fields.entries()) {
      const d = docs.find((x) => x.ordinal === f?.document_ordinal);
      if (d?.kind === 'upload') {
        const page = d.pages[f.page_number];
        if (page === undefined || f.x < 0 || f.y < 0 || f.x + (f.width ?? 0) > page.width + 0.5 || f.y + (f.height ?? 0) > page.height + 0.5) {
          throw bad(requestId, `field ${i + 1} lies outside its page`, { index: i });
        }
      }
    }
    try {
      resolveAndValidateFields(
        auth.tenant_id,
        fields,
        docs.map((d) => ({ id: `doc-${d.ordinal}`, ordinal: d.ordinal })),
        signers.map((x) => ({ id: `signer-${x.signing_order}`, signing_order: x.signing_order })),
      );
    } catch (e) {
      throw bad(requestId, e instanceof Error ? e.message : 'invalid fields', { reason: 'invalid_fields' });
    }

    const env = await this.repo.createEnvelope({
      tenant_id: auth.tenant_id,
      subject,
      execution_mode: signers.length > 1 ? 'MULTI_SIGNATURE' : 'SINGLE_SIGNATURE',
      created_by: auth.sub,
      source_application: integ.application_key,
      installation_id: integ.installation_id,
      origin_actor_kind: integ.mode === 'USER' ? 'USER' : 'APPLICATION',
      routing_mode,
    });

    const createdDocs: CreatedDocumentRef[] = [];
    const reserved: string[] = [];
    try {
      for (const d of docs) {
        if (d.kind === 'reference') {
          const row = await this.repo.addDocument({
            tenant_id: auth.tenant_id,
            envelope_id: env.id,
            document_ref: d.document_ref,
            document_revision_ref: d.document_revision_ref,
            title: d.title,
            source_sha256: d.source_sha256,
            ordinal: d.ordinal,
          });
          createdDocs.push({ id: row.id, ordinal: d.ordinal });
        } else {
          const object_id = randomUUID();
          const key = this.storage.plannedSourceKey?.(auth.tenant_id, env.id, object_id) ?? `esign/source/${auth.tenant_id}/${env.id}/${object_id}`;
          await this.storageGate.reserveUpload(auth.tenant_id, key, d.bytes.byteLength, requestId);
          reserved.push(key);
          const stored = await this.storage.putOwnedSource({ tenant_id: auth.tenant_id, envelope_id: env.id, filename: d.filename, content_type: 'application/pdf', bytes: d.bytes, object_id });
          const row = await this.repo.addDocument({
            tenant_id: auth.tenant_id,
            envelope_id: env.id,
            source_mode: 'OWNED',
            source_object_key: stored.source_object_key,
            content_type: 'application/pdf',
            byte_size: stored.byte_size,
            title: d.title,
            source_sha256: stored.source_sha256,
            ordinal: d.ordinal,
          });
          createdDocs.push({ id: row.id, ordinal: d.ordinal });
        }
      }
    } catch (e) {
      for (const key of reserved) await this.storageGate.release(auth.tenant_id, key).catch(() => undefined);
      throw e;
    }

    const createdSigners: CreatedSignerRef[] = [];
    for (const s of signers) {
      const row = await this.repo.addSigner({ tenant_id: auth.tenant_id, envelope_id: env.id, ...s });
      createdSigners.push({ id: row.id, signing_order: s.signing_order });
    }
    if (fields.length > 0) {
      for (const field of resolveAndValidateFields(auth.tenant_id, fields, createdDocs, createdSigners)) await this.repo.addField(field);
    }
    const summary = body.send === true ? await this.provider.sendEnvelope(auth.tenant_id, env.id, auth.sub) : await this.provider.getEnvelope(auth.tenant_id, env.id);
    // PDF-ATTACH-1 ATT-6 — the envelope summary carries no document list, so the count of
    // attached files removed across the uploaded documents is one optional member (only ≥ 1).
    return attachmentsRemoved > 0 ? { ...summary, attachments_removed: attachmentsRemoved } : summary;
  }

  // ── Public API Phase 1 (R-3) ────────────────────────────────────────────────

  // The envelopes this integration created (installation isolation), the caller's own unless
  // it holds sign:envelope:read:all; filter by status and updated_since; cursor pagination.
  async list(auth: AuthContextType, integ: SignIntegrationContext, q: ListQuery, requestId: string) {
    this.assertNotEventGrant(integ, requestId);
    const statuses = typeof q.status === 'string' && q.status !== '' ? q.status.split(',').map((x) => x.trim().toUpperCase()) : [];
    if (statuses.some((x) => !STATUSES.has(x))) throw bad(requestId, 'status must be a comma-separated list of envelope statuses', { field: 'status' });
    let updated_since: Date | undefined;
    if (q.updated_since !== undefined) {
      updated_since = typeof q.updated_since === 'string' ? new Date(q.updated_since) : new Date(NaN);
      if (Number.isNaN(updated_since.getTime())) throw bad(requestId, 'updated_since must be an ISO 8601 date-time', { field: 'updated_since' });
    }
    const limit = q.limit === undefined ? 25 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) throw bad(requestId, `limit must be 1 to ${LIST_LIMIT_MAX}`, { field: 'limit' });
    let after: { updated_at: Date; id: string } | undefined;
    if (q.cursor !== undefined) {
      try {
        const [t, id] = Buffer.from(String(q.cursor), 'base64url').toString('utf8').split('|');
        const at = new Date(t ?? '');
        if (Number.isNaN(at.getTime()) || id === undefined || !UUID_RE.test(id)) throw new Error('bad');
        after = { updated_at: at, id };
      } catch {
        throw bad(requestId, 'cursor is not valid', { field: 'cursor' });
      }
    }
    const rows = await this.repo.listForIntegration({
      tenant_id: auth.tenant_id,
      installation_id: integ.installation_id,
      application_key: integ.application_key,
      ...(auth.scopes.includes(ESIGN_SCOPE.ENVELOPE_READ_ALL) ? {} : { created_by: auth.sub }),
      statuses,
      ...(updated_since !== undefined ? { updated_since } : {}),
      ...(after !== undefined ? { after } : {}),
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((e) => ({
        envelope_id: e.id,
        subject: e.subject,
        status: e.status,
        created_at: e.created_at.toISOString(),
        updated_at: e.updated_at.toISOString(),
        sent_at: e.sent_at?.toISOString() ?? null,
        completed_at: e.completed_at?.toISOString() ?? null,
      })),
      next_cursor: rows.length > limit && last !== undefined ? Buffer.from(`${last.updated_at.toISOString()}|${last.id}`, 'utf8').toString('base64url') : null,
    };
  }

  // Templates: the Sign rule (launch availability, plan) applies as in the workspace. The API
  // permission to use them is sign:envelope:create (R-3; no new scope in Phase 1).
  async listTemplates(auth: AuthContextType, integ: SignIntegrationContext, requestId: string) {
    this.assertNotEventGrant(integ, requestId);
    return this.templatesService(requestId).list(withTemplateUse(auth), requestId);
  }

  // A draft from a template, acting as the user (USER mode). The draft carries the calling
  // application's provenance, so this integration can keep working on it.
  async createFromTemplate(auth: AuthContextType, integ: SignIntegrationContext, body: FromTemplateBody, requestId: string) {
    this.assertNotEventGrant(integ, requestId);
    if (integ.mode !== 'USER') {
      throw new AramoError('INSUFFICIENT_PERMISSIONS', 'Creating from a template acts as a user; use a user token', 403, { requestId, details: { reason: 'user_mode_required' } });
    }
    return this.templatesService(requestId).createEnvelope(withTemplateUse(auth), body ?? {}, requestId, {
      source_application: integ.application_key,
      installation_id: integ.installation_id,
      origin_actor_kind: 'USER',
    });
  }

  // Replace a draft's recipients (signers in signing order), with the same rules as create.
  async replaceRecipients(auth: AuthContextType, integ: SignIntegrationContext, id: string, body: { signers?: unknown }, requestId: string) {
    const env = await this.changeable(auth, integ, id, requestId);
    if (env.status !== 'DRAFT') throw new AramoError('ENVELOPE_ILLEGAL_TRANSITION', 'Only a draft can change its recipients', 409, { requestId, details: { reason: 'not_draft' } });
    const signers = normalizeSigners(body?.signers, requestId).sort((a, b) => a.signing_order - b.signing_order);
    await this.draftsRepo(requestId).replaceDraftRecipients({ tenant_id: auth.tenant_id, envelope_id: id, recipients: signers.map((x) => ({ name: x.name, email: x.email })) });
    return this.provider.getEnvelope(auth.tenant_id, id);
  }

  // Add one PDF to a draft: the same safety gate, attachment removal and form flattening as create.
  async addDocument(auth: AuthContextType, integ: SignIntegrationContext, id: string, body: { title?: unknown; filename?: unknown; content_base64?: unknown }, requestId: string) {
    const env = await this.changeable(auth, integ, id, requestId);
    if (env.status !== 'DRAFT') throw new AramoError('ENVELOPE_ILLEGAL_TRANSITION', 'Only a draft can take documents', 409, { requestId, details: { reason: 'not_draft' } });
    if (typeof body?.content_base64 !== 'string' || body.content_base64.length === 0) throw bad(requestId, 'content_base64 (a PDF) is required', { field: 'content_base64' });
    let accepted: Uint8Array;
    let attachments_removed = 0;
    try {
      const out = await this.safePdf.acceptRemovingAttachments(new Uint8Array(Buffer.from(body.content_base64, 'base64')));
      accepted = out.bytes;
      attachments_removed = out.attachments_removed;
    } catch (e) {
      if (e instanceof UnsafePdfError) throw bad(requestId, `the document can't be used: ${e.message}`, { reason: 'unsafe_pdf', pdf_problem: e.problem });
      throw e;
    }
    accepted = (await flattenPdfForm(accepted, { keepSigned: true })).bytes;
    const pdf = await PDFDocument.load(accepted);
    const title = (typeof body.title === 'string' && body.title.trim() !== '' ? body.title.trim() : 'Document').slice(0, MAX_TITLE);
    const filename = typeof body.filename === 'string' && body.filename !== '' ? body.filename.slice(0, 200) : 'document.pdf';
    const object_id = randomUUID();
    const key = this.storage.plannedSourceKey?.(auth.tenant_id, id, object_id) ?? `esign/source/${auth.tenant_id}/${id}/${object_id}`;
    await this.storageGate.reserveUpload(auth.tenant_id, key, accepted.byteLength, requestId);
    try {
      const stored = await this.storage.putOwnedSource({ tenant_id: auth.tenant_id, envelope_id: id, filename, content_type: 'application/pdf', bytes: accepted, object_id });
      const row = await this.draftsRepo(requestId).addDraftDocument({
        tenant_id: auth.tenant_id,
        envelope_id: id,
        actor_ref: auth.sub,
        title,
        source_object_key: stored.source_object_key,
        content_type: 'application/pdf',
        byte_size: stored.byte_size,
        source_sha256: stored.source_sha256,
        pages: pdf.getPages().map((p) => ({ width: p.getWidth(), height: p.getHeight() })),
        ...(attachments_removed > 0 ? { attachments_removed } : {}),
      });
      return { envelope_document_id: row.id, title, page_count: pdf.getPageCount(), ...(attachments_removed > 0 ? { attachments_removed } : {}) };
    } catch (e) {
      await this.storageGate.release(auth.tenant_id, key).catch(() => undefined);
      throw e;
    }
  }

  private templatesService(requestId: string): SenderTemplatesService {
    if (this.templates === undefined) throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'Templates are not available', 503, { requestId, details: { reason: 'templates_unavailable' } });
    return this.templates;
  }

  private draftsRepo(requestId: string): EsignSenderRepository {
    if (this.drafts === undefined) throw new AramoError('ESIGN_FEATURE_NOT_AVAILABLE', 'Draft editing is not available', 503, { requestId, details: { reason: 'drafts_unavailable' } });
    return this.drafts;
  }
}

// R-3 — a token with sign:envelope:create may use the organization's templates (the workspace
// expresses the same permission as document_template:read).
export function withTemplateUse(auth: AuthContextType): AuthContextType {
  return auth.scopes.includes(ESIGN_SCOPE.ENVELOPE_CREATE) && !auth.scopes.includes('document_template:read')
    ? { ...auth, scopes: [...auth.scopes, 'document_template:read'] }
    : auth;
}
