// The Send flow's controller (handoff §4.6; directive §5, §9; M-A3 §6, §8). Framework-
// free so draft persistence, recovery, sync and conflict handling are unit-tested;
// useSendFlow.ts adapts it to React.
//
// Rules it keeps:
//   - Every change is saved to the encrypted DraftStore at once (survives a restart).
//   - Server writes happen when a document is added online (it is uploaded at once, so a
//     refusal shows in the Add sheet; UAT DOC-06), on entering Fields and Review, on Save as
//     draft and on Send, always with If-Match (syncDraft.ts). The first of them creates the
//     server draft, as on the web. Offline, a PDF stays on the phone and is never refused.
//   - A 412 (revision_mismatch) reloads the envelope from the server, shows "This
//     envelope changed elsewhere", and never overwrites it.
//   - Send is an explicit user action, online only. Nothing is ever sent silently.
import { CLOUD_PICKER_COPY, attachmentsRemovedNotice, fieldImportSummary, fieldImportWarningText } from '@aramo/sign-client';

import { ApiError, isApiError } from '../../api/errors';
import { WORD_COPY, refusalMessage } from '../../api/refusalMessages';
import { newIdempotencyKey } from '../../api/workspaceClient';
import type { DraftStore, SendStep } from '../../state/draftStore';
import { base64Decode, base64Encode } from '../../util/bytes';
import type { EditorField } from '../editor/editorReducer';
import type { PageSize } from '../editor/geometry';
import { readPdfPageSizes } from '../editor/pdfPageSizes';
import type { DocumentBytesStore } from './documentBytes';
import {
  MAX_RECIPIENTS,
  MESSAGE_MAX,
  NO_MESSAGING,
  SUBJECT_MAX,
  defaultSubject,
  effectiveSubject,
  emptyPayload,
  furthestStep,
  isDirty,
  NO_UPLOAD_OPTIONS,
  payloadFromServer,
  withMessaging,
  type UploadOptions,
  type CopyDelivery,
  type IdentityCheck,
  type MessagingBySigner,
  type RecipientMessaging,
  type DirtyFlags,
  type DraftRecipient,
  type RecipientKind,
  type RoutingMode,
  type SendDraft,
  type SendDraftPayload,
  type ServerEnvelope,
} from './draftModel';
import {
  changeKind,
  checkAdd,
  clearDanglingWitnesses,
  isWitnessable,
  takesLinkChecks,
  takesMessaging,
  ROLE_COPY,
  signingRecipients,
  validAccessCode,
  validEmail,
  type AddCheck,
} from './recipientRoles';
import { isRevisionMismatch, type CloudImportSource, type SenderApi, type Versioned } from './senderApi';
import { revisionOf, syncDraft, SendFlowError, type SyncImport, type SyncRemovedAttachments } from './syncDraft';

export const CHANGED_ELSEWHERE = 'This envelope changed elsewhere. Showing the latest version.';

/** The four steps in order (the stepper and Next). */
export const SEND_STEP_ORDER: readonly SendStep[] = ['documents', 'recipients', 'fields', 'review'];

/** What stops Next on a step (null = Next may go on). Next and the stepper share it. */
export function stepBlocker(step: SendStep, p: SendDraftPayload): string | null {
  if (step === 'documents' && p.documents.length === 0) return 'Add a document first.';
  if (step === 'recipients' && p.recipients.length === 0) return 'Add at least one recipient first.';
  return null;
}

/**
 * M-A13 #12 (R-6) — where a tap on a step label goes. Back is always allowed. Forward
 * only when every step before the target passes the check Next runs; otherwise the
 * first failing step, with its message. Nothing moves forward while a save is running.
 */
export function stepTarget(
  from: SendStep,
  to: SendStep,
  p: SendDraftPayload,
  busy = false,
): { readonly step: SendStep; readonly message: string | null } {
  const target = SEND_STEP_ORDER.indexOf(to);
  if (target <= SEND_STEP_ORDER.indexOf(from)) return { step: to, message: null };
  if (busy) return { step: from, message: null };
  for (const step of SEND_STEP_ORDER.slice(0, target)) {
    const message = stepBlocker(step, p);
    if (message) return { step, message };
  }
  return { step: to, message: null };
}

export interface SendFlowDeps {
  readonly drafts: DraftStore;
  readonly bytes: DocumentBytesStore;
  readonly api: SenderApi;
  /** The frozen source PDF of an uploaded document. */
  readonly fetchSource: (envelopeId: string, documentId: string) => Promise<Uint8Array>;
  readonly isOnline: () => boolean;
  readonly newId: () => string;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Feature-Parity §1.7–§1.9 — the server's messaging choices for an envelope. Wired only
   * while a messaging feature is available (the route is refused otherwise); a failure
   * leaves the draft without them.
   */
  readonly loadMessaging?: (envelopeId: string) => Promise<MessagingBySigner>;
}

export interface SendFlowState {
  readonly status: 'loading' | 'ready' | 'failed';
  readonly draft: SendDraft | null;
  readonly step: SendStep;
  readonly busy: null | 'syncing' | 'sending' | 'adding';
  /** Shown after a 412: the server copy replaced the local one. */
  readonly notice: string | null;
  /** A user-facing error for the last action. */
  readonly error: string | null;
  /** The backend's refusal of the last send (rendered by reason in Review). */
  readonly refusal: ApiError | null;
  /** The envelope as last read from the server. */
  readonly server: ServerEnvelope | null;
  /** Raised whenever the server copy replaced the local one (editors re-initialise). */
  readonly generation: number;
}

export interface OpenParams {
  readonly localDraftId?: string | undefined;
  readonly envelopeId?: string | undefined;
  readonly step?: SendStep | undefined;
  /** 'self' = "Sign a document" (M-A4 §6.3): a new draft remembers it for after Send. */
  readonly intent?: 'request' | 'self' | undefined;
}

/** The outcome of adding a recipient. */
export type AddOutcome = 'added' | Exclude<AddCheck, 'ok'> | 'invalid';

/** A successful Send. */
export interface SentEnvelope {
  readonly envelopeId: string;
  /** Signing recipients (copy recipients never sign). */
  readonly signers: number;
  /** The server id of the signing recipient assigned to the user, if any. */
  readonly assignedSignerId: string | null;
}

export interface DocumentAsset {
  readonly base64: string;
  readonly pages: readonly PageSize[];
}

type Listener = (s: SendFlowState) => void;

const OFFLINE_SAVED = 'You’re offline. Your changes are saved on this phone.';
export const WORD_NEEDS_CONNECTION = 'Connect to the internet to add a Word file.';
/** SIGN-FREE-PARITY-1 A3 §5 — a cloud file is fetched by the server, so it needs a connection. */
export const CLOUD_NEEDS_CONNECTION = CLOUD_PICKER_COPY.offline;

/** A3 §5.4 / §4.8 — one cloud import's outcome: added (its document key), or the words to show on its row. */
export type CloudImportOutcome = { readonly ok: true; readonly docKey: string } | { readonly ok: false; readonly message: string };

function messageFor(e: unknown): string {
  if (e instanceof SendFlowError) {
    if (e.reason === 'document_bytes_missing')
      return 'A document is no longer on this phone. Remove it and add it again.';
    if (e.reason === 'pages_unknown')
      return 'A document couldn’t be read. Remove it and add it again.';
    return 'The recipients changed while saving. Check them and try again.';
  }
  if (isApiError(e)) {
    if (e.isNetwork) return OFFLINE_SAVED;
    if (e.reason === 'unsupported_file_type')
      return 'Word files can’t be sent. Save the document as a PDF, then choose the PDF.';
    // M-A13 R-4 — Word conversion refusals (too large, password-protected, not converted).
    if (e.reason in WORD_COPY) return WORD_COPY[e.reason as keyof typeof WORD_COPY];
    // The words for a refused PDF come from the shared map (@aramo/sign-client PDF_PROBLEM_COPY).
    if (e.reason === 'unsafe_pdf') return refusalMessage(e);
    if (e.reason === 'too_many_signers')
      return `An envelope can have at most ${MAX_RECIPIENTS} signers.`;
    const role = (ROLE_COPY as Record<string, string>)[e.reason];
    if (role) return role;
    if (e.reason === 'message_too_long')
      return `The message can be at most ${MESSAGE_MAX} characters.`;
    if (e.reason === 'session_expired') return 'Your session ended. Sign in again.';
    if (e.code === 'ENVELOPE_ILLEGAL_TRANSITION') return 'This envelope was already sent.';
    // UAT DOC-06 — the plan's storage allocation refused the upload (Personal Free: 15 MB).
    // The words are the shared map's (@aramo/sign-client), the same as the web's.
    if (e.code === 'ESIGN_STORAGE_QUOTA_EXCEEDED') return refusalMessage(e);
  }
  return 'Something went wrong. Try again.';
}

/** A failure that may pass on its own (no connection, a server error); the upload is retried later. */
function isTransient(e: unknown): boolean {
  return (
    isApiError(e) &&
    (e.isNetwork || e.status >= 500 || e.reason === 'idempotency_request_in_progress')
  );
}

/**
 * UAT DOC-06 — the server refused this upload itself (storage full, an unsafe PDF, …): a 4xx
 * that is not a version conflict, a busy retry or an ended session.
 */
function isUploadRefusal(e: unknown): boolean {
  if (!isApiError(e) || isTransient(e)) return false;
  if (e.status === 412 || e.reason === 'revision_mismatch') return false;
  return (
    e.status >= 400 &&
    e.status < 500 &&
    e.status !== 401 &&
    e.reason !== 'precondition_required' &&
    e.reason !== 'session_expired'
  );
}

export class SendFlowController {
  private state: SendFlowState = {
    status: 'loading',
    draft: null,
    step: 'documents',
    busy: null,
    notice: null,
    error: null,
    refusal: null,
    server: null,
    generation: 0,
  };
  private readonly listeners = new Set<Listener>();
  private persistChain: Promise<void> = Promise.resolve();
  /** Decoded documents for rendering (memory only). */
  private readonly assets = new Map<string, DocumentAsset>();
  /** B2 — a messaging feature is available, so loadMessaging may be called. */
  private messagingEnabled = false;
  /** UAT DOC-06 — the last sync's failure, and the upload it was refused on (its Idempotency-Key). */
  private lastSyncError: unknown = null;
  private failedUpload: { readonly idempotencyKey: string; readonly error: unknown } | null = null;

  constructor(private readonly deps: SendFlowDeps) {}

  // ── state plumbing ──────────────────────────────────────────────────────────

  get snapshot(): SendFlowState {
    return this.state;
  }

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private set(patch: Partial<SendFlowState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }

  private now(): string {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }

  /** Persist (serialized: the last write always wins on disk). */
  private persist(draft: SendDraft): Promise<void> {
    this.persistChain = this.persistChain.then(
      () => this.deps.drafts.save(draft),
      () => this.deps.drafts.save(draft),
    );
    return this.persistChain;
  }

  /** Wait for pending disk writes (tests, and before leaving the flow). */
  flush(): Promise<void> {
    return this.persistChain;
  }

  private get payload(): SendDraftPayload {
    const d = this.state.draft;
    if (!d) throw new Error('the draft is not open');
    return d.payload;
  }

  /** Apply a local change: state + encrypted disk at once. */
  update(fn: (p: SendDraftPayload) => SendDraftPayload, dirty: Partial<DirtyFlags> = {}): void {
    const d = this.state.draft;
    if (!d) return;
    const next = fn(d.payload);
    // The stored subject follows the generated default until the sender edits it, so
    // lists that read the local draft show a meaningful title.
    const payload: SendDraftPayload = {
      ...next,
      subject: next.subjectEdited ? next.subject : defaultSubject(next),
      dirty: { ...next.dirty, ...dirty },
    };
    const draft: SendDraft = { ...d, payload, step: this.state.step, updatedAt: this.now() };
    this.set({ draft, error: null, refusal: null });
    void this.persist(draft);
  }

  setStep(step: SendStep): void {
    const d = this.state.draft;
    this.set({ step, error: null });
    if (d) void this.persist({ ...d, step });
  }

  /** B2 — whether the server's messaging choices are read when a server draft opens. */
  setMessagingEnabled(on: boolean): void {
    this.messagingEnabled = on;
  }

  /** SIGN-FREE-PARITY-1 S2 — the phone step-up was cleared: the last refusal no longer applies. */
  clearRefusal(): void {
    this.set({ refusal: null, error: null });
  }

  dismissNotice(): void {
    this.set({ notice: null });
  }

  // ── open ────────────────────────────────────────────────────────────────────

  async open(params: OpenParams = {}): Promise<void> {
    try {
      if (params.localDraftId) {
        const local = await this.deps.drafts.load<SendDraftPayload>(params.localDraftId);
        if (local) return this.openLocal(local, params.step);
      }
      if (params.envelopeId) {
        const all = await this.deps.drafts.list();
        const local = all.find((x) => x.envelopeId === params.envelopeId) as SendDraft | undefined;
        if (local && (isDirty(local.payload) || !this.deps.isOnline())) {
          return this.openLocal(local, params.step);
        }
        if (!this.deps.isOnline()) {
          this.set({ status: 'failed', error: 'Connect to the internet to edit this draft.' });
          return;
        }
        const v = await this.deps.api.detail(params.envelopeId);
        if (!v.env.editable) {
          this.set({ status: 'failed', error: 'This envelope can’t be edited any more.' });
          return;
        }
        const draft = await this.draftFromServer(v, local?.localId ?? this.deps.newId());
        await this.persist(draft);
        this.set({
          status: 'ready',
          draft,
          step: params.step ?? furthestStep(draft.payload),
          server: v.env,
        });
        return;
      }
      const draft: SendDraft = {
        localId: this.deps.newId(),
        envelopeId: null,
        baseRevision: null,
        step: 'documents',
        updatedAt: this.now(),
        payload: params.intent === 'self' ? { ...emptyPayload(), selfSign: true } : emptyPayload(),
      };
      // Nothing is written to disk until the sender adds something.
      this.set({ status: 'ready', draft, step: 'documents' });
    } catch (e) {
      this.set({ status: 'failed', error: messageFor(e) });
    }
  }

  private openLocal(local: SendDraft, step: SendStep | undefined): void {
    this.set({
      status: 'ready',
      draft: local,
      step: step ?? (local.step || furthestStep(local.payload)),
    });
  }

  /** The local payload for a server envelope, reading page sizes from the sources. */
  private async draftFromServer(v: Versioned, localId: string): Promise<SendDraft> {
    const known = new Map<string, readonly PageSize[]>();
    const prev = this.state.draft?.payload.documents ?? [];
    for (const d of v.env.documents) {
      const had = prev.find((x) => x.serverId === d.id)?.pages;
      if (had) known.set(d.id, had);
      else {
        const asset = await this.loadServerAsset(v.env.id, d.id).catch(() => null);
        if (asset) known.set(d.id, asset.pages);
      }
    }
    const { payload: base } = payloadFromServer(v.env, v.etag, known);
    const messaging = this.deps.loadMessaging && this.messagingEnabled
      ? await this.deps.loadMessaging(v.env.id).catch(() => new Map<string, RecipientMessaging>())
      : null;
    const payload = messaging ? withMessaging(base, messaging) : base;
    return {
      localId,
      envelopeId: v.env.id,
      baseRevision: v.env.revision,
      step: furthestStep(payload),
      updatedAt: this.now(),
      payload,
    };
  }

  private async loadServerAsset(envelopeId: string, documentId: string): Promise<DocumentAsset> {
    const cached = this.assets.get(documentId);
    if (cached) return cached;
    const bytes = await this.deps.fetchSource(envelopeId, documentId);
    const asset = { base64: base64Encode(bytes), pages: readPdfPageSizes(bytes) };
    this.assets.set(documentId, asset);
    return asset;
  }

  /** Rendering input for a draft document (memory cache, encrypted store, or the server). */
  async documentAsset(docKey: string): Promise<DocumentAsset> {
    const cached = this.assets.get(docKey);
    if (cached) return cached;
    const p = this.payload;
    const doc = p.documents.find((d) => d.key === docKey);
    if (!doc) throw new Error('unknown document');
    let base64: string | null = null;
    if (doc.pendingUpload !== null) base64 = await this.deps.bytes.get(docKey);
    if (base64 === null && doc.serverId && this.state.draft?.envelopeId) {
      const a = await this.loadServerAsset(this.state.draft.envelopeId, doc.serverId);
      base64 = a.base64;
    }
    if (base64 === null) throw new SendFlowError('document_bytes_missing');
    const pages = doc.pages ?? readPdfPageSizes(base64Decode(base64));
    if (!doc.pages) {
      this.update((q) => ({
        ...q,
        documents: q.documents.map((x) => (x.key === docKey ? { ...x, pages } : x)),
      }));
    }
    const asset = { base64, pages };
    this.assets.set(docKey, asset);
    return asset;
  }

  // ── step 1: documents ───────────────────────────────────────────────────────

  /**
   * Add a PDF (picked or scanned). The bytes go to the encrypted store under a fresh
   * Idempotency-Key that every later upload attempt reuses.
   *
   * UAT DOC-06 — online, it is uploaded at once (the Word path below, generalised), so a
   * refusal such as storage full shows in the Add sheet: the document is removed again and
   * the error is kept. A network or server failure keeps it pending, as offline; offline it
   * stays on the phone and is never refused here. Returns its key, or null when not kept.
   */
  async addDocument(input: {
    readonly title: string;
    readonly filename: string;
    readonly bytes: Uint8Array;
    readonly pages?: readonly PageSize[];
    /** FIELD-PARITY-2 A-3 — the upload options for this document (default: the draft's). */
    readonly options?: UploadOptions;
  }): Promise<string | null> {
    const key = await this.addLocal(input);
    if (key === null || !this.deps.isOnline()) return key;
    if (await this.sync()) return key;
    const doc = this.payload.documents.find((d) => d.key === key);
    // Uploaded, and a later stage failed: the document stays and the error shows.
    if (!doc || doc.pendingUpload === null) return key;
    const failed = this.failedUpload;
    if (
      failed !== null &&
      failed.idempotencyKey === doc.pendingUpload.idempotencyKey &&
      isUploadRefusal(failed.error)
    ) {
      const error = this.state.error;
      await this.removeDocument(key);
      this.set({ error });
      return null;
    }
    // Not refused (no connection, a server error): it waits for the next sync, as offline.
    if (isTransient(this.lastSyncError)) this.set({ error: null });
    return key;
  }

  /** Store a document on the phone and add it to the draft, pending upload. */
  private async addLocal(input: {
    readonly title: string;
    readonly filename: string;
    readonly bytes: Uint8Array;
    readonly pages?: readonly PageSize[];
    /** FIELD-PARITY-2 A-3 — the upload options for this document (default: the draft's). */
    readonly options?: UploadOptions;
  }): Promise<string | null> {
    this.set({ busy: 'adding', error: null });
    try {
      let pages: readonly PageSize[] | null = input.pages ?? null;
      if (!pages) {
        try {
          pages = readPdfPageSizes(input.bytes);
        } catch {
          pages = null; // the upload response reports them
        }
      }
      const key = this.deps.newId();
      const base64 = base64Encode(input.bytes);
      await this.deps.bytes.put(key, base64);
      if (pages) this.assets.set(key, { base64, pages });
      this.update((p) => ({
        ...p,
        documents: [
          ...p.documents,
          {
            key,
            serverId: null,
            title: input.title.slice(0, SUBJECT_MAX),
            filename: input.filename,
            pages,
            pendingUpload: { idempotencyKey: newIdempotencyKey(), ...uploadFlags(input.options ?? this.uploadOptions) },
          },
        ],
      }));
      return key;
    } catch (e) {
      this.set({ error: messageFor(e) });
      return null;
    } finally {
      this.set({ busy: null });
    }
  }

  /**
   * M-A13 R-4 (#8) — a Word file (.docx / .doc) is converted to PDF by the server, so it
   * is uploaded right away (it can't be shown or prepared on the phone). A refused or
   * failed upload removes it again and says why; the uploaded PDF then renders from the
   * server like any uploaded document.
   */
  async addWordDocument(input: {
    readonly title: string;
    readonly filename: string;
    readonly bytes: Uint8Array;
  }): Promise<void> {
    if (!this.deps.isOnline()) {
      this.set({ error: WORD_NEEDS_CONNECTION });
      return;
    }
    // FIELD-PARITY-2 A-3 — a Word file is uploaded at once, so its options apply only when the
    // draft already has a signing recipient (the fields they create need one); otherwise it is
    // uploaded plain rather than left waiting.
    const signer = this.payload.recipients.some((r) => r.kind !== 'RECEIVES_COPY');
    const key = await this.addLocal({ ...input, options: signer ? this.uploadOptions : NO_UPLOAD_OPTIONS });
    if (key === null) return;
    // Never render the Word bytes: the asset comes from the server once uploaded.
    this.assets.delete(key);
    const synced = await this.sync();
    const doc = this.payload.documents.find((d) => d.key === key);
    if (!doc || doc.pendingUpload === null) return;
    const error = this.state.error;
    await this.removeDocument(key);
    this.set({
      error: synced || error === null || error === OFFLINE_SAVED ? WORD_NEEDS_CONNECTION : error,
    });
  }

  /**
   * SIGN-FREE-PARITY-1 A3 §5.4 — add ONE file from connected cloud storage (the caller imports
   * several one call each, in order). The server fetches the file and runs the same upload as a
   * device file, so the envelope must exist first: the draft is synced (which creates it), then
   * POST …/documents/cloud-import with If-Match. The uploaded document joins the draft like any
   * uploaded document (rendered from the server), and the attached-files notice is the device
   * upload's. A refusal is returned for that file's row; nothing else changes.
   */
  async addCloudDocument(input: CloudImportSource & { readonly fileId: string; readonly filename: string }): Promise<CloudImportOutcome> {
    if (!this.deps.isOnline()) return { ok: false, message: CLOUD_NEEDS_CONNECTION };
    if (!this.state.draft) return { ok: false, message: messageFor(null) };
    const synced = await this.sync();
    const d = this.state.draft;
    if (!synced || !d?.envelopeId || !d.payload.etag) {
      const error = this.state.error ?? (this.state.notice === CHANGED_ELSEWHERE ? CHANGED_ELSEWHERE : messageFor(null));
      this.set({ error: null });
      return { ok: false, message: error };
    }
    const envelopeId = d.envelopeId;
    const before = revisionOf(d.payload.etag);
    this.set({ busy: 'adding', error: null });
    try {
      // Org Microsoft SharePoint Phase 3 R-7 — a SharePoint library file takes the same path.
      const source: CloudImportSource = 'sharepoint' in input ? { sharepoint: input.sharepoint } : { provider: input.provider };
      const up = await this.deps.api.cloudImport(envelopeId, d.payload.etag, {
        ...source,
        fileId: input.fileId,
        idempotencyKey: newIdempotencyKey(),
      });
      // The import answers without a version (as an upload does): read it. Anything more than
      // this one write since our version is a change made elsewhere: show the server's copy.
      const v = await this.deps.api.detail(envelopeId);
      if (before !== null && v.env.revision !== null && v.env.revision !== before + 1) {
        await this.adoptServer(v);
        const kept = this.payload.documents.find((x) => x.serverId === up.id);
        return kept ? { ok: true, docKey: kept.key } : { ok: false, message: CHANGED_ELSEWHERE };
      }
      const key = this.deps.newId();
      this.update((p) => ({
        ...p,
        etag: v.etag,
        documents: [
          ...p.documents,
          { key, serverId: up.id, title: up.title.slice(0, SUBJECT_MAX), filename: input.filename, pages: up.pages.length > 0 ? up.pages : null, pendingUpload: null },
        ],
      }));
      const notice = removedAttachmentsNotice(up.attachmentsRemoved ? [{ title: up.title, count: up.attachmentsRemoved }] : []);
      this.set({ server: v.env, ...(notice !== null ? { notice } : {}) });
      return { ok: true, docKey: key };
    } catch (e) {
      if (isRevisionMismatch(e)) {
        await this.reloadAfterConflict();
        return { ok: false, message: CHANGED_ELSEWHERE };
      }
      return { ok: false, message: cloudImportMessage(e) };
    } finally {
      this.set({ busy: null });
    }
  }

  /** FIELD-PARITY-2 A-3 — the upload options (sign-web's two choices) for documents added from now on. */
  get uploadOptions(): UploadOptions {
    return this.state.draft?.payload.uploadOptions ?? NO_UPLOAD_OPTIONS;
  }

  /**
   * FIELD-PARITY-2 A-3 — choose the upload options. They apply to documents added from now on
   * and to the documents still waiting for upload (an uploaded one keeps what it was sent with).
   */
  setUploadOptions(options: UploadOptions): void {
    this.update((p) => ({
      ...p,
      uploadOptions: options,
      documents: p.documents.map((d) =>
        d.pendingUpload === null ? d : { ...d, pendingUpload: { idempotencyKey: d.pendingUpload.idempotencyKey, ...uploadFlags(options) } },
      ),
    }));
  }

  /** Remove a document and its fields. An uploaded one is removed on the server (If-Match). */
  async removeDocument(docKey: string): Promise<void> {
    const p = this.payload;
    const doc = p.documents.find((d) => d.key === docKey);
    if (!doc) return;
    const drop = (q: SendDraftPayload): SendDraftPayload => ({
      ...q,
      documents: q.documents.filter((d) => d.key !== docKey),
      fields: q.fields.filter((f) => f.docKey !== docKey),
    });
    if (doc.serverId === null || doc.pendingUpload !== null) {
      await this.deps.bytes.remove(docKey).catch(() => undefined);
      this.assets.delete(docKey);
      this.update(drop, p.fields.some((f) => f.docKey === docKey) ? { fields: true } : {});
      return;
    }
    if (!this.deps.isOnline()) {
      this.set({ error: 'Connect to the internet to remove an uploaded document.' });
      return;
    }
    const envelopeId = this.state.draft!.envelopeId!;
    try {
      const v = await this.deps.api.removeDocument(envelopeId, p.etag!, doc.serverId);
      this.assets.delete(docKey);
      this.update((q) => ({ ...drop(q), etag: v.etag }));
      this.set({ server: v.env });
    } catch (e) {
      if (isRevisionMismatch(e)) await this.reloadAfterConflict();
      else this.set({ error: messageFor(e) });
    }
  }

  /**
   * M-A12 W1-B — rename a document that is not uploaded yet (the server keeps the title
   * of an uploaded one; there is no rename route).
   */
  renameDocument(docKey: string, title: string): void {
    const t = title.trim().slice(0, SUBJECT_MAX);
    const doc = this.payload.documents.find((d) => d.key === docKey);
    if (!t || !doc || doc.pendingUpload === null) return;
    this.update((p) => ({
      ...p,
      documents: p.documents.map((d) => (d.key === docKey ? { ...d, title: t } : d)),
    }));
  }

  /**
   * M-A12 W1-B — move a not-yet-uploaded document up or down past another not-yet-uploaded
   * one (uploaded documents keep the server's order).
   */
  moveDocument(docKey: string, dir: -1 | 1): void {
    const docs = this.payload.documents;
    const i = docs.findIndex((d) => d.key === docKey);
    const j = i + dir;
    const a = docs[i];
    const b = docs[j];
    if (!a || !b || a.pendingUpload === null || b.pendingUpload === null) return;
    this.update((p) => {
      const out = [...p.documents];
      [out[i], out[j]] = [out[j]!, out[i]!];
      return { ...p, documents: out };
    });
  }

  /** A draft created from a template (templates.ts) becomes this flow's envelope. */
  async adoptTemplateEnvelope(v: Versioned, step: SendStep = 'recipients'): Promise<void> {
    const d = this.state.draft;
    if (!d || d.envelopeId !== null || d.payload.documents.length > 0) return;
    const draft = { ...(await this.draftFromServer(v, d.localId)), step };
    await this.persist(draft);
    this.set({ draft, server: v.env, step, generation: this.state.generation + 1 });
  }

  // ── step 2: recipients ──────────────────────────────────────────────────────

  /**
   * Add a recipient (a signer unless `kind` says otherwise). The same checks every
   * recipient goes through: limits per kind, distinct emails, email unless in person.
   */
  addRecipient(
    input: { readonly name: string; readonly email: string },
    kind: RecipientKind = 'SIGNER',
    opts: { readonly assignToMe?: boolean } = {},
  ): AddOutcome {
    const p = this.payload;
    const email = input.email.trim();
    const name = input.name.trim();
    if (email.length > 0 ? !validEmail(email) : name.length === 0) return 'invalid';
    const check = checkAdd(p.recipients, kind, email);
    if (check !== 'ok') return check;
    const r: DraftRecipient = {
      key: this.deps.newId(),
      serverId: null,
      name: name || email,
      email,
      kind,
      copyDelivery: kind === 'RECEIVES_COPY' ? 'ON_COMPLETION' : null,
      ...(opts.assignToMe && kind === 'SIGNER' ? { assignToMe: true } : {}),
    };
    // The wire order (signers, then copies) is applied on save (recipientRoles.wireOrder).
    this.update((q) => ({ ...q, recipients: [...q.recipients, r] }), { recipients: true });
    return 'added';
  }

  /**
   * Signs · In person · Copy (M-A5 §1). Returns the refusal copy, or null when changed.
   * Moving to Copy removes the recipient's fields (a copy recipient has none).
   */
  setRecipientKind(key: string, kind: RecipientKind): string | null {
    const p = this.payload;
    const out = changeKind(p.recipients, key, kind);
    if (!out.ok) return ROLE_COPY[out.reason];
    if (out.recipients.every((r, i) => r === p.recipients[i])) return null;
    this.update(
      (q) => ({
        ...q,
        recipients: out.recipients,
        fields: out.dropsFields ? q.fields.filter((f) => f.recipientKey !== key) : q.fields,
      }),
      { recipients: true, ...(out.dropsFields ? { fields: true } : {}) },
    );
    return null;
  }

  /** When a copy recipient receives their copy (M-A5 §2.1). */
  setCopyDelivery(key: string, delivery: CopyDelivery): void {
    this.update(
      (q) => ({
        ...q,
        recipients: q.recipients.map((r) =>
          r.key === key && r.kind === 'RECEIVES_COPY' ? { ...r, copyDelivery: delivery } : r,
        ),
      }),
      { recipients: true },
    );
  }

  /** Remove a recipient and their fields (handoff §4.6). A witness for them loses its target. */
  removeRecipient(key: string): void {
    this.update(
      (q) => ({
        ...q,
        recipients: clearDanglingWitnesses(q.recipients.filter((r) => r.key !== key)),
        fields: q.fields.filter((f) => f.recipientKey !== key),
      }),
      { recipients: true, fields: true },
    );
  }

  private patchRecipient(
    key: string,
    fn: (r: DraftRecipient) => DraftRecipient | null,
    dirty: Partial<DirtyFlags>,
  ): void {
    const r = this.payload.recipients.find((x) => x.key === key);
    if (!r) return;
    const next = fn(r);
    if (next === null) return;
    this.update(
      (q) => ({ ...q, recipients: q.recipients.map((x) => (x.key === key ? next : x)) }),
      dirty,
    );
  }

  /** Feature-Parity §1.17 — the signing recipient a witness attests for. */
  setWitnessFor(key: string, targetKey: string | null): void {
    const target = targetKey ? this.payload.recipients.find((x) => x.key === targetKey) : null;
    if (targetKey && (!target || !isWitnessable(target) || targetKey === key)) return;
    this.patchRecipient(
      key,
      (r) => (r.kind === 'WITNESS' ? { ...r, witnessForKey: targetKey } : null),
      { recipients: true },
    );
  }

  /** Feature-Parity §1.17 — signers may hand off to someone else. */
  setAllowDelegation(on: boolean): void {
    this.update((q) => ({ ...q, allowDelegation: on }), { meta: true });
  }

  /** SIGN-FREE-PARITY-1 S4 — automatic reminders for this envelope (default on). */
  setAutoReminders(on: boolean): void {
    this.update((q) => ({ ...q, autoRemindersEnabled: on }), { meta: true });
  }

  /**
   * Feature-Parity §1.9 — set (a code) or remove (null) a recipient's access code. Kept
   * only until the recipients are saved; the code is never logged. False when refused.
   */
  setAccessCode(key: string, code: string | null): boolean {
    const r = this.payload.recipients.find((x) => x.key === key);
    if (!r || !takesLinkChecks(r)) return false;
    if (code !== null && !validAccessCode(code)) return false;
    // Removing a code that was never saved simply forgets it.
    const next: DraftRecipient =
      code === null && r.accessCodeSet !== true
        ? (({ accessCode: _c, ...rest }) => rest)(r)
        : { ...r, accessCode: code === null ? null : code.trim() };
    this.patchRecipient(key, () => next, { recipients: true });
    return true;
  }

  /** Feature-Parity §1.9 — the identity check (null = none). */
  setIdentityCheck(key: string, check: IdentityCheck | null): void {
    this.patchRecipient(
      key,
      (r) => (takesLinkChecks(r) ? { ...r, identityCheck: check, identityDirty: true } : null),
      { recipients: true },
    );
  }

  /** SIGN-FREE-PARITY-1 S3 — ask for a code sent to their email before signing (link signers). */
  setEmailCode(key: string, on: boolean): void {
    this.patchRecipient(key, (r) => (takesLinkChecks(r) ? { ...r, emailOtp: on } : null), { recipients: true });
  }

  /** Feature-Parity §1.7–§1.9 — text delivery, the SMS code and the phone (SIGNER only). */
  setMessaging(key: string, patch: Partial<RecipientMessaging>): void {
    this.patchRecipient(
      key,
      (r) =>
        takesMessaging(r)
          ? { ...r, messaging: { ...NO_MESSAGING, ...r.messaging, ...patch }, messagingDirty: true }
          : null,
      {},
    );
  }

  /**
   * Reorder for SEQUENTIAL routing (list position is the signing order). Moves among the
   * signing recipients only: copy recipients never take part in the order (M-A5 §1.6).
   */
  moveRecipient(key: string, delta: -1 | 1): void {
    this.update(
      (q) => {
        const signing = signingRecipients(q.recipients);
        const i = signing.findIndex((r) => r.key === key);
        const other = signing[i + delta];
        if (i < 0 || !other) return q;
        const a = q.recipients.findIndex((r) => r.key === key);
        const b = q.recipients.findIndex((r) => r.key === other.key);
        const next = [...q.recipients];
        [next[a], next[b]] = [next[b]!, next[a]!];
        return { ...q, recipients: next };
      },
      { recipients: true },
    );
  }

  setRouting(mode: RoutingMode): void {
    this.update((q) => ({ ...q, routingMode: mode }), { meta: true });
  }

  // ── step 3 / 4 ──────────────────────────────────────────────────────────────

  setFields(fields: readonly EditorField[]): void {
    this.update((q) => ({ ...q, fields }), { fields: true });
  }

  setSubject(subject: string): void {
    this.update((q) => ({ ...q, subject: subject.slice(0, SUBJECT_MAX), subjectEdited: true }), {
      meta: true,
    });
  }

  /** Plain text, at most 1000 characters (M-A3 §3); the server sanitizes again. */
  setMessage(message: string): void {
    this.update((q) => ({ ...q, message: message.slice(0, MESSAGE_MAX) }), { meta: true });
  }

  // ── server ──────────────────────────────────────────────────────────────────

  /** Push local changes (Save as draft, Review, before Send). True when in sync. */
  async sync(): Promise<boolean> {
    this.lastSyncError = null;
    this.failedUpload = null;
    const d = this.state.draft;
    if (!d) return false;
    if (!this.deps.isOnline()) {
      this.set({ error: null });
      return false;
    }
    if (d.envelopeId !== null && !isDirty(d.payload)) {
      return this.refreshIfChanged();
    }
    this.set({ busy: 'syncing', error: null });
    const base = this.deps.api;
    // UAT DOC-06 — note which upload failed, so a refused document added just now is removed.
    const api: SenderApi = Object.assign(Object.create(base) as SenderApi, {
      upload: async (...args: Parameters<SenderApi['upload']>) => {
        try {
          return await base.upload(...args);
        } catch (e) {
          this.failedUpload = { idempotencyKey: args[2].idempotencyKey, error: e };
          throw e;
        }
      },
    });
    try {
      const result = await syncDraft(
        {
          api,
          bytes: this.deps.bytes,
          // Keep the in-memory draft in step with every saved stage, not only the
          // store: a sync that fails part-way (after the envelope was created) must
          // leave the envelope id and its ETag here, so a retry continues that same
          // envelope instead of creating another one.
          onProgress: (x) => {
            this.set({ draft: x });
            return this.persist(x);
          },
          ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
          ...(this.deps.now ? { now: this.deps.now } : {}),
        },
        { ...d, step: this.state.step },
      );
      const { draft, server } = result;
      const shown = [importNotice(result.imports), removedAttachmentsNotice(result.removedAttachments)].filter((n): n is string => n !== null);
      this.set({ draft, ...(server ? { server } : {}), ...(shown.length > 0 ? { notice: shown.join('\n') } : {}) });
      return true;
    } catch (e) {
      this.lastSyncError = e;
      if (isRevisionMismatch(e)) {
        await this.reloadAfterConflict();
        return false;
      }
      this.set({ error: messageFor(e) });
      return false;
    } finally {
      this.set({ busy: null });
    }
  }

  /** In sync locally: read the envelope; a newer revision means it changed elsewhere. */
  private async refreshIfChanged(): Promise<boolean> {
    const d = this.state.draft!;
    try {
      const v = await this.deps.api.detail(d.envelopeId!);
      if (v.etag !== d.payload.etag) {
        await this.adoptServer(v);
        return false;
      }
      this.set({ server: v.env });
      return true;
    } catch (e) {
      this.set({ error: messageFor(e) });
      return false;
    }
  }

  /** 412: read the current envelope and show it. Local edits are not resubmitted. */
  private async reloadAfterConflict(): Promise<void> {
    const d = this.state.draft;
    if (!d?.envelopeId) return;
    try {
      await this.adoptServer(await this.deps.api.detail(d.envelopeId));
    } catch (e) {
      this.set({ error: messageFor(e) });
    }
  }

  private async adoptServer(v: Versioned): Promise<void> {
    const d = this.state.draft!;
    // Pending local uploads stay pending (their bytes are still on the device), so a
    // document added offline is not lost; everything else follows the server.
    const pendingDocs = d.payload.documents.filter((x) => x.pendingUpload !== null);
    const fresh = await this.draftFromServer(v, d.localId);
    const draft: SendDraft = {
      ...fresh,
      step: this.state.step,
      payload: { ...fresh.payload, documents: [...fresh.payload.documents, ...pendingDocs] },
    };
    await this.persist(draft);
    this.set({
      draft,
      server: v.env,
      generation: this.state.generation + 1,
      notice: CHANGED_ELSEWHERE,
      ...(v.env.editable ? {} : { error: 'This envelope can’t be edited any more.' }),
    });
  }

  /**
   * Send for signature (handoff §4.6): sync, then POST …/send with If-Match. Returns the
   * envelope id and signer count on success; a refusal is kept for Review.
   */
  async send(): Promise<SentEnvelope | null> {
    if (!this.deps.isOnline()) {
      this.set({ error: 'You’re offline. Connect to send.' });
      return null;
    }
    const synced = await this.sync();
    const d = this.state.draft;
    if (!synced || !d?.envelopeId || !d.payload.etag) return null;
    this.set({ busy: 'sending', refusal: null, error: null });
    try {
      const v = await this.deps.api.send(d.envelopeId, d.payload.etag, effectiveSubject(d.payload));
      await this.flush();
      await this.deps.drafts.remove(d.localId);
      this.set({ server: v.env });
      const signing = signingRecipients(v.env.recipients);
      return {
        envelopeId: v.env.id,
        signers: signing.length,
        assignedSignerId: signing.find((r) => r.assignedToMe)?.id ?? null,
      };
    } catch (e) {
      if (isRevisionMismatch(e)) {
        await this.reloadAfterConflict();
        return null;
      }
      if (isApiError(e) && !e.isNetwork) this.set({ refusal: e });
      else this.set({ error: messageFor(e) });
      return null;
    } finally {
      this.set({ busy: null });
    }
  }

  /** Save as draft: kept on the device, and on the server when online. */
  async saveDraft(): Promise<'synced' | 'local'> {
    const d = this.state.draft;
    if (!d) return 'local';
    // UAT AND-12 — an explicit Save marks the draft for sync, so a draft saved offline
    // is written to the server once the phone is back online (pendingDraftSync.ts).
    const saved: SendDraft = { ...d, step: this.state.step, updatedAt: this.now(), pendingSync: true };
    this.set({ draft: saved });
    await this.persist(saved);
    const ok = await this.sync();
    const after = this.state.draft;
    if (ok && after) {
      const done: SendDraft = { ...after, pendingSync: false };
      this.set({ draft: done });
      await this.persist(done);
    }
    await this.flush();
    return ok ? 'synced' : 'local';
  }

  /** Discard: forget the local draft and its waiting files. A server draft stays in Drafts. */
  async discard(): Promise<void> {
    const d = this.state.draft;
    if (!d) return;
    await this.flush();
    for (const doc of d.payload.documents) {
      if (doc.pendingUpload !== null) await this.deps.bytes.remove(doc.key).catch(() => undefined);
    }
    await this.deps.drafts.remove(d.localId);
    this.assets.clear();
  }

  /** True when the envelope already exists on the server. */
  get hasServerEnvelope(): boolean {
    return Boolean(this.state.draft?.envelopeId);
  }
}

/**
 * A3 §4.8 — the words for a cloud file the server refused (the shared refusal map: too large,
 * not found, needs reconnecting, Word conversion, unsafe PDF, storage full), or the flow's own.
 */
function cloudImportMessage(e: unknown): string {
  if (isApiError(e) && !e.isNetwork) {
    if (e.reason in WORD_COPY) return WORD_COPY[e.reason as keyof typeof WORD_COPY];
    return refusalMessage(e);
  }
  return isApiError(e) && e.isNetwork ? CLOUD_NEEDS_CONNECTION : messageFor(e);
}

/** FIELD-PARITY-2 A-3 — the upload flags a pending upload carries (only the chosen ones). */
function uploadFlags(o: UploadOptions): { importFields?: true; applyTextTags?: true } {
  return { ...(o.importFields ? { importFields: true as const } : {}), ...(o.applyTextTags ? { applyTextTags: true as const } : {}) };
}

/**
 * FIELD-PARITY-1 P2-5 / P2-6 — the result of each opted-in upload in plain language (the shared
 * copy): "Lease: 3 fields added · 1 warning", then each warning. Null when nothing was opted in.
 */
/**
 * PDF-ATTACH-1 ATT-8 — the shared notice for each upload whose attached files the server removed:
 * "Lease: We removed 1 attached file from this PDF. …". Null when none were.
 */
export function removedAttachmentsNotice(removed: readonly SyncRemovedAttachments[] | undefined): string | null {
  const lines = (removed ?? []).flatMap((r) => {
    const text = attachmentsRemovedNotice(r.count);
    return text === null ? [] : [`${r.title}: ${text}`];
  });
  return lines.length > 0 ? lines.join('\n') : null;
}

export function importNotice(imports: readonly SyncImport[]): string | null {
  if (imports.length === 0) return null;
  return imports
    .flatMap((i) => [`${i.title}: ${fieldImportSummary(i.result)}`, ...i.result.warnings.map((w) => fieldImportWarningText(w.code))])
    .join('\n');
}
