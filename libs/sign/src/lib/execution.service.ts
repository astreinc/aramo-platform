import { createHash, randomUUID } from 'node:crypto';

import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  DOCUMENT_RENDERING_PORT,
  formWidgetCount,
  type DocumentRenderingPort,
  type LetterheadModel,
  type PreparedField,
  type RenderBlock,
  type RenderModel,
} from '@aramo/documents-rendering';
import { FIELD_CATALOG, fieldValueDisplay, isCircleMark, isFieldTypeKey, type FieldOptions } from '@aramo/sign-fields';

import { PrismaService } from './prisma/prisma.service.js';
import { EsignRepository, type LockingTx } from './esign.repository.js';
import { OutboxService } from './outbox.service.js';
import {
  DOCUMENT_SOURCE_PROVIDER_PORT,
  type DocumentSourceProviderPort,
} from './ports/document-source-provider.port.js';
import {
  type ExecutionProducerPort,
  type ExecutedProductionResult,
} from './ports/execution-producer.port.js';
import { ENVELOPE_NOTIFICATION_SERVICE, type EnvelopeNotificationService } from './envelope-notification.service.js';
import { STORAGE_ACCOUNTING_PORT, type StorageAccountingPort } from './ports/storage-accounting.port.js';
import { SENDER_DIRECTORY_PORT, type SenderDirectoryPort } from './ports/sender-directory.port.js';
import { isWitness, signingRecipients } from './domain/recipients.js';
import { CHECK_FIELD_TYPES, shownFields } from './domain/field-rules.js';
import { ACCESS_CODE_VERIFIED_EVENT } from './domain/access-code.js';
import { SIGNER_VALUES_REUSED_EVENT, reusedValuesCertificateLine } from './domain/reuse-values.js';
import { RECIPIENT_OTP_VERIFIED_EVENT } from './messaging/messaging-rules.js';
import { formatPaymentAmount } from './payments/sign-payment.repository.js';
import {
  EXECUTED_ARTIFACT_INTEGRITY_CONFLICT,
  EXECUTED_DOCUMENT_RECORDED,
  EXECUTION_CERTIFICATE_RECORDED,
  EXECUTED_DOCUMENT_REISSUED,
  EXECUTION_CERTIFICATE_REISSUED,
  ExecutedArtifactIntegrityConflictError,
  type ExecutedArtifactKind,
  type ExecutedArtifactRecordedPayload,
} from './domain/executed-artifact-integrity.js';
import { EXECUTED_ARTIFACT_CUSTODY_PORT, type ExecutedArtifactCustodyPort } from './ports/executed-artifact-custody.port.js';
import { SIGN_BRANDING_PORT, type CertificateBranding, type SignBrandingPort } from './ports/sign-branding.port.js';
import { TrustedTimestampService, type TrustedTimestampView } from './trusted-timestamp/trusted-timestamp.service.js';
import { DocumentSealService, type DocumentSealSummary } from './document-seal/document-seal.service.js';
import {
  ExecutedDocumentReissueRefusedError,
  REISSUE_MARK_FIELD_TYPES,
  type ReissueCause,
  type ReissueOutcome,
  type ReissuedDocument,
} from './executed-document-reissue.js';

// DOC-4 (R-4-3) — executed-document production. On COMPLETED, stamp each filled
// SignatureField onto the frozen source PDF (typed text for TYPED/text fields;
// embedded image for DRAWN/UPLOADED signatures) and hold the executed bytes for
// write-back. ATS-neutral; documents-rendering is the only rendering dependency.

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// Mask a contact identifier for the certificate (§341 — no unnecessary full
// email/phone). j***@example.com / ***-**-1234.
function maskEmail(email: string | null): string {
  // M-A5 §3.5 — an in-person signer may have no email.
  if (email === null) return 'no email';
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

// Parse a `data:image/(png|jpeg);base64,...` data URL into raw bytes + format.
function parseImageDataUrl(value: string): { bytes: Uint8Array; format: 'PNG' | 'JPG' } | null {
  const m = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/=]+)$/.exec(value.trim());
  if (m === null) return null;
  const b64 = m[2];
  if (b64 === undefined) return null;
  const format = m[1] === 'png' ? 'PNG' : 'JPG';
  return { bytes: new Uint8Array(Buffer.from(b64, 'base64')), format };
}

// M-A13 R-1a / R-2 — the placement of one filled, non-check-box field.
//   - A SIGNATURE or INITIALS value that is a valid image data URL is drawn as an
//     IMAGE whatever its signature_method: Android vc2/vc3 and older iOS builds send
//     TYPED with an image value, and that must never print as text.
//   - DRAWN / UPLOADED with a malformed image value is skipped (no typed fallback).
//   - Any other SIGNATURE / INITIALS value is typed text, drawn in the script font.
//   - Every other field is plain text.
// Presentation only: the stored value and signature_method are never changed.
export type PlacementField = {
  id: string;
  field_type: string;
  signer_id: string | null;
  page_number: number;
  x: number;
  y: number;
  width: number | null;
  height: number | null;
  value: string | null;
  signature_method: string | null;
  // FIELD-PARITY-1 P3 — the settings that change how a value prints (absent on older callers).
  options?: unknown;
  font_size?: number | null;
};

/** FIELD-PARITY-1 P3 — how the executed PDF prints values (the envelope's date format). */
export interface PlacementContext {
  readonly date_format?: string | null;
}

export function valuePlacement(
  f: PlacementField,
  stampFor: (signer_id: string | null) => { label: string; id: string },
  ctx: PlacementContext = {},
): PreparedField | null {
  if (f.value === null) return null;
  const isMark = f.field_type === 'SIGNATURE' || f.field_type === 'INITIALS';
  const declaredImage = f.signature_method === 'DRAWN' || f.signature_method === 'UPLOADED';
  const parsed = isMark || declaredImage ? parseImageDataUrl(f.value) : null;
  if (parsed !== null) {
    return {
      field_key: f.id,
      page_number: f.page_number,
      x: f.x,
      y: f.y,
      kind: 'IMAGE',
      image_bytes: parsed.bytes,
      image_format: parsed.format,
      width: f.width ?? undefined,
      height: f.height ?? undefined,
      ...(f.field_type === 'SIGNATURE' ? { stamp: stampFor(f.signer_id) } : {}),
    };
  }
  if (declaredImage) return null; // malformed image value → skip (typed fallback not applied)
  if (isMark) {
    // PX-2 — typed signatures / initials render in the handwriting font, a
    // signature inside the DocuSign-style "Signed by:" stamp.
    return {
      field_key: f.id,
      page_number: f.page_number,
      x: f.x,
      y: f.y,
      value: f.value,
      font: 'SCRIPT',
      ...(f.width !== null ? { width: f.width } : {}),
      ...(f.height !== null ? { height: f.height } : {}),
      ...(f.field_type === 'SIGNATURE' ? { stamp: stampFor(f.signer_id) } : {}),
    };
  }
  // FIELD-PARITY-1 P0-2 — the box size travels with the value, so the renderer draws it
  // inside the box (wrap, shrink, clip). A legacy row with no size renders as before.
  // P3 — DATE prints in the envelope's date format, NUMBER formatted (money with its currency),
  // DROPDOWN as its choice's label (fieldValueDisplay; every other type unchanged), and a fixed
  // font_size (S-7) replaces auto sizing.
  const value = fieldValueDisplay({ field_type: f.field_type, options: (f.options ?? null) as FieldOptions | null }, f.value, { date_format: ctx.date_format ?? null });
  return {
    field_key: f.id,
    page_number: f.page_number,
    x: f.x,
    y: f.y,
    value,
    ...(f.width !== null && f.height !== null ? { width: f.width, height: f.height } : {}),
    ...(f.font_size !== undefined && f.font_size !== null && f.width !== null && f.height !== null ? { font_size: f.font_size } : {}),
  };
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'P2002';
}

// SX-1 — the certificate is rendered and inserted under the envelope row lock, so
// allow more than Prisma's 5 s interactive-transaction default.
const ARTIFACT_TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 } as const;

type EnvelopeFull = Awaited<ReturnType<EsignRepository['getEnvelopeFull']>>;

// Every field of the envelope, in document order (the order the certificate has always read).
function envelopeFields(full: EnvelopeFull): EnvelopeFull['documents'][number]['fields'] {
  return full.documents.flatMap((d) => (d as { fields?: typeof d.fields }).fields ?? []);
}

type ArtifactTx = LockingTx & Pick<PrismaService, 'executedDocument' | 'executionCertificate'>;

// M-A6 §1 — field types stamped as a vector check box (MARK). FIELD-PARITY-1 P1-2 — the
// catalog's boolean types (CHECK_FIELD_TYPES, @aramo/sign-client over @aramo/sign-fields).
const MARK_FIELD_TYPES: ReadonlySet<string> = CHECK_FIELD_TYPES;

/** FIELD-PARITY-2 B-8 — one stored field as the visibility rule reads it at completion. */
export type VisibilityRow = {
  id: string;
  signer_id: string | null;
  field_key?: string | null;
  condition?: unknown;
  value: string | null;
  filled_at: Date | null;
};

/**
 * FIELD-PARITY-2 B-8 (ruling C-4) — the ids of the fields hidden at completion: the one
 * visibility rule (@aramo/sign-client shownFields) applied per signer over ALL that signer's
 * fields in the envelope (a trigger may sit on another document of the same envelope), with the
 * final stored values (the same value reading the server's fill and completion use). Unassigned
 * fields (signer_id NULL) form their own group. Pure and deterministic: it reads only the stored
 * rows. An envelope without conditions hides nothing, so its executed PDF and certificate are
 * exactly as before.
 */
export function hiddenFieldIds(rows: ReadonlyArray<VisibilityRow>): ReadonlySet<string> {
  if (!rows.some((r) => r.condition !== undefined && r.condition !== null)) return new Set();
  const bySigner = new Map<string | null, VisibilityRow[]>();
  for (const r of rows) bySigner.set(r.signer_id, [...(bySigner.get(r.signer_id) ?? []), r]);
  const hidden = new Set<string>();
  for (const group of bySigner.values()) {
    const shown = shownFields(group, (f) => (f.filled_at === null ? null : f.value));
    for (const f of group) if (!shown.has(f)) hidden.add(f.id);
  }
  return hidden;
}

/** FIELD-PARITY-2 B-8 (ruling C-4) — how the certificate marks a field whose condition was not met. */
export const NOT_SHOWN = 'not shown (its condition was not met)';

/**
 * FIELD-PARITY-2 B-8 (ruling C-4) — one certificate line per hidden field of a signer, named as
 * the existing lines name it (a check box as its checkbox line does, a value field by label or
 * type and page). A radio group whose options are all hidden is listed once, by its group; a
 * hidden option of a group that is otherwise shown is listed by itself. The other certificate
 * lines read shownOnly(fields, hidden), so each hidden field appears on this line only.
 */
export function hiddenFieldLines(fields: ReadonlyArray<CertificateField>, signer_id: string, hidden: ReadonlySet<string>): string[] {
  const mine = fields.filter((f) => f.signer_id === signer_id);
  const isHidden = (f: CertificateField): boolean => f.id !== undefined && hidden.has(f.id);
  const fullyHiddenGroups = new Set<string>();
  const groups = new Map<string, CertificateField[]>();
  for (const f of mine) {
    if (f.field_type !== 'RADIO' || f.group_key === undefined || f.group_key === null) continue;
    groups.set(f.group_key, [...(groups.get(f.group_key) ?? []), f]);
  }
  for (const [k, boxes] of groups) if (boxes.every(isHidden)) fullyHiddenGroups.add(k);
  const lines: string[] = [];
  const listedGroups = new Set<string>();
  for (const f of mine) {
    if (!isHidden(f)) continue;
    if (f.field_type === 'RADIO' && f.group_key !== undefined && f.group_key !== null && fullyHiddenGroups.has(f.group_key)) {
      if (listedGroups.has(f.group_key)) continue;
      listedGroups.add(f.group_key);
      lines.push(`Radio group "${f.group_key}": ${NOT_SHOWN}`);
      continue;
    }
    const name = MARK_FIELD_TYPES.has(f.field_type) && f.field_type !== 'RADIO' ? checkboxName(f) : fieldName(f);
    lines.push(`${name}: ${NOT_SHOWN}`);
  }
  return lines;
}

/** FIELD-PARITY-2 B-8 — the fields that are not hidden (all of them when nothing is hidden). */
export function shownOnly<T extends { id?: string }>(fields: ReadonlyArray<T>, hidden: ReadonlySet<string>): T[] {
  return hidden.size === 0 ? [...fields] : fields.filter((f) => f.id === undefined || !hidden.has(f.id));
}

function checkboxName(f: CertificateField): string {
  return f.label !== undefined && f.label !== null && f.label.length > 0
    ? `${f.field_type === 'ACKNOWLEDGEMENT' ? 'Acknowledgement' : 'Checkbox'} "${f.label}"`
    : f.field_type === 'ACKNOWLEDGEMENT' ? `Acknowledgement (page ${f.page_number + 1})` : `Checkbox (page ${f.page_number + 1})`;
}

// M-A6 §2.5 — one certificate line per check box of a signer: its label (or a
// positional fallback) and its state.
// FIELD-PARITY-1 P3 — a radio button is listed by its group (radioGroupLines), never here; a
// sender-filled box says the sender entered it.
function checkboxLines(
  fields: ReadonlyArray<CertificateField>,
  signer_id: string,
): string[] {
  return fields
    .filter((f) => f.signer_id === signer_id && MARK_FIELD_TYPES.has(f.field_type) && f.field_type !== 'RADIO')
    .map((f) => {
      const name = checkboxName(f);
      return `${name}: ${f.filled_at !== null && f.value === 'true' ? 'checked' : 'not checked'}${f.sender_filled === true ? SENDER_ENTERED : ''}`;
    });
}

// FIELD-PARITY-1 P3 — the fields the certificate reads.
type CertificateField = {
  // FIELD-PARITY-2 B-8 — the row id (matches hiddenFieldIds); absent on older callers.
  id?: string;
  signer_id: string | null;
  field_type: string;
  label?: string | null;
  page_number: number;
  value: string | null;
  filled_at: Date | null;
  group_key?: string | null;
  sender_filled?: boolean;
  options?: unknown;
};

/** S-5 (ruling R-3) — how the certificate marks a value the sender entered. */
export const SENDER_ENTERED = ' (entered by the sender before sending)';

// The value-bearing types listed on the certificate: the Phase 3 types, and any field the
// sender filled. (Earlier text types are not listed, as before: §7 keeps the certificate
// format beyond listing the new fields.)
const LISTED_VALUE_TYPES: ReadonlySet<string> = new Set(['DATE', 'DROPDOWN', 'NUMBER', 'MULTILINE_TEXT']);
const CERTIFICATE_VALUE_MAX = 300;

function certificateText(v: string): string {
  const one = v.replace(/\s+/g, ' ').trim();
  return one.length > CERTIFICATE_VALUE_MAX ? `${one.slice(0, CERTIFICATE_VALUE_MAX - 1)}…` : one;
}

function fieldName(f: CertificateField): string {
  if (f.label !== undefined && f.label !== null && f.label.length > 0) return `"${f.label}"`;
  const typeLabel = isFieldTypeKey(f.field_type) ? FIELD_CATALOG[f.field_type].label : f.field_type;
  return `${typeLabel} (page ${f.page_number + 1})`;
}

/**
 * FIELD-PARITY-1 P3 §6 (Rendering) — one certificate line per new-type value of a signer (its
 * label if set, the value as printed on the PDF) and per sender-filled text value, the sender's
 * marked as entered by the sender.
 */
export function fieldValueLines(fields: ReadonlyArray<CertificateField>, signer_id: string, date_format: string | null): string[] {
  return fields
    .filter((f) => f.signer_id === signer_id && !MARK_FIELD_TYPES.has(f.field_type) && (LISTED_VALUE_TYPES.has(f.field_type) || f.sender_filled === true))
    .map((f) => {
      const shown = f.filled_at !== null && f.value !== null && f.value.trim().length > 0
        ? certificateText(fieldValueDisplay({ field_type: f.field_type, options: (f.options ?? null) as FieldOptions | null }, f.value, { date_format }))
        : 'not filled';
      return `${fieldName(f)}: ${shown}${f.sender_filled === true ? SENDER_ENTERED : ''}`;
    });
}

/** FIELD-PARITY-1 P3 T-5 — one certificate line per radio group of a signer: the chosen option. */
export function radioGroupLines(fields: ReadonlyArray<CertificateField>, signer_id: string): string[] {
  const groups = new Map<string, CertificateField[]>();
  for (const f of fields) {
    if (f.signer_id !== signer_id || f.field_type !== 'RADIO' || f.group_key === undefined || f.group_key === null) continue;
    groups.set(f.group_key, [...(groups.get(f.group_key) ?? []), f]);
  }
  return [...groups].map(([group_key, boxes]) => {
    const chosen = boxes.find((b) => b.filled_at !== null && b.value === 'true');
    const shown = chosen === undefined ? 'none chosen' : chosen.label !== undefined && chosen.label !== null && chosen.label.length > 0 ? `"${chosen.label}"` : `option on page ${chosen.page_number + 1}`;
    return `Radio group "${group_key}": ${shown}${boxes.some((b) => b.sender_filled === true) ? SENDER_ENTERED : ''}`;
  });
}

// Feature-Parity §1.18 — the certificate's RFC 3161 section: each executed document's
// timestamp (genTime + TSA) or "pending". The evidence manifest is time-stamped after the
// certificate (the manifest carries the certificate's hash), so it is in the evidence record.
export function trustedTimestampBlocks(
  documents: ReadonlyArray<{ envelope_document_id: string }>,
  timestamps: ReadonlyArray<TrustedTimestampView>,
): RenderBlock[] {
  const byDocument = new Map(timestamps.filter((t) => t.subject_kind === 'EXECUTED_DOCUMENT').map((t) => [t.envelope_document_id, t]));
  return [
    { type: 'HEADING', text: 'Trusted timestamps (RFC 3161)' },
    ...documents.map((d): RenderBlock => {
      const t = byDocument.get(d.envelope_document_id);
      const text = t !== undefined && t.status === 'GRANTED' && t.gen_time !== null
        ? `Doc ${d.envelope_document_id}: ${t.gen_time} by ${t.tsa_name ?? 'the time-stamping authority'} (serial ${t.serial_number ?? 'unknown'})`
        : `Doc ${d.envelope_document_id}: timestamp pending (recorded in the evidence record when the time-stamping authority responds)`;
      return { type: 'TEXT', text };
    }),
    { type: 'TEXT', text: 'The evidence manifest is time-stamped after this certificate; its token is in the evidence record.' },
  ];
}

// Sign 1.14 — one certificate line per payment of a signer: amount, status and the Stripe
// payment reference (collected on the sender's connected account; Aramo holds no funds).
function paymentLines(
  payments: ReadonlyArray<{ signer_id: string; amount_minor: number; currency: string; status: string; payment_ref: string | null; paid_at: Date | null; amount_refunded_minor: number }>,
  signer_id: string,
): string[] {
  return payments
    .filter((p) => p.signer_id === signer_id)
    .map((p) => {
      const amount = formatPaymentAmount(p.amount_minor, p.currency);
      if (p.paid_at === null || p.payment_ref === null) return `Payment: ${amount} — ${p.status.toLowerCase()}`;
      const refunded = p.amount_refunded_minor > 0 ? ` (refunded ${formatPaymentAmount(p.amount_refunded_minor, p.currency)})` : '';
      return `Payment: ${amount} — paid ${p.paid_at.toISOString()} via Stripe, payment ${p.payment_ref}${refunded}`;
    });
}

// Feature-Parity §1.15 — the certificate line of a document seal. A pending seal is
// recorded in the evidence ledger when it is applied.
export function sealLine(envelope_document_id: string, seal: DocumentSealSummary): string {
  if (seal.status === 'SEALED' && seal.sealed_sha256 !== null) {
    return `Doc ${envelope_document_id} — document seal: ${seal.seal_level ?? 'PAdES'} by ${seal.signer_subject ?? 'unknown'}; sealed copy ${seal.sealed_sha256.slice(0, 16)}… (the executed document is unchanged inside the sealed copy)`;
  }
  return `Doc ${envelope_document_id} — document seal: pending; when applied it is recorded in the evidence ledger`;
}

@Injectable()
export class ExecutionService implements ExecutionProducerPort {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: EsignRepository,
    @Inject(DOCUMENT_RENDERING_PORT) private readonly rendering: DocumentRenderingPort,
    @Inject(DOCUMENT_SOURCE_PROVIDER_PORT) private readonly source: DocumentSourceProviderPort,
    // Aramo Sign launch — completion notifications (signers get their signed copy,
    // the console sender is told). Optional: unbound in the DOC-3 domain tests.
    @Optional() @Inject(ENVELOPE_NOTIFICATION_SERVICE) private readonly notifications?: EnvelopeNotificationService,
    @Optional() private readonly outbox?: OutboxService,
    // A1 — storage measurement of kept artifacts (never refuses). Last, so the
    // existing positional constructions stay valid.
    @Optional() @Inject(STORAGE_ACCOUNTING_PORT) private readonly storageAccounting?: StorageAccountingPort,
    // M-A5 §3.6 — the host's display name for the certificate's in-person line.
    @Optional() @Inject(SENDER_DIRECTORY_PORT) private readonly users?: SenderDirectoryPort,
    // SX-2 item 7 — custody upload to the Sign artifact bucket (unbound/dark = no-op).
    @Optional() @Inject(EXECUTED_ARTIFACT_CUSTODY_PORT) private readonly custody?: ExecutedArtifactCustodyPort,
    // Feature-Parity §1.10 — the organization's branding on the certificate (unbound / null =
    // the Aramo default; dark until `sign.branding` is AVAILABLE and the plan includes it).
    @Optional() @Inject(SIGN_BRANDING_PORT) private readonly branding?: SignBrandingPort,
    // Feature-Parity §1.18 — RFC 3161 timestamps of the executed documents (off unless a
    // TSA adapter is bound; never blocks completion).
    @Optional() private readonly timestamps?: TrustedTimestampService,
    // Feature-Parity §1.15 — the PAdES document seal (dark: unbound or no provider = no seal).
    @Optional() private readonly sealer?: DocumentSealService,
  ) {}

  // Feature-Parity §1.10 — never fails a completion: any error reads as "no branding".
  private async certificateBranding(tenant_id: string): Promise<CertificateBranding | null> {
    if (this.branding === undefined) return null;
    try {
      return await this.branding.certificateBranding(tenant_id);
    } catch {
      return null;
    }
  }

  // M-A5 §3.6 — for each signer who signed in a HOSTED session, the host's display
  // name (the session that completed carries host_user_id).
  private async hostedBy(tenant_id: string, envelope_id: string): Promise<Map<string, string>> {
    const hosted = await this.prisma.signingSession.findMany({
      where: { tenant_id, envelope_id, origin: 'HOSTED', status: 'COMPLETED' },
      select: { signer_id: true, host_user_id: true },
    });
    const out = new Map<string, string>();
    for (const h of hosted) {
      if (h.host_user_id === null) continue;
      const host = await this.users?.findSender(tenant_id, h.host_user_id).catch(() => null);
      out.set(h.signer_id, host?.name ?? 'the sender');
    }
    return out;
  }

  // Feature-Parity §1.9 — "Recipient verification: SMS one-time code to +1•••••••23,
  // verified <time>" per signer, from RECIPIENT_OTP_VERIFIED ledger events (the masked
  // number only). The last verification of each signer is printed.
  // SIGN-FREE-PARITY-1 S3 — one line per method: "Recipient verification: email one-time code to
  // j***@example.com, verified <time>" (the masked address only). A signer asked for both codes
  // gets both lines.
  private async recipientVerifications(tenant_id: string, envelope_id: string): Promise<Map<string, string[]>> {
    const events = await this.prisma.signatureEvent.findMany({
      where: { tenant_id, envelope_id, event_type: RECIPIENT_OTP_VERIFIED_EVENT },
      orderBy: [{ occurred_at: 'asc' }, { id: 'asc' }],
      select: { signer_id: true, payload: true, occurred_at: true },
    });
    const bySigner = new Map<string, Map<string, string>>();
    for (const e of events) {
      if (e.signer_id === null) continue;
      const p = (e.payload ?? {}) as Record<string, unknown>;
      const byEmail = p['method'] === 'EMAIL_OTP';
      const to = byEmail ? (typeof p['email'] === 'string' ? ` to ${p['email']}` : '') : typeof p['phone'] === 'string' ? ` to ${p['phone']}` : '';
      const line = `Recipient verification: ${byEmail ? 'email' : 'SMS'} one-time code${to}, verified ${e.occurred_at.toISOString()}`;
      const lines = bySigner.get(e.signer_id) ?? new Map<string, string>();
      lines.set(byEmail ? 'EMAIL_OTP' : 'SMS_OTP', line);
      bySigner.set(e.signer_id, lines);
    }
    const out = new Map<string, string[]>();
    for (const [signer, lines] of bySigner) out.set(signer, [...lines.values()]);
    return out;
  }

  // Feature-Parity §1.9 — one certificate line per recipient who passed identity verification:
  // the method, the vendor, when, the document's issuing country and the vendor reference.
  // Never any document data (R-5).
  private async identityChecks(tenant_id: string, envelope_id: string): Promise<Map<string, string>> {
    const rows = await this.prisma.signRecipientIdentityVerification.findMany({
      where: { tenant_id, envelope_id, status: 'VERIFIED' },
      select: { signer_id: true, method: true, provider: true, vendor_reference: true, document_country: true, completed_at: true },
      orderBy: { completed_at: 'asc' },
    });
    const out = new Map<string, string>();
    for (const r of rows) {
      const how = r.method === 'KBA' ? 'knowledge-based questions' : 'government ID';
      const vendor = r.provider === 'STRIPE_IDENTITY' ? 'Stripe Identity' : r.provider;
      const at = r.completed_at !== null ? ` at ${r.completed_at.toISOString()}` : '';
      const country = r.document_country !== null ? `, document issued in ${r.document_country}` : '';
      out.set(r.signer_id, `Identity verified by ${how} (${vendor})${at}${country}. Name matched. Reference: ${r.vendor_reference ?? 'none'}`);
    }
    return out;
  }

  async produce(tenant_id: string, envelope_id: string): Promise<ExecutedProductionResult[]> {
    const full = await this.repo.getEnvelopeFull(tenant_id, envelope_id);
    const results: ExecutedProductionResult[] = [];
    // Feature-Parity §1.15 — only documents executed by THIS produce are sealed.
    const inserted: string[] = [];
    const { signatureIds, stampFor } = await this.signatureStamps(tenant_id, envelope_id);
    // FIELD-PARITY-2 B-8 — the fields hidden at completion, per signer across the envelope.
    const hidden = hiddenFieldIds(envelopeFields(full));

    for (const doc of full.documents) {
      // SX-1 item 1 — an executed document is written once. A repeated produce for
      // the same document returns the kept artifact without rendering again.
      const prior = await this.prisma.executedDocument.findUnique({
        where: { envelope_document_id: doc.id },
        select: { source_sha256: true, executed_sha256: true, byte_size: true },
      });
      if (prior !== null) {
        results.push({ envelope_document_id: doc.id, ...prior });
        continue;
      }

      const { source_sha256, rendered } = await this.renderExecutedDocument(tenant_id, doc, stampFor, { date_format: full.signer_date_format ?? null }, hidden);

      const kept = await this.insertExecutedDocument(tenant_id, envelope_id, doc.id, {
        source_sha256,
        executed_sha256: rendered.sha256,
        bytes: rendered.bytes,
        truncated_field_keys: rendered.truncated_field_keys ?? [],
      });
      if (kept.inserted) {
        inserted.push(doc.id);
        await this.recordKept(tenant_id, `esign:executed:${doc.id}`, kept.result.byte_size);
      }
      results.push(kept.result);
    }

    // DOC-4 (R-4-6) — human-readable execution certificate (one per envelope).
    // SX-1 item 1 — written once. A repeated produce finds the kept certificate and
    // returns: no second render, outbox event or completion notification.
    const priorCertificate = await this.prisma.executionCertificate.findUnique({ where: { envelope_id }, select: { id: true } });
    if (priorCertificate !== null) return results;

    // Feature-Parity §1.18 — time-stamp each executed document's hash before the
    // certificate is rendered, so the certificate can print the result (or "pending").
    const timestamps = this.timestamps?.enabled === true
      ? await this.timestamps.stampExecutedDocuments(
          tenant_id,
          envelope_id,
          results.map((r) => ({ envelope_document_id: r.envelope_document_id, executed_sha256: r.executed_sha256 })),
        )
      : null;
    // Feature-Parity §1.15 — seal the newly executed documents after they are kept and
    // before the certificate and custody. Never throws; a failed seal stays PENDING for
    // the seal job and completion continues with the unsealed executed document.
    const seals = new Map<string, DocumentSealSummary>();
    for (const s of (await this.sealer?.sealProduced(tenant_id, envelope_id, inserted).catch(() => [])) ?? []) seals.set(s.envelope_document_id, s);

    const blocksFor = await this.certificateBlocks(tenant_id, envelope_id, full, results, signatureIds, seals, timestamps);

    const certificate = await this.insertCertificate(tenant_id, envelope_id, blocksFor, results, await this.certificateBranding(tenant_id));
    if (!certificate.inserted) return results;

    await this.recordKept(tenant_id, `esign:certificate:${envelope_id}`, certificate.byte_size);
    // SX-2 item 7 — post-commit custody upload; never fails completion (reconcile retries).
    await this.custody?.recordCompletion(tenant_id, envelope_id).catch(() => undefined);

    // Completion notifications (best-effort; a delivery failure never corrupts the
    // executed record — every attempt is recorded in NotificationDelivery).
    if (this.notifications !== undefined) {
      try {
        await this.notifications.envelopeCompleted(tenant_id, envelope_id);
      } catch {
        // swallowed — delivery is retryable, not an envelope-corruption condition
      }
    }

    return results;
  }

  // PX-2 — each signer's Signature ID (full, for the certificate) and the stamp label.
  private async signatureStamps(tenant_id: string, envelope_id: string): Promise<{
    signatureIds: Map<string, string>;
    stampFor: (signer_id: string | null) => { label: string; id: string };
  }> {
    // PX-2 — each signer's Signature ID is the hash of their SIGNER_SIGNED entry
    // in the append-only, hash-chained ledger. The stamp prints its first 15
    // characters; the execution certificate prints it in full beside the signer,
    // so a signature on the page can be matched to the certificate and ledger.
    const signedEvents = await this.prisma.signatureEvent.findMany({
      where: { tenant_id, envelope_id, event_type: 'SIGNER_SIGNED' },
      select: { signer_id: true, event_hash: true },
    });
    const signatureIds = new Map<string, string>();
    // The ledger stores the hash base64url-encoded; the Signature ID is the same
    // bytes as uppercase hex (lossless, DocuSign-style).
    for (const e of signedEvents) if (e.signer_id !== null) signatureIds.set(e.signer_id, Buffer.from(e.event_hash, 'base64url').toString('hex').toUpperCase());
    const stampFor = (signer_id: string | null): { label: string; id: string } => {
      const full = signer_id !== null ? signatureIds.get(signer_id) : undefined;
      return { label: 'Signed by:', id: full !== undefined ? `${full.slice(0, 15)}...` : '' };
    };
    return { signatureIds, stampFor };
  }

  // DOC-4 (R-4-3) — render one envelope document with its stored field values. Used by
  // produce and (M-A13 R-1b) by the corrected reissue, so both render identically.
  private async renderExecutedDocument(
    tenant_id: string,
    doc: EnvelopeFull['documents'][number],
    stampFor: (signer_id: string | null) => { label: string; id: string },
    ctx: PlacementContext = {},
    hidden: ReadonlySet<string> = new Set(),
  ): Promise<{ source_sha256: string; rendered: { bytes: Uint8Array; sha256: string; truncated_field_keys?: string[] } }> {
    const sourcePdf = await this.source.getSourcePdf({
      tenant_id,
      source_mode: doc.source_mode === 'OWNED' ? 'OWNED' : 'CORE_REF',
      document_ref: doc.document_ref,
      document_revision_ref: doc.document_revision_ref,
      source_object_key: doc.source_object_key,
    });
    const source_sha256 = sha256Hex(sourcePdf);

    // M-A6 §1 — check boxes (CHECKBOX, ACKNOWLEDGEMENT) are drawn whether or not
    // they were touched: an unchecked or never-checked box prints as an empty box.
    const fields = await this.prisma.signatureField.findMany({
      where: { tenant_id, envelope_document_id: doc.id, OR: [{ filled_at: { not: null } }, { field_type: { in: [...MARK_FIELD_TYPES] } }] },
    });
    const placements: PreparedField[] = [];
    for (const f of fields) {
      // FIELD-PARITY-2 B-8 (ruling C-4) — a field hidden at completion is not drawn: no empty
      // box (check-box kinds included) and no value. A shown field is drawn exactly as before.
      if (hidden.has(f.id)) continue;
      if (MARK_FIELD_TYPES.has(f.field_type)) {
        // M-A6 §1 — a vector check box, never the stored value as text.
        placements.push({
          field_key: f.id,
          page_number: f.page_number,
          x: f.x,
          y: f.y,
          kind: 'MARK',
          checked: f.filled_at !== null && f.value === 'true',
          // FIELD-PARITY-1 P3 T-5 — a radio button is a circle.
          ...(isCircleMark(f.field_type) ? { shape: 'CIRCLE' as const } : {}),
          ...(f.width !== null ? { width: f.width } : {}),
          ...(f.height !== null ? { height: f.height } : {}),
        });
        continue;
      }
      const placed = valuePlacement(f, stampFor, ctx);
      if (placed !== null) placements.push(placed);
    }

    const rendered = await this.rendering.prepareFromSource(sourcePdf, placements);
    return { source_sha256, rendered };
  }

  // DOC-4 (R-4-6) — the certificate's blocks (given the event-chain hash at render time).
  // `extra` blocks (M-A13 R-1b correction notice) are appended at the end.
  private async certificateBlocks(
    tenant_id: string,
    envelope_id: string,
    full: EnvelopeFull,
    results: ExecutedProductionResult[],
    signatureIds: Map<string, string>,
    seals: Map<string, DocumentSealSummary>,
    timestamps: TrustedTimestampView[] | null,
    extra: RenderBlock[] = [],
  ): Promise<(chainHash: string) => RenderBlock[]> {
    const hostedBy = await this.hostedBy(tenant_id, envelope_id);
    // Feature-Parity §1.9 — when each recipient with an access code entered it (the ledger).
    const codeVerified = new Map<string, Date>();
    for (const e of await this.prisma.signatureEvent.findMany({
      where: { tenant_id, envelope_id, event_type: ACCESS_CODE_VERIFIED_EVENT },
      orderBy: [{ occurred_at: 'asc' }, { id: 'asc' }],
      select: { signer_id: true, occurred_at: true },
    })) {
      if (e.signer_id !== null) codeVerified.set(e.signer_id, e.occurred_at);
    }
    const signerNameById = new Map(full.signers.map((s) => [s.id, s.name]));
    // Feature-Parity §1.9 — each signer's recipient-verification results (SMS one-time
    // code), read from the ledger. Absent for every envelope without one.
    const verifications = await this.recipientVerifications(tenant_id, envelope_id);
    const identityChecks = await this.identityChecks(tenant_id, envelope_id);
    // SIGN-REUSE-VALUES-1 (LOCKED 683e3565) L-3 — the signer chose to fill in from their last copy
    // (the ledger; the latest choice per signer). Absent for every envelope without one.
    const reused = new Map<string, string>();
    for (const e of await this.prisma.signatureEvent.findMany({
      where: { tenant_id, envelope_id, event_type: SIGNER_VALUES_REUSED_EVENT },
      orderBy: [{ occurred_at: 'asc' }, { id: 'asc' }],
      select: { signer_id: true, payload: true },
    })) {
      const line = reusedValuesCertificateLine(e.payload);
      if (e.signer_id !== null && line !== null) reused.set(e.signer_id, line);
    }
    // Sign 1.14 — each signer's payment (status and Stripe reference) on the certificate.
    const payments = await this.prisma.signPayment.findMany({ where: { tenant_id, envelope_id }, orderBy: { created_at: 'asc' } });
    const allFields = envelopeFields(full);
    // FIELD-PARITY-2 B-8 (ruling C-4) — a hidden field is left out of the check-box, radio and
    // value lines and listed once instead, as not shown. Without conditions nothing changes.
    const hidden = hiddenFieldIds(allFields);
    const boxes = shownOnly(allFields, hidden);
    // SIGN-CORRECT-1 (LOCKED 6cb97ccd) — the sender's recipient corrections after send, kept on the
    // certificate: a corrected slot names who it was before, a removed recipient is listed once.
    const corrections = await this.prisma.signRecipientCorrection.findMany({ where: { tenant_id, envelope_id }, orderBy: [{ corrected_at: 'asc' }, { id: 'asc' }] });
    const correctionLines = (signer_id: string): RenderBlock[] =>
      corrections
        .filter((c) => c.signer_id === signer_id && c.operation !== 'REMOVED')
        .map((c): RenderBlock => ({
          type: 'TEXT',
          text:
            c.operation === 'ADDED'
              ? `Added by the sender at ${c.corrected_at.toISOString()}.`
              : `Corrected by the sender at ${c.corrected_at.toISOString()} — was ${c.from_name ?? 'another recipient'} <${maskEmail(c.from_email)}>.`,
        }));
    const removedBlocks: RenderBlock[] = corrections
      .filter((c) => c.operation === 'REMOVED')
      .map((c): RenderBlock => ({ type: 'TEXT', text: `${c.from_name ?? 'A recipient'} <${maskEmail(c.from_email)}> — removed by the sender at ${c.corrected_at.toISOString()}.` }));
    return (chainHash: string): RenderBlock[] => [
      { type: 'HEADING', text: `Envelope ${envelope_id}` },
      { type: 'TEXT', text: `Subject: ${full.subject}` },
      { type: 'TEXT', text: `Completed at: ${full.completed_at ? full.completed_at.toISOString() : 'pending'}` },
      { type: 'HEADING', text: 'Documents' },
      ...results.map((r): RenderBlock => ({
        type: 'TEXT',
        text: `Doc ${r.envelope_document_id} — source ${r.source_sha256.slice(0, 16)}… executed ${r.executed_sha256.slice(0, 16)}…`,
      })),
      // Feature-Parity §1.15 — the document seal, only when the seal is enabled.
      ...results.flatMap((r): RenderBlock[] => {
        const seal = seals.get(r.envelope_document_id);
        if (seal === undefined) return [];
        return [{ type: 'TEXT', text: sealLine(r.envelope_document_id, seal) }];
      }),
      { type: 'HEADING', text: 'Signers' },
      // M-A5 §1.2 — copy recipients are not signers and are not listed here.
      ...signingRecipients(full.signers).flatMap((s): RenderBlock[] => [
        {
          type: 'TEXT',
          text: `${s.name} <${maskEmail(s.email)}> — ${s.status}${s.signed_at ? ` signed ${s.signed_at.toISOString()}` : ''}`,
        },
        ...(signatureIds.has(s.id) ? [{ type: 'TEXT', text: `Signature ID: ${signatureIds.get(s.id) ?? ''}` } as RenderBlock] : []),
        ...(hostedBy.has(s.id)
          ? [{ type: 'TEXT', text: `Signed in person. Hosted by ${hostedBy.get(s.id) ?? ''}. Signer identity was not independently verified.` } as RenderBlock]
          : []),
        // Feature-Parity §1.17 — a witness and the signer it attested for.
        ...(isWitness(s) && s.witness_for_signer_id !== null
          ? [{ type: 'TEXT', text: `Witness for ${signerNameById.get(s.witness_for_signer_id) ?? 'a signer'}${s.signed_at ? `. Attested ${s.signed_at.toISOString()}` : ''}.` } as RenderBlock]
          : []),
        // §1.17 — a delegated signature names the original recipient.
        ...(s.delegated_at !== null
          ? [{ type: 'TEXT', text: `Delegated by ${s.delegated_from_name ?? 'the original recipient'} <${maskEmail(s.delegated_from_email)}> at ${s.delegated_at.toISOString()}.` } as RenderBlock]
          : []),
        // §1.9 — recipient authentication by access code.
        ...(s.access_code_hash !== null
          ? [{ type: 'TEXT', text: codeVerified.has(s.id) ? `Recipient authentication: access code, verified ${codeVerified.get(s.id)?.toISOString() ?? ''}.` : 'Recipient authentication: access code (not entered).' } as RenderBlock]
          : []),
        ...(verifications.get(s.id) ?? []).map((text): RenderBlock => ({ type: 'TEXT', text })),
        // Feature-Parity §1.9 — the recipient's identity verification (outcome only, R-5).
        ...(identityChecks.has(s.id) ? [{ type: 'TEXT', text: identityChecks.get(s.id) ?? '' } as RenderBlock] : []),
        // SIGN-REUSE-VALUES-1 L-3 — pre-filled from the signer's last copy, at their choice.
        ...(reused.has(s.id) ? [{ type: 'TEXT', text: reused.get(s.id) ?? '' } as RenderBlock] : []),
        // M-A6 §2.5 — the signer's check boxes, by label, with their states.
        ...checkboxLines(boxes, s.id).map((text): RenderBlock => ({ type: 'TEXT', text })),
        // FIELD-PARITY-1 P3 — the new types' values and radio choices; the sender's marked.
        ...radioGroupLines(boxes, s.id).map((text): RenderBlock => ({ type: 'TEXT', text })),
        ...fieldValueLines(boxes, s.id, full.signer_date_format ?? null).map((text): RenderBlock => ({ type: 'TEXT', text })),
        ...hiddenFieldLines(allFields, s.id, hidden).map((text): RenderBlock => ({ type: 'TEXT', text })),
        ...paymentLines(payments, s.id).map((text): RenderBlock => ({ type: 'TEXT', text })),
        ...correctionLines(s.id),
      ]),
      ...(removedBlocks.length > 0 ? [{ type: 'HEADING', text: 'Removed before signing' } as RenderBlock, ...removedBlocks] : []),
      { type: 'HEADING', text: 'Evidence' },
      { type: 'TEXT', text: `Event-chain hash: ${chainHash}` },
      ...(timestamps !== null ? trustedTimestampBlocks(results, timestamps) : []),
      ...extra,
    ];
  }

  // M-A13 R-1b — the append-only corrected reissue of an envelope's executed documents
  // produced with the typed-signature defect (TYPED + image data URL drawn as text).
  //   - the original ExecutedDocument / ExecutionCertificate rows are never changed;
  //   - each affected document is rendered again from the UNCHANGED stored field values
  //     (same source PDF, same placements code as produce) and kept in
  //     ExecutedDocumentReissue, recorded as EXECUTED_DOCUMENT_REISSUED (old + new
  //     SHA-256, reason) in the hash-chained ledger;
  //   - a reissued certificate notes the correction and lists both hashes, kept in
  //     ExecutionCertificateReissue and recorded as EXECUTION_CERTIFICATE_REISSUED.
  // `apply: false` (the default for the ops command) renders and reports the hashes and
  // writes nothing. One reissue per envelope: a second run reports already_reissued.
  // M-A13 R-1b — documents with a TYPED SIGNATURE / INITIALS value stored as an image data URL.
  private async typedImageDocs(tenant_id: string, originals: ReadonlyArray<{ envelope_document_id: string }>): Promise<Set<string>> {
    const affected = await this.prisma.signatureField.findMany({
      where: {
        tenant_id,
        envelope_document_id: { in: originals.map((o) => o.envelope_document_id) },
        signature_method: 'TYPED',
        field_type: { in: [...REISSUE_MARK_FIELD_TYPES] },
        value: { startsWith: 'data:image' },
      },
      select: { envelope_document_id: true },
    });
    return new Set(affected.map((f) => f.envelope_document_id));
  }

  // FORM-FLATTEN-1 A1 RA-1 — documents whose stored source still carries a live PDF form (its
  // signed copy was drawn under the form's widgets). Read-only.
  private async formCoveredDocs(
    tenant_id: string,
    full: EnvelopeFull,
    originals: ReadonlyArray<{ envelope_document_id: string }>,
  ): Promise<Set<string>> {
    const executed = new Set(originals.map((o) => o.envelope_document_id));
    const out = new Set<string>();
    for (const doc of full.documents) {
      if (!executed.has(doc.id)) continue;
      const source = await this.source.getSourcePdf({
        tenant_id,
        source_mode: doc.source_mode === 'OWNED' ? 'OWNED' : 'CORE_REF',
        document_ref: doc.document_ref,
        document_revision_ref: doc.document_revision_ref,
        source_object_key: doc.source_object_key,
      });
      if ((await formWidgetCount(source)).widgets > 0) out.add(doc.id);
    }
    return out;
  }

  async reissueCorrected(
    tenant_id: string,
    envelope_id: string,
    input: { reason: string; apply: boolean; cause?: ReissueCause },
  ): Promise<ReissueOutcome> {
    const cause: ReissueCause = input.cause ?? 'typed_signature';
    const reason = input.reason.trim();
    if (reason.length === 0) throw new ExecutedDocumentReissueRefusedError(envelope_id, 'reason_required');
    const full = await this.repo.getEnvelopeFull(tenant_id, envelope_id);
    if (full.status !== 'COMPLETED') throw new ExecutedDocumentReissueRefusedError(envelope_id, 'envelope_not_completed');
    const originals = await this.prisma.executedDocument.findMany({
      where: { tenant_id, envelope_id },
      select: { id: true, envelope_document_id: true, source_sha256: true, executed_sha256: true, byte_size: true, purged_at: true },
    });
    const originalCert = await this.prisma.executionCertificate.findFirst({
      where: { tenant_id, envelope_id },
      select: { id: true, certificate_sha256: true, purged_at: true },
    });
    if (originalCert === null || originals.length === 0) throw new ExecutedDocumentReissueRefusedError(envelope_id, 'not_executed');
    if (originalCert.purged_at !== null || originals.some((o) => o.purged_at !== null)) throw new ExecutedDocumentReissueRefusedError(envelope_id, 'purged');

    const prior = await this.prisma.executionCertificateReissue.findUnique({ where: { envelope_id }, select: { id: true } });
    if (prior !== null) return { envelope_id, status: 'already_reissued', documents: [], certificate: null };

    const affectedDocs = cause === 'form_covered' ? await this.formCoveredDocs(tenant_id, full, originals) : await this.typedImageDocs(tenant_id, originals);
    if (affectedDocs.size === 0) return { envelope_id, status: 'not_affected', documents: [], certificate: null };

    const { signatureIds, stampFor } = await this.signatureStamps(tenant_id, envelope_id);
    // FIELD-PARITY-2 B-8 — the corrected copy hides what the original hid (same stored values).
    const hidden = hiddenFieldIds(envelopeFields(full));
    const byDoc = new Map(originals.map((o) => [o.envelope_document_id, o]));
    const corrected: Array<{ original: (typeof originals)[number]; source_sha256: string; bytes: Uint8Array; sha256: string }> = [];
    for (const doc of full.documents) {
      const original = byDoc.get(doc.id);
      if (original === undefined || !affectedDocs.has(doc.id)) continue;
      const { source_sha256, rendered } = await this.renderExecutedDocument(tenant_id, doc, stampFor, { date_format: full.signer_date_format ?? null }, hidden);
      // The corrected copy is drawn on the same frozen source as the original.
      if (source_sha256 !== original.source_sha256) throw new ExecutedDocumentReissueRefusedError(envelope_id, 'source_changed');
      if (rendered.sha256 === original.executed_sha256) continue;
      corrected.push({ original, source_sha256, bytes: rendered.bytes, sha256: rendered.sha256 });
    }
    if (corrected.length === 0) return { envelope_id, status: 'not_affected', documents: [], certificate: null };

    const preview = (ids: Map<string, string> | null): ReissuedDocument[] =>
      corrected.map((c) => ({
        envelope_document_id: c.original.envelope_document_id,
        original_artifact_id: c.original.id,
        original_sha256: c.original.executed_sha256,
        artifact_id: ids?.get(c.original.envelope_document_id) ?? null,
        sha256: c.sha256,
        byte_size: c.bytes.byteLength,
      }));
    if (!input.apply) return { envelope_id, status: 'dry_run', documents: preview(null), certificate: null };

    // The certificate lists every executed document: the corrected hash where reissued.
    const correctedByDoc = new Map(corrected.map((c) => [c.original.envelope_document_id, c]));
    const results: ExecutedProductionResult[] = full.documents.flatMap((d) => {
      const o = byDoc.get(d.id);
      if (o === undefined) return [];
      const c = correctedByDoc.get(d.id);
      return [{ envelope_document_id: d.id, source_sha256: o.source_sha256, executed_sha256: c?.sha256 ?? o.executed_sha256, byte_size: c?.bytes.byteLength ?? o.byte_size }];
    });
    const reissuedAt = new Date();
    const correction: RenderBlock[] = [
      { type: 'HEADING', text: 'Correction' },
      { type: 'TEXT', text: `This certificate was reissued at ${reissuedAt.toISOString()}. Reason: ${reason}` },
      // FORM-FLATTEN-1 A1 RA-1 — the cause of a form-covered reissue is named.
      ...(cause === 'form_covered'
        ? [{ type: 'TEXT', text: 'Cause: the original copy kept the source PDF\'s fillable form fields, which covered the signatures and values in PDF viewers. The corrected copy draws those fields into the page first.' } satisfies RenderBlock]
        : []),
      { type: 'TEXT', text: `It replaces certificate ${originalCert.certificate_sha256}, which is kept unchanged.` },
      ...corrected.map((c): RenderBlock => ({
        type: 'TEXT',
        text: `Doc ${c.original.envelope_document_id}: original executed document ${c.original.executed_sha256} (kept unchanged); corrected executed document ${c.sha256}`,
      })),
      { type: 'TEXT', text: 'The corrected documents were rendered again from the unchanged stored signature values. The signing evidence is unchanged.' },
    ];
    const blocksFor = await this.certificateBlocks(tenant_id, envelope_id, full, results, signatureIds, new Map(), null, correction);
    const branding = await this.certificateBranding(tenant_id);

    const written = await this.prisma.$transaction(async (tx) => {
      await this.repo.lockEnvelope(tx, tenant_id, envelope_id);
      const raced = await tx.executionCertificateReissue.findUnique({ where: { envelope_id }, select: { id: true } });
      if (raced !== null) return null;
      const ids = new Map<string, string>();
      for (const c of corrected) {
        const id = randomUUID();
        ids.set(c.original.envelope_document_id, id);
        await tx.executedDocumentReissue.create({
          data: {
            id,
            tenant_id,
            envelope_id,
            envelope_document_id: c.original.envelope_document_id,
            original_executed_document_id: c.original.id,
            original_sha256: c.original.executed_sha256,
            source_sha256: c.source_sha256,
            executed_sha256: c.sha256,
            byte_size: c.bytes.byteLength,
            executed_bytes: Buffer.from(c.bytes),
            reason,
            reissued_at: reissuedAt,
          },
        });
        await this.repo.appendEvent(tx, {
          tenant_id,
          envelope_id,
          event_type: EXECUTED_DOCUMENT_REISSUED,
          actor_type: 'SYSTEM',
          payload: {
            artifact_kind: 'EXECUTED_DOCUMENT',
            artifact_id: id,
            original_artifact_id: c.original.id,
            envelope_document_id: c.original.envelope_document_id,
            original_sha256: c.original.executed_sha256,
            sha256: c.sha256,
            byte_size: c.bytes.byteLength,
            source_sha256: c.source_sha256,
            reason,
          },
        });
      }
      const terminal = await tx.signatureEvent.findFirst({
        where: { tenant_id, envelope_id },
        orderBy: [{ occurred_at: 'desc' }, { id: 'desc' }],
        select: { event_hash: true },
      });
      const certificate = await this.renderCertificate(blocksFor(terminal?.event_hash ?? ''), branding);
      const certificateId = randomUUID();
      await tx.executionCertificateReissue.create({
        data: {
          id: certificateId,
          tenant_id,
          envelope_id,
          original_certificate_id: originalCert.id,
          original_sha256: originalCert.certificate_sha256,
          certificate_sha256: certificate.sha256,
          byte_size: certificate.bytes.byteLength,
          certificate_bytes: Buffer.from(certificate.bytes),
          reason,
          reissued_at: reissuedAt,
        },
      });
      await this.repo.appendEvent(tx, {
        tenant_id,
        envelope_id,
        event_type: EXECUTION_CERTIFICATE_REISSUED,
        actor_type: 'SYSTEM',
        payload: {
          artifact_kind: 'EXECUTION_CERTIFICATE',
          artifact_id: certificateId,
          original_artifact_id: originalCert.id,
          envelope_document_id: null,
          original_sha256: originalCert.certificate_sha256,
          sha256: certificate.sha256,
          byte_size: certificate.bytes.byteLength,
          reissued_document_artifact_ids: [...ids.values()],
          reason,
        },
      });
      return { ids, certificate: { original_artifact_id: originalCert.id, original_sha256: originalCert.certificate_sha256, artifact_id: certificateId, sha256: certificate.sha256, byte_size: certificate.bytes.byteLength } };
    }, ARTIFACT_TX_OPTIONS);
    if (written === null) return { envelope_id, status: 'already_reissued', documents: [], certificate: null };

    for (const c of corrected) await this.recordKept(tenant_id, `esign:executed-reissue:${written.ids.get(c.original.envelope_document_id) ?? ''}`, c.bytes.byteLength);
    await this.recordKept(tenant_id, `esign:certificate-reissue:${written.certificate.artifact_id}`, written.certificate.byte_size);
    const { byte_size: _size, ...certificate } = written.certificate;
    return { envelope_id, status: 'reissued', documents: preview(written.ids), certificate };
  }

  // SX-1 items 1 and 3 — insert one executed document, never overwrite. Under the
  // envelope row lock (every artifact write for an envelope serializes on it):
  //   no row          → insert + EXECUTED_DOCUMENT_RECORDED ledger event (atomic)
  //   row, same hash  → idempotent success, nothing written
  //   row, other hash → EXECUTED_ARTIFACT_INTEGRITY_CONFLICT ledger event, then the
  //                     typed error; the row is left as it was
  // A unique violation from a writer that did not take the lock resolves the same way.
  private async insertExecutedDocument(
    tenant_id: string,
    envelope_id: string,
    envelope_document_id: string,
    attempted: { source_sha256: string; executed_sha256: string; bytes: Uint8Array; truncated_field_keys?: readonly string[] },
  ): Promise<{ inserted: boolean; result: ExecutedProductionResult }> {
    type Outcome =
      | { kind: 'inserted' | 'existing'; result: ExecutedProductionResult }
      | { kind: 'conflict'; artifact_id: string; existing_sha256: string };
    const byte_size = attempted.bytes.byteLength;
    const resolveExisting = async (tx: ArtifactTx): Promise<Outcome | null> => {
      const existing = await tx.executedDocument.findUnique({
        where: { envelope_document_id },
        select: { id: true, source_sha256: true, executed_sha256: true, byte_size: true },
      });
      if (existing === null) return null;
      if (existing.executed_sha256 === attempted.executed_sha256) {
        return { kind: 'existing', result: { envelope_document_id, source_sha256: existing.source_sha256, executed_sha256: existing.executed_sha256, byte_size: existing.byte_size } };
      }
      await this.recordConflict(tx, tenant_id, envelope_id, 'EXECUTED_DOCUMENT', existing.id, envelope_document_id, existing.executed_sha256, attempted.executed_sha256);
      return { kind: 'conflict', artifact_id: existing.id, existing_sha256: existing.executed_sha256 };
    };

    const write = (): Promise<Outcome> =>
      this.prisma.$transaction(async (tx) => {
        await this.repo.lockEnvelope(tx, tenant_id, envelope_id);
        const resolved = await resolveExisting(tx);
        if (resolved !== null) return resolved;
        const id = randomUUID();
        await tx.executedDocument.create({
          data: {
            id,
            tenant_id,
            envelope_id,
            envelope_document_id,
            source_sha256: attempted.source_sha256,
            executed_sha256: attempted.executed_sha256,
            byte_size,
            executed_bytes: Buffer.from(attempted.bytes),
          },
        });
        const payload: ExecutedArtifactRecordedPayload = {
          sha256: attempted.executed_sha256,
          byte_size,
          artifact_id: id,
          artifact_kind: 'EXECUTED_DOCUMENT',
          source_sha256: attempted.source_sha256,
          envelope_document_id,
          // FIELD-PARITY-1 P0-2 — the audit trail of text clipped to its box (only when any).
          ...(attempted.truncated_field_keys !== undefined && attempted.truncated_field_keys.length > 0
            ? { truncated_field_keys: [...attempted.truncated_field_keys] }
            : {}),
        };
        await this.repo.appendEvent(tx, { tenant_id, envelope_id, event_type: EXECUTED_DOCUMENT_RECORDED, actor_type: 'SYSTEM', payload });
        return { kind: 'inserted', result: { envelope_document_id, source_sha256: attempted.source_sha256, executed_sha256: attempted.executed_sha256, byte_size } };
      }, ARTIFACT_TX_OPTIONS);

    let outcome: Outcome;
    try {
      outcome = await write();
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      outcome = await this.prisma.$transaction(async (tx) => {
        await this.repo.lockEnvelope(tx, tenant_id, envelope_id);
        const resolved = await resolveExisting(tx);
        if (resolved === null) throw e;
        return resolved;
      }, ARTIFACT_TX_OPTIONS);
    }
    if (outcome.kind === 'conflict') {
      throw new ExecutedArtifactIntegrityConflictError('EXECUTED_DOCUMENT', outcome.artifact_id, outcome.existing_sha256, attempted.executed_sha256);
    }
    return { inserted: outcome.kind === 'inserted', result: outcome.result };
  }

  // Feature-Parity §1.10 — the certificate, with the organization's letterhead when branded.
  // No branding ⇒ exactly the model rendered before this feature. A branded render that
  // fails (e.g. an image the PDF engine refuses) falls back to the unbranded certificate.
  private async renderCertificate(blocks: RenderBlock[], branding: CertificateBranding | null) {
    const base: RenderModel = { render_schema_version: 'v1', title: 'Execution Certificate', blocks };
    if (branding === null) return this.rendering.renderGenerated(base);
    const name = branding.display_name !== null && branding.display_name.trim().length > 0 ? branding.display_name.trim() : null;
    let branded: RenderModel;
    if (branding.logo !== null) {
      const letterhead: LetterheadModel = {
        image_bytes: branding.logo.bytes,
        image_format: branding.logo.format,
        image_sha256: branding.logo.sha256,
        name,
        ...(branding.primary_color !== null ? { rule_color: branding.primary_color } : {}),
      };
      branded = { ...base, letterhead };
    } else if (name !== null) {
      branded = { ...base, blocks: [{ type: 'TEXT', text: `Organization: ${name}` }, ...blocks] };
    } else {
      return this.rendering.renderGenerated(base);
    }
    try {
      return await this.rendering.renderGenerated(branded);
    } catch {
      return this.rendering.renderGenerated(base);
    }
  }

  // SX-1 items 1 and 3 — the certificate cites the ledger's event-chain hash, which
  // grows, so it is rendered, inserted and recorded under the envelope row lock in
  // one transaction (with the DOC-4 outbox event). A writer that finds a kept
  // certificate under the lock does not render again. Only a unique violation from
  // a writer outside the lock compares hashes: same → idempotent, different →
  // EXECUTED_ARTIFACT_INTEGRITY_CONFLICT.
  private async insertCertificate(
    tenant_id: string,
    envelope_id: string,
    blocksFor: (chainHash: string) => RenderBlock[],
    results: ExecutedProductionResult[],
    branding: CertificateBranding | null = null,
  ): Promise<{ inserted: boolean; byte_size: number }> {
    // Set inside the transaction closure once the certificate is rendered.
    const attemptedRef: { sha: string | null } = { sha: null };
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.repo.lockEnvelope(tx, tenant_id, envelope_id);
        const existing = await tx.executionCertificate.findUnique({ where: { envelope_id }, select: { byte_size: true } });
        if (existing !== null) return { inserted: false, byte_size: existing.byte_size };
        const terminal = await tx.signatureEvent.findFirst({
          where: { tenant_id, envelope_id },
          orderBy: [{ occurred_at: 'desc' }, { id: 'desc' }],
          select: { event_hash: true },
        });
        const certificate = await this.renderCertificate(blocksFor(terminal?.event_hash ?? ''), branding);
        attemptedRef.sha = certificate.sha256;
        const id = randomUUID();
        const byte_size = certificate.bytes.byteLength;
        await tx.executionCertificate.create({
          data: { id, tenant_id, envelope_id, certificate_sha256: certificate.sha256, byte_size, certificate_bytes: Buffer.from(certificate.bytes) },
        });
        const payload: ExecutedArtifactRecordedPayload = {
          sha256: certificate.sha256,
          byte_size,
          artifact_id: id,
          artifact_kind: 'EXECUTION_CERTIFICATE',
          envelope_document_id: null,
        };
        await this.repo.appendEvent(tx, { tenant_id, envelope_id, event_type: EXECUTION_CERTIFICATE_RECORDED, actor_type: 'SYSTEM', payload });
        // DOC-4 (R-4-7) — enqueue the transactional-outbox event (refs only, no
        // bytes/PII) in the same transaction as the certificate. A drain publishes it
        // to the operational bus; apps/ats-service's idempotent consumer pulls the bytes +
        // evidence + certificate.
        if (this.outbox !== undefined) {
          await this.outbox.enqueue(tx, {
            event_type: 'sign.envelope.executed.v1',
            envelope_id,
            tenant_id,
            correlation_id: randomUUID(),
            artifact_refs: {
              executed_document_ids: results.map((r) => r.envelope_document_id),
              has_certificate: true,
            },
          });
        }
        return { inserted: true, byte_size };
      }, ARTIFACT_TX_OPTIONS);
    } catch (e) {
      const attempted = attemptedRef.sha;
      if (!isUniqueViolation(e) || attempted === null) throw e;
      const conflict = await this.prisma.$transaction(async (tx) => {
        await this.repo.lockEnvelope(tx, tenant_id, envelope_id);
        const existing = await tx.executionCertificate.findUnique({ where: { envelope_id }, select: { id: true, certificate_sha256: true, byte_size: true } });
        if (existing === null) throw e;
        if (existing.certificate_sha256 === attempted) return null;
        await this.recordConflict(tx, tenant_id, envelope_id, 'EXECUTION_CERTIFICATE', existing.id, null, existing.certificate_sha256, attempted);
        return existing;
      }, ARTIFACT_TX_OPTIONS);
      if (conflict !== null) {
        throw new ExecutedArtifactIntegrityConflictError('EXECUTION_CERTIFICATE', conflict.id, conflict.certificate_sha256, attempted);
      }
      return { inserted: false, byte_size: 0 };
    }
  }

  // SX-1 item 1 — the append-only record of a refused second write.
  private async recordConflict(
    tx: ArtifactTx,
    tenant_id: string,
    envelope_id: string,
    artifact_kind: ExecutedArtifactKind,
    artifact_id: string,
    envelope_document_id: string | null,
    existing_sha256: string,
    attempted_sha256: string,
  ): Promise<void> {
    await this.repo.appendEvent(tx, {
      tenant_id,
      envelope_id,
      event_type: EXECUTED_ARTIFACT_INTEGRITY_CONFLICT,
      actor_type: 'SYSTEM',
      payload: { artifact_id, artifact_kind, existing_sha256, attempted_sha256, envelope_document_id },
    });
  }

  private async recordKept(tenant_id: string, ref: string, bytes: number): Promise<void> {
    if (this.storageAccounting === undefined) return;
    try {
      await this.storageAccounting.recordKept({ tenant_id, ref, bytes });
    } catch {
      // Measurement only: a ledger failure never affects the signed record.
    }
  }
}
