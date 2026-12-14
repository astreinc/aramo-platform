import { createHash, randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { isDraftEditable } from '@aramo/sign-client';

import { PrismaService } from './prisma/prisma.service.js';
import { EsignRepository } from './esign.repository.js';
import { EnvelopeIllegalTransitionError, EnvelopeNotFoundError, SenderFieldPassthroughRefusedError } from './domain/errors.js';
import { EnvelopeRevisionMismatchError } from './domain/envelope-contract-errors.js';
import { EXECUTION_CERTIFICATE_RECORDED } from './domain/executed-artifact-integrity.js';
import { SIGN_REMINDER_LIMITS, reminderHistory, type ReminderHistoryEntry } from './reminder-limits.js';
import { isCopyRecipient, isSigningRecipient, recipientKindOf, signingRecipients } from './domain/recipients.js';
import { applyCorrection, type CorrectionInputOperation, type CorrectionResult } from './envelope-correction.js';
import {
  adminEndPause,
  cancelPause,
  endTimedOutPause,
  heartbeatPause,
  pauseOf,
  releaseOnSave,
  stalePauses,
  startPause,
  type PauseDeps,
  type PauseView,
} from './correction-pause.js';

// PX-V1 PX-1 — the authenticated SENDER workspace reads + DRAFT authoring writes.
//
// Every query is tenant-scoped by the caller-supplied tenant_id, which the sender
// controller takes ONLY from the verified auth context (never the request body).
// Authoring writes are DRAFT-only: each runs in a transaction that locks the
// envelope row and refuses any status other than DRAFT, so a sent / terminal
// envelope can never have its documents, recipients or fields changed. Lifecycle
// transitions (send / remind / void) stay on EsignService — this repository never
// changes an envelope's status.

// Envelopes AUTHORED in Aramo Sign (no CORE_REF document). Sign Unified Product
// S-3 (directive §4.3.5 / D-5): envelope READS now cover every envelope of the
// tenant — including ATS-originated ones (RTR, offer letters) — and visibility is
// decided by the Sign permission contract in sign-service (own vs organization).
// This predicate still bounds what stays Sign-authored only: draft authoring
// (assertDraft), the uploaded-documents library and the derived contacts list
// (an ATS recipient is never offered as a Sign contact).
// DOC-TEMPLATE-LIB-1 T-5 — an envelope the Sign console started FROM A TEMPLATE holds a
// CORE_REF document (the frozen Documents revision apps/ats-service rendered) yet is Sign-authored:
// it is recognised by its provenance (source_application 'aramo-sign'). Additive: every
// envelope the old predicate admitted is still admitted, and ATS envelopes ('aramo-ats',
// CORE_REF) stay outside.
export const SIGN_CONSOLE_APPLICATION = 'aramo-sign';
export const SENDER_AUTHORED: { OR: Array<{ source_application: string } | { documents: { none: { source_mode: string } } }> } = {
  OR: [{ source_application: SIGN_CONSOLE_APPLICATION }, { documents: { none: { source_mode: 'CORE_REF' } } }],
};

type Db = Pick<PrismaService, 'signatureEnvelope' | 'envelopeDocument' | 'signer' | 'signatureField' | 'signatureEvent'>;

export interface SenderEnvelopeListFilter {
  tenant_id: string;
  statuses?: readonly string[];
  // Case-insensitive match on subject or any recipient name / email.
  q?: string;
  // Only envelopes created at or after this instant.
  created_since?: Date;
  // Only envelopes created by this user (Personal workspace "my documents").
  created_by?: string;
  // Retention and Purge directive W5 — the "Deleted" folder: only these ids, or never these ids.
  only_ids?: readonly string[];
  exclude_ids?: readonly string[];
  limit: number;
}

export interface SenderRecipientInput {
  // Existing signer id to keep (and update), or absent for a new recipient.
  id?: string;
  name: string;
  // M-A5 §3.5 — null only for an IN_PERSON_SIGNER.
  email: string | null;
  // M-A5 §1 — omitted ⇒ SIGNER (the column default; every existing caller).
  recipient_kind?: 'SIGNER' | 'IN_PERSON_SIGNER' | 'RECEIVES_COPY' | 'WITNESS';
  // M-A5 §2.1 — required iff RECEIVES_COPY.
  copy_delivery?: 'ON_SEND' | 'ON_COMPLETION' | 'BOTH' | null;
  // M-A5 §4.1 — set by the service to the caller's user id (Assign to me); never
  // taken from the request body.
  bound_user_id?: string | null;
  // Feature-Parity directive §1.17 — a WITNESS names the recipient it witnesses by its
  // position in this same list (required iff WITNESS; the service validates it).
  witness_for_index?: number | null;
  // §1.9 — the access code as a salted hash (never the code). undefined keeps the
  // stored value of an existing recipient (none for a new one); null clears it.
  access_code_hash?: string | null;
  // Feature-Parity §1.9 — the recipient's identity-verification method: a value sets it,
  // null clears it, omitted keeps it (a new recipient starts without one).
  identity_verification_method?: 'ID_VERIFICATION' | 'KBA' | null;
  // SIGN-FREE-PARITY-1 S3 — ask for an email code before signing: a boolean sets it, omitted
  // keeps it. A recipient who does not sign through a link never carries it (DB CHECK).
  email_otp_required?: boolean;
}

export interface SenderFieldInput {
  envelope_document_id: string;
  signer_id: string | null;
  field_type: string;
  page_number: number;
  x: number;
  y: number;
  width: number | null;
  height: number | null;
  required: boolean;
  // M-A6 §2 (coordinator ruling) — an engine-only field passed back unchanged: the
  // id of the stored field it must be identical to. The stored row is kept as is.
  passthrough_id?: string;
  // FIELD-PARITY-2 B-1 — the field's stable key on the envelope (the editor's id; absent ⇒
  // NULL). Kept across the replace-all PUT: the row is re-created with this key.
  field_key?: string | null;
  // M-A6 §2 — Name and Checkbox configuration (absent ⇒ NULL).
  label?: string | null;
  group_key?: string | null;
  group_rule?: string | null;
  min_selected?: number | null;
  name_mode?: string | null;
  // Sign 1.14 — PAYMENT only: the amount in cents and the currency (USD).
  payment_amount_minor?: number | null;
  payment_currency?: string | null;
  // FIELD-PARITY-1 P3 §6.2 — the field settings (validated by the caller with
  // @aramo/sign-fields parseFieldSettings; the type-scoped CHECKs are the backstop).
  tooltip?: string | null;
  placeholder?: string | null;
  read_only?: boolean;
  sender_filled?: boolean;
  validation?: string | null;
  font_size?: number | null;
  data_name?: string | null;
  options?: FieldOptionsJson | null;
  // FIELD-PARITY-2 B-2 — "show only when" (validated by the caller with @aramo/sign-fields
  // parseFieldSettings and fieldConditionIssues; the shape CHECK is the backstop).
  condition?: FieldConditionJson | null;
  // S-5 (ruling R-3, dark) — the value the sender typed for a sender_filled field (validated by
  // the caller with fieldValueRefusal). Absent / NULL: no value yet. Only a sender_filled field
  // may carry one.
  sender_value?: string | null;
}

/** FIELD-PARITY-1 P3 — the per-type options of a field (a JSON object). */
export type FieldOptionsJson = Readonly<Record<string, unknown>>;
/** FIELD-PARITY-2 B-2 — a field's condition ({ trigger_key, when, values? }; a JSON object). */
export type FieldConditionJson = Readonly<{ trigger_key: string; when: string; values?: readonly string[] }>;

/** FIELD-PARITY-1 P3 — the setting columns of a field row (absent → NULL / false). */
export function fieldSettingColumns(f: {
  tooltip?: string | null;
  placeholder?: string | null;
  read_only?: boolean;
  sender_filled?: boolean;
  validation?: string | null;
  font_size?: number | null;
  data_name?: string | null;
  options?: FieldOptionsJson | null;
  condition?: FieldConditionJson | null;
}): {
  tooltip: string | null;
  placeholder: string | null;
  read_only: boolean;
  sender_filled: boolean;
  validation: string | null;
  font_size: number | null;
  data_name: string | null;
  options?: never;
  condition?: never;
} {
  return {
    tooltip: f.tooltip ?? null,
    placeholder: f.placeholder ?? null,
    read_only: f.read_only === true,
    sender_filled: f.sender_filled === true,
    validation: f.validation ?? null,
    font_size: f.font_size ?? null,
    data_name: f.data_name ?? null,
    // A JSON column: absent leaves the column NULL (Prisma refuses a bare null for JSON).
    ...(f.options !== undefined && f.options !== null ? { options: f.options as never } : {}),
    // FIELD-PARITY-2 B-2 — the same JSON rule.
    ...(f.condition !== undefined && f.condition !== null ? { condition: f.condition as never } : {}),
  };
}

// Amendment M-A6 §3.5 — one template role bound to a recipient. recipient_kind and
// copy_delivery are the M-A5 §1–§2 columns (owned by migration
// 20261028100000_sign_recipient_kinds); a SIGNER row has no copy_delivery.
export interface TemplateRecipientInput {
  role_key: string;
  name: string;
  email: string;
  signing_order: number;
  recipient_kind: 'SIGNER' | 'RECEIVES_COPY';
  copy_delivery?: 'ON_SEND' | 'ON_COMPLETION' | 'BOTH';
}

// A template field placed for a role (assigned to that role's signer at bind time).
export interface TemplateFieldInput {
  envelope_document_id: string;
  role_key: string;
  field_type: string;
  page_number: number;
  x: number;
  y: number;
  width: number;
  height: number;
  required: boolean;
  // FIELD-PARITY-1 P1-4 — the template field's Sign settings (M-A6 §2), carried unchanged.
  // Absent / NULL = not set; a SIGNER_NAME with no name_mode is SIGNER_PROFILE (the default).
  label?: string | null;
  group_key?: string | null;
  group_rule?: string | null;
  min_selected?: number | null;
  name_mode?: string | null;
  // FIELD-PARITY-2 B-1 / B-9 — the template field's field_key, carried 1:1 as the envelope
  // field's key (NULL for a drawn signature block, which has none).
  field_key?: string | null;
  // FIELD-PARITY-1 P3 §6.2 — the template field's other settings, carried unchanged.
  tooltip?: string | null;
  placeholder?: string | null;
  read_only?: boolean;
  sender_filled?: boolean;
  validation?: string | null;
  font_size?: number | null;
  data_name?: string | null;
  options?: FieldOptionsJson | null;
  // FIELD-PARITY-2 B-2 / B-9 — the template condition; its trigger_key is a template field_key,
  // which the carry keeps 1:1 as the envelope field_key.
  condition?: FieldConditionJson | null;
}

// Sign Mobile D-W6-2 — one page of a source PDF, in points (MediaBox).
export interface DocumentPageSize {
  width: number;
  height: number;
}

// Sign Mobile D-W6-3 — the subject a deleted draft's tombstone keeps.
export const DELETED_DRAFT_SUBJECT = 'Deleted draft';

export interface SenderDocumentRow {
  id: string;
  title: string;
  ordinal: number;
  source_mode: string;
  content_type: string | null;
  byte_size: number | null;
  source_sha256: string;
}

@Injectable()
export class EsignSenderRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: EsignRepository,
  ) {}

  // ── Reads ──────────────────────────────────────────────────────────────────

  async listEnvelopes(filter: SenderEnvelopeListFilter) {
    const q = filter.q?.trim();
    return this.prisma.signatureEnvelope.findMany({
      where: {
        tenant_id: filter.tenant_id,
        // Sign Mobile D-W6-3 — a deleted draft is never listed.
        deleted_at: null,
        ...(filter.statuses !== undefined && filter.statuses.length > 0 ? { status: { in: [...filter.statuses] } } : {}),
        ...(filter.created_since !== undefined ? { created_at: { gte: filter.created_since } } : {}),
        ...(filter.created_by !== undefined ? { created_by: filter.created_by } : {}),
        ...(filter.only_ids !== undefined ? { id: { in: [...filter.only_ids] } } : filter.exclude_ids !== undefined && filter.exclude_ids.length > 0 ? { id: { notIn: [...filter.exclude_ids] } } : {}),
        ...(q !== undefined && q.length > 0
          ? {
              OR: [
                { subject: { contains: q, mode: 'insensitive' as const } },
                { signers: { some: { OR: [{ name: { contains: q, mode: 'insensitive' as const } }, { email: { contains: q, mode: 'insensitive' as const } }] } } },
              ],
            }
          : {}),
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: filter.limit,
      include: {
        signers: {
          orderBy: { signing_order: 'asc' },
          select: {
            id: true, name: true, email: true, status: true, recipient_kind: true, signing_order: true, witness_for_signer_id: true, bound_user_id: true,
            // LIST-MODEL-1 — the "Verification failed" quick view reads the recipient locks.
            access_code_failed_count: true, access_code_locked_at: true, identity_verification_locked_at: true,
          },
        },
        // LIST-MODEL-1 — search covers document names.
        documents: { select: { id: true, title: true } },
      },
    });
  }

  // LIST-MODEL-1 (LOCKED 2026-12-10) — the envelopes among `ids` where a recipient's email / SMS
  // code or ID check failed or locked (the ledger; access-code locks are on the signer rows).
  async verificationFailedIds(tenant_id: string, ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.prisma.signatureEvent.findMany({
      where: { tenant_id, envelope_id: { in: [...ids] }, event_type: { in: ['IDENTITY_VERIFICATION_FAILED', 'RECIPIENT_OTP_FAILED', 'RECIPIENT_OTP_LOCKED'] } },
      select: { envelope_id: true },
      distinct: ['envelope_id'],
    });
    return new Set(rows.map((r) => r.envelope_id));
  }

  // LIST-MODEL-1 + SIGN-CORRECT-1 A2 — the envelopes among `ids` with a live correction pause.
  async pausedIds(tenant_id: string, ids: readonly string[], now: Date = new Date()): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.prisma.signEnvelopeCorrectionPause.findMany({ where: { tenant_id, envelope_id: { in: [...ids] }, expires_at: { gt: now } }, select: { envelope_id: true } });
    return new Set(rows.map((r) => r.envelope_id));
  }

  async countByStatus(tenant_id: string, created_by?: string): Promise<Record<string, number>> {
    const rows = await this.prisma.signatureEnvelope.groupBy({
      by: ['status'],
      where: { tenant_id, deleted_at: null, ...(created_by !== undefined ? { created_by } : {}) },
      _count: { _all: true },
    });
    const out: Record<string, number> = {};
    for (const r of rows) out[r.status] = r._count._all;
    return out;
  }

  /** PERSONAL-NO-SMS-1 NS-2 — envelopes this tenant sent at or after `since` (the young-account daily limit). */
  async countSentSince(tenant_id: string, since: Date): Promise<number> {
    return this.prisma.signatureEnvelope.count({ where: { tenant_id, sent_at: { gte: since } } });
  }

  // Last ledger event per envelope (for "last activity" columns).
  async lastEventAt(tenant_id: string, envelope_ids: readonly string[]): Promise<Map<string, Date>> {
    if (envelope_ids.length === 0) return new Map();
    const rows = await this.prisma.signatureEvent.groupBy({
      by: ['envelope_id'],
      where: { tenant_id, envelope_id: { in: [...envelope_ids] } },
      _max: { occurred_at: true },
    });
    const out = new Map<string, Date>();
    for (const r of rows) if (r._max.occurred_at !== null) out.set(r.envelope_id, r._max.occurred_at);
    return out;
  }

  async getEnvelopeDetail(tenant_id: string, envelope_id: string) {
    const env = await this.prisma.signatureEnvelope.findFirst({
      // Sign Mobile D-W6-3 — a deleted draft reads as not found.
      where: { tenant_id, id: envelope_id, deleted_at: null },
      include: {
        documents: {
          orderBy: { ordinal: 'asc' },
          select: {
            id: true,
            title: true,
            ordinal: true,
            source_mode: true,
            content_type: true,
            byte_size: true,
            source_sha256: true,
            fields: true,
            // Sign Mobile D-W6-2 — the stored page sizes (null until computed).
            page_sizes: { select: { pages: true } },
          },
        },
        signers: { orderBy: { signing_order: 'asc' } },
        // SIGN-CORRECT-1 — the recipient corrections after send, oldest first.
        recipient_corrections: { orderBy: [{ corrected_at: 'asc' }, { id: 'asc' }] },
      },
    });
    if (env === null) throw new EnvelopeNotFoundError(envelope_id);
    return env;
  }

  async getDocument(tenant_id: string, envelope_id: string, document_id: string) {
    const doc = await this.prisma.envelopeDocument.findFirst({ where: { tenant_id, envelope_id, id: document_id } });
    if (doc === null) throw new EnvelopeNotFoundError(`${envelope_id}/${document_id}`);
    return doc;
  }

  async listEnvelopeEvents(tenant_id: string, envelope_id: string) {
    return this.prisma.signatureEvent.findMany({
      where: { tenant_id, envelope_id },
      orderBy: [{ occurred_at: 'asc' }, { id: 'asc' }],
      select: { id: true, event_type: true, actor_type: true, actor_ref: true, signer_id: true, payload: true, occurred_at: true, event_hash: true, application_id: true, via: true },
    });
  }

  /**
   * UAT CMP-05 (PO 2026-11-18) — the event-chain hash the execution certificate cites: the
   * chain as it stood when the certificate was rendered, i.e. the link the
   * EXECUTION_CERTIFICATE_RECORDED event points back to. null before completion.
   */
  async certificateChainHash(tenant_id: string, envelope_id: string): Promise<string | null> {
    const e = await this.prisma.signatureEvent.findFirst({
      where: { tenant_id, envelope_id, event_type: EXECUTION_CERTIFICATE_RECORDED },
      orderBy: [{ occurred_at: 'desc' }, { id: 'desc' }],
      select: { previous_event_hash: true },
    });
    return e?.previous_event_hash ?? null;
  }

  // Tenant-wide activity (newest first), with the envelope subject.
  async listTenantEvents(tenant_id: string, limit: number, envelope_created_by?: string) {
    const events = await this.prisma.signatureEvent.findMany({
      where: {
        tenant_id,
        // Sign Mobile D-W6-3 — the history of a deleted draft is not shown.
        envelope: { deleted_at: null, ...(envelope_created_by !== undefined ? { created_by: envelope_created_by } : {}) },
      },
      orderBy: [{ occurred_at: 'desc' }, { id: 'desc' }],
      take: limit,
      select: {
        id: true,
        envelope_id: true,
        event_type: true,
        actor_type: true,
        // Public API Phase 1 (R-6) — "via <app>" in the activity.
        application_id: true,
        via: true,
        actor_ref: true,
        signer_id: true,
        payload: true,
        occurred_at: true,
        event_hash: true,
        envelope: { select: { subject: true } },
      },
    });
    return events;
  }

  async listTenantDocuments(tenant_id: string, limit: number, created_by?: string) {
    return this.prisma.envelopeDocument.findMany({
      where: { tenant_id, source_mode: 'OWNED', envelope: { ...SENDER_AUTHORED, deleted_at: null, ...(created_by !== undefined ? { created_by } : {}) } },
      orderBy: [{ envelope: { created_at: 'desc' } }, { ordinal: 'asc' }],
      take: limit,
      select: {
        id: true,
        title: true,
        source_mode: true,
        content_type: true,
        byte_size: true,
        envelope: { select: { id: true, subject: true, status: true, created_by: true, created_at: true } },
      },
    });
  }

  // Contacts derived from past recipients (no separate contact store exists).
  // Sign Mobile M-A3 §5 — `created_by` keeps the list to the caller's own
  // envelopes unless they may read the whole organization (the visibility rule).
  async listPastRecipients(tenant_id: string, limit: number, created_by?: string) {
    // M-A5 §3.5 — an in-person signer without an email is never a contact.
    return this.prisma.signer.findMany({
      where: { tenant_id, email: { not: null }, envelope: { ...SENDER_AUTHORED, deleted_at: null, ...(created_by !== undefined ? { created_by } : {}) } },
      orderBy: [{ envelope: { created_at: 'desc' } }],
      take: limit * 4,
      select: { name: true, email: true, envelope: { select: { id: true, created_at: true } } },
    });
  }

  // Sign Mobile M-A3 §7 — the reminder history the limits count (for the detail's
  // per-recipient reminder_available_at; the enforcing read is under the lock).
  reminderHistory(tenant_id: string, envelope_id: string, now: Date): Promise<ReminderHistoryEntry[]> {
    return reminderHistory(this.prisma, tenant_id, envelope_id, now, SIGN_REMINDER_LIMITS);
  }

  // ── DRAFT authoring writes ─────────────────────────────────────────────────

  async createDraft(input: {
    tenant_id: string;
    subject: string;
    created_by: string;
    template_ref?: string;
    template_version_ref?: string;
    envelope_mode?: 'STANDARD' | 'SELF';
    // Public API Phase 1 (R-3) — a draft created through the Sign API carries the calling
    // application's provenance (so that application, and only it, can keep working on it).
    provenance?: { source_application: string; installation_id: string; origin_actor_kind: 'USER' | 'APPLICATION' };
  }) {
    return this.repo.createEnvelope({
      tenant_id: input.tenant_id,
      subject: input.subject,
      execution_mode: 'SINGLE_SIGNATURE',
      created_by: input.created_by,
      source_application: input.provenance?.source_application ?? 'aramo-sign',
      ...(input.provenance !== undefined ? { installation_id: input.provenance.installation_id, origin_actor_kind: input.provenance.origin_actor_kind } : {}),
      // M-A12 W1-A — a self-sign draft (the caller is its one recipient).
      ...(input.envelope_mode === 'SELF' ? { envelope_mode: 'SELF' as const } : {}),
      // M-A6 §3.6 — a from-template draft records the template + exact version (written once).
      ...(input.template_ref !== undefined && input.template_version_ref !== undefined
        ? { template_ref: input.template_ref, template_version_ref: input.template_version_ref }
        : {}),
    });
  }

  // Amendment M-A6 §3.5 — bind a from-template draft in ONE transaction: the routing
  // mode, the message, one recipient per template role (Signer.signer_role = role_key,
  // signing_order = role order) and the template's fields assigned to their role's
  // signer. This is the INTERNAL path: the template's field types are written as the
  // template defines them (the engine's DB CHECK still applies), never limited by the
  // public authoring whitelist. Copy recipients (template CC roles) carry the M-A5
  // recipient_kind / copy_delivery columns and never get fields. Replaces any recipients
  // and fields the draft has (a fresh draft has none).
  async bindTemplateDraft(input: {
    tenant_id: string;
    envelope_id: string;
    routing_mode: 'PARALLEL' | 'SEQUENTIAL';
    message: string | null;
    recipients: readonly TemplateRecipientInput[];
    fields: readonly TemplateFieldInput[];
  }) {
    return this.prisma.$transaction(async (tx) => {
      await this.assertDraft(tx, input.tenant_id, input.envelope_id);
      const docs = await tx.envelopeDocument.findMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id }, select: { id: true } });
      const docIds = new Set(docs.map((d) => d.id));
      if (docIds.size > 0) await tx.signatureField.deleteMany({ where: { tenant_id: input.tenant_id, envelope_document_id: { in: [...docIds] } } });
      await tx.signer.deleteMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id } });
      // M-A5 §1.3 — the shared helper decides who signs (copies never count).
      const signing = signingRecipients(input.recipients);
      await tx.signatureEnvelope.update({
        where: { id: input.envelope_id },
        data: {
          routing_mode: input.routing_mode,
          message: input.message,
          execution_mode: signing.length > 1 ? 'MULTI_SIGNATURE' : 'SINGLE_SIGNATURE',
        },
      });
      const byRole = new Map<string, string>();
      for (const r of input.recipients) {
        const id = randomUUID();
        const copy = isCopyRecipient(r);
        await tx.signer.create({
          data: {
            id,
            tenant_id: input.tenant_id,
            envelope_id: input.envelope_id,
            name: r.name,
            email: r.email,
            signing_order: r.signing_order,
            signer_role: r.role_key,
            status: 'PENDING',
            // M-A5 §1/§2 — a template CC role is a RECEIVES_COPY recipient with its delivery
            // timing; a template SIGNER role is a SIGNER (the column default).
            recipient_kind: recipientKindOf(r),
            copy_delivery: copy ? (r.copy_delivery ?? 'ON_COMPLETION') : null,
          },
        });
        byRole.set(r.role_key, id);
      }
      for (const f of input.fields) {
        if (!docIds.has(f.envelope_document_id)) throw new EnvelopeNotFoundError(`document ${f.envelope_document_id}`);
        const signer_id = byRole.get(f.role_key);
        const recipient = input.recipients.find((r) => r.role_key === f.role_key);
        // M-A5 §1.2 — a copy recipient never gets a field.
        if (signer_id === undefined || recipient === undefined || !isSigningRecipient(recipient)) throw new EnvelopeNotFoundError(`role ${f.role_key}`);
        await tx.signatureField.create({
          data: {
            id: randomUUID(),
            tenant_id: input.tenant_id,
            envelope_document_id: f.envelope_document_id,
            signer_id,
            field_type: f.field_type,
            page_number: f.page_number,
            x: f.x,
            y: f.y,
            width: f.width,
            height: f.height,
            required: f.required,
            // FIELD-PARITY-1 P1-4 — the template's settings. M-A6 §3.3 / §2.2 — a SIGNER_NAME
            // the template left without a name mode is filled by Sign from the signer's
            // profile (SIGNER_PROFILE, the default name mode), exactly as before.
            label: f.label ?? null,
            group_key: f.group_key ?? null,
            group_rule: f.group_rule ?? null,
            min_selected: f.min_selected ?? null,
            name_mode: f.field_type === 'SIGNER_NAME' ? (f.name_mode ?? 'SIGNER_PROFILE') : null,
            // FIELD-PARITY-2 B-1 — the template field's key, 1:1.
            field_key: f.field_key ?? null,
            // FIELD-PARITY-1 P3 — the other settings, unchanged.
            ...fieldSettingColumns(f),
          },
        });
      }
      return tx.signer.findMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id }, orderBy: { signing_order: 'asc' } });
    });
  }

  // Locks the envelope row and asserts DRAFT inside the caller's transaction. An
  // envelope holding a CORE_REF (ATS/Core) document is outside the sender
  // workspace and reads as not found — unless the Sign console itself started it from
  // a template (DOC-TEMPLATE-LIB-1 T-5: source_application 'aramo-sign').
  //
  // Sign Mobile M-A3 §6 — with `expected_revision` (the caller's If-Match) the
  // revision read UNDER this lock must match, so two writers holding the same
  // revision can never both pass. Returns the locked revision.
  private async assertDraft(tx: Pick<PrismaService, '$queryRaw'>, tenant_id: string, envelope_id: string, expected_revision?: number): Promise<number> {
    const rows = await tx.$queryRaw<{ status: string; revision: number }[]>`
      SELECT e.status, e.revision FROM sign."SignatureEnvelope" e
      WHERE e.id = ${envelope_id}::uuid AND e.tenant_id = ${tenant_id}::uuid
        AND e.deleted_at IS NULL
        AND (
          e.source_application = ${SIGN_CONSOLE_APPLICATION}
          OR NOT EXISTS (
            SELECT 1 FROM sign."EnvelopeDocument" d
            WHERE d.envelope_id = e.id AND d.source_mode = 'CORE_REF'
          )
        )
      FOR UPDATE OF e`;
    const row = rows[0];
    if (row === undefined) throw new EnvelopeNotFoundError(envelope_id);
    // C3 (D-1) — the one edit rule (@aramo/sign-client), shared with the C1 actions.edit.
    if (!isDraftEditable(row.status)) throw new EnvelopeIllegalTransitionError(row.status, 'edit(DRAFT-only)');
    if (expected_revision !== undefined && row.revision !== expected_revision) {
      throw new EnvelopeRevisionMismatchError(envelope_id, row.revision, expected_revision);
    }
    return row.revision;
  }

  // Returns the envelope revision after the write (M-A3 §6), so a multi-step caller
  // can chain its next precondition. `message` null clears it (DRAFT only — the
  // database refuses any change once sent).
  async updateDraft(input: {
    tenant_id: string;
    envelope_id: string;
    subject?: string;
    execution_mode?: string;
    routing_mode?: string;
    message?: string | null;
    // Feature-Parity §1.17 — the sender allows a signer to delegate (DRAFT only).
    allow_delegation?: boolean;
    // SIGN-FREE-PARITY-1 S4 — automatic reminders, set while drafting (after send: EsignService.setAutoReminders).
    auto_reminders_enabled?: boolean;
    // M-A12 W1-E.2 — the sender's SIGN_DATE format, stamped at send.
    signer_date_format?: string;
    expected_revision?: number;
  }): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      await this.assertDraft(tx, input.tenant_id, input.envelope_id, input.expected_revision);
      await tx.signatureEnvelope.update({
        where: { id: input.envelope_id },
        data: {
          ...(input.allow_delegation !== undefined ? { allow_delegation: input.allow_delegation } : {}),
          ...(input.auto_reminders_enabled !== undefined ? { auto_reminders_enabled: input.auto_reminders_enabled } : {}),
          ...(input.subject !== undefined ? { subject: input.subject } : {}),
          ...(input.execution_mode !== undefined ? { execution_mode: input.execution_mode } : {}),
          ...(input.routing_mode !== undefined ? { routing_mode: input.routing_mode } : {}),
          ...(input.message !== undefined ? { message: input.message } : {}),
          ...(input.signer_date_format !== undefined ? { signer_date_format: input.signer_date_format } : {}),
        },
      });
      return this.repo.revisionIn(tx, input.envelope_id);
    });
  }

  async addDraftDocument(input: {
    tenant_id: string;
    envelope_id: string;
    actor_ref: string;
    title: string;
    source_object_key: string;
    content_type: string;
    byte_size: number;
    source_sha256: string;
    expected_revision?: number;
    // Sign Mobile D-W6-2 — the page sizes the caller measured from the accepted bytes.
    pages?: readonly DocumentPageSize[];
    // FIELD-PARITY-1 P2-5 / P2-6 — fields imported from the upload (form fields, text tags),
    // created on the new document in the same transaction. Each names a recipient of this
    // envelope (checked here, as replaceDraftFields does).
    fields?: readonly Omit<SenderFieldInput, 'envelope_document_id' | 'passthrough_id'>[];
    // PDF-ATTACH-1 ATT-7 — attached files removed from the upload (recorded on the event when ≥ 1).
    attachments_removed?: number;
  }): Promise<SenderDocumentRow & { revision: number; field_ids: string[] }> {
    return this.prisma.$transaction(async (tx) => {
      await this.assertDraft(tx, input.tenant_id, input.envelope_id, input.expected_revision);
      const last = await tx.envelopeDocument.findFirst({
        where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id },
        orderBy: { ordinal: 'desc' },
        select: { ordinal: true },
      });
      const row = await tx.envelopeDocument.create({
        data: {
          id: randomUUID(),
          tenant_id: input.tenant_id,
          envelope_id: input.envelope_id,
          source_mode: 'OWNED',
          source_object_key: input.source_object_key,
          content_type: input.content_type,
          byte_size: input.byte_size,
          title: input.title,
          source_sha256: input.source_sha256,
          ordinal: (last?.ordinal ?? -1) + 1,
        },
      });
      await this.repo.appendEvent(tx, {
        tenant_id: input.tenant_id,
        envelope_id: input.envelope_id,
        event_type: 'DOCUMENT_ATTACHED',
        actor_type: 'SERVICE',
        actor_ref: input.actor_ref,
        payload: { envelope_document_id: row.id, title: row.title, ...(input.attachments_removed !== undefined && input.attachments_removed > 0 ? { attachments_removed: input.attachments_removed } : {}) },
      });
      if (input.pages !== undefined && input.pages.length > 0) {
        await tx.signEnvelopeDocumentPages.create({ data: { envelope_document_id: row.id, tenant_id: input.tenant_id, pages: input.pages.map((p) => ({ width: p.width, height: p.height })) } });
      }
      const field_ids: string[] = [];
      if (input.fields !== undefined && input.fields.length > 0) {
        const signers = await tx.signer.findMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id }, select: { id: true } });
        const signerIds = new Set(signers.map((s) => s.id));
        for (const f of input.fields) {
          if (f.signer_id === null || !signerIds.has(f.signer_id)) throw new EnvelopeNotFoundError(`signer ${f.signer_id ?? 'none'}`);
          const id = randomUUID();
          await tx.signatureField.create({
            data: {
              id,
              tenant_id: input.tenant_id,
              envelope_document_id: row.id,
              signer_id: f.signer_id,
              field_type: f.field_type,
              page_number: f.page_number,
              x: f.x,
              y: f.y,
              width: f.width,
              height: f.height,
              required: f.required,
              label: f.label ?? null,
              group_key: f.group_key ?? null,
              group_rule: f.group_rule ?? null,
              min_selected: f.min_selected ?? null,
              name_mode: f.name_mode ?? null,
              // FIELD-PARITY-2 A-5 — an imported dropdown's choices (options); every other
              // setting column keeps its default (NULL / false).
              ...fieldSettingColumns(f),
            },
          });
          field_ids.push(id);
        }
      }
      // Sign Mobile D-W6-1 — the revision this write produced, so the caller can
      // chain its next If-Match without re-reading the envelope.
      return { ...row, revision: await this.repo.revisionIn(tx, input.envelope_id), field_ids };
    });
  }

  // Sign Mobile D-W6-2 — record the page sizes of a document uploaded before they
  // were stored (filled on first read). Idempotent; never touches the document or
  // envelope row, so it never changes the envelope revision.
  async savePageSizes(tenant_id: string, envelope_document_id: string, pages: readonly DocumentPageSize[]): Promise<void> {
    if (pages.length === 0) return;
    await this.prisma.signEnvelopeDocumentPages.createMany({
      data: [{ envelope_document_id, tenant_id, pages: pages.map((p) => ({ width: p.width, height: p.height })) }],
      skipDuplicates: true,
    });
  }

  // Sign Mobile D-W6-3 — delete a DRAFT. Under the envelope row lock (DRAFT, not yet
  // deleted, the expected revision): its fields, documents and recipients are
  // deleted, the subject and message scrubbed, deleted_at set, and DRAFT_DELETED
  // appended to the ledger (counts only). The ledger rows themselves stay: they are
  // append-only and hold no signing evidence for a draft. Returns the OWNED source
  // object keys so the caller removes the stored bytes and releases their storage.
  async deleteDraft(input: { tenant_id: string; envelope_id: string; actor_ref: string; expected_revision?: number }): Promise<{ source_object_keys: string[]; document_count: number; recipient_count: number }> {
    return this.prisma.$transaction(async (tx) => {
      await this.assertDraft(tx, input.tenant_id, input.envelope_id, input.expected_revision);
      const docs = await tx.envelopeDocument.findMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id }, select: { id: true, source_object_key: true } });
      const signers = await tx.signer.findMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id }, select: { id: true } });
      if (docs.length > 0) {
        await tx.signatureField.deleteMany({ where: { tenant_id: input.tenant_id, envelope_document_id: { in: docs.map((d) => d.id) } } });
      }
      if (signers.length > 0) {
        await tx.signatureField.deleteMany({ where: { tenant_id: input.tenant_id, signer_id: { in: signers.map((x) => x.id) } } });
      }
      await tx.envelopeDocument.deleteMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id } });
      await tx.signer.deleteMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id } });
      await tx.signatureEnvelope.update({
        where: { id: input.envelope_id },
        data: { deleted_at: new Date(), subject: DELETED_DRAFT_SUBJECT, message: null },
      });
      await this.repo.appendEvent(tx, {
        tenant_id: input.tenant_id,
        envelope_id: input.envelope_id,
        event_type: 'DRAFT_DELETED',
        actor_type: 'SERVICE',
        actor_ref: input.actor_ref,
        payload: { document_count: docs.length, recipient_count: signers.length },
      });
      return {
        source_object_keys: docs.map((d) => d.source_object_key).filter((k): k is string => k !== null),
        document_count: docs.length,
        recipient_count: signers.length,
      };
    });
  }

  // DOC-TEMPLATE-LIB-1 T-5 — attach a frozen Documents revision (CORE_REF) to a Sign
  // console draft: the document apps/ats-service rendered from a template. Sign stores only the
  // UUID references + the source hash; the bytes stay in Documents and are pulled over
  // the signed channel (DocumentSourceHttpAdapter) — never copied into Sign storage.
  async addDraftCoreRefDocument(input: {
    tenant_id: string;
    envelope_id: string;
    actor_ref: string;
    title: string;
    document_ref: string;
    document_revision_ref: string;
    source_sha256: string;
  }): Promise<SenderDocumentRow> {
    return this.prisma.$transaction(async (tx) => {
      await this.assertDraft(tx, input.tenant_id, input.envelope_id);
      const last = await tx.envelopeDocument.findFirst({
        where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id },
        orderBy: { ordinal: 'desc' },
        select: { ordinal: true },
      });
      const row = await tx.envelopeDocument.create({
        data: {
          id: randomUUID(),
          tenant_id: input.tenant_id,
          envelope_id: input.envelope_id,
          source_mode: 'CORE_REF',
          document_ref: input.document_ref,
          document_revision_ref: input.document_revision_ref,
          title: input.title,
          source_sha256: input.source_sha256,
          ordinal: (last?.ordinal ?? -1) + 1,
        },
      });
      await this.repo.appendEvent(tx, {
        tenant_id: input.tenant_id,
        envelope_id: input.envelope_id,
        event_type: 'DOCUMENT_ATTACHED',
        actor_type: 'SERVICE',
        actor_ref: input.actor_ref,
        payload: { envelope_document_id: row.id, title: row.title },
      });
      return row;
    });
  }

  async renameDraftDocument(input: { tenant_id: string; envelope_id: string; document_id: string; title: string; expected_revision?: number }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.assertDraft(tx, input.tenant_id, input.envelope_id, input.expected_revision);
      const n = await tx.envelopeDocument.updateMany({
        where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id, id: input.document_id },
        data: { title: input.title },
      });
      if (n.count === 0) throw new EnvelopeNotFoundError(`${input.envelope_id}/${input.document_id}`);
    });
  }

  // Applies a full ordering (document ids, first = ordinal 0). Every document of
  // the envelope must appear exactly once.
  async reorderDraftDocuments(input: { tenant_id: string; envelope_id: string; order: readonly string[]; expected_revision?: number }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.assertDraft(tx, input.tenant_id, input.envelope_id, input.expected_revision);
      const docs = await tx.envelopeDocument.findMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id }, select: { id: true } });
      const ids = new Set(docs.map((d) => d.id));
      if (input.order.length !== ids.size || new Set(input.order).size !== ids.size || input.order.some((id) => !ids.has(id))) {
        throw new EnvelopeIllegalTransitionError('DRAFT', 'reorder(order must list every document once)');
      }
      // Two passes avoid colliding on any future (envelope, ordinal) uniqueness.
      for (let i = 0; i < input.order.length; i += 1) {
        await tx.envelopeDocument.update({ where: { id: input.order[i] }, data: { ordinal: 1000 + i } });
      }
      for (let i = 0; i < input.order.length; i += 1) {
        await tx.envelopeDocument.update({ where: { id: input.order[i] }, data: { ordinal: i } });
      }
    });
  }

  // Removes a draft document and its fields. Returns the removed object key so the
  // caller may clean up storage (the key is never exposed to the browser).
  async removeDraftDocument(input: { tenant_id: string; envelope_id: string; document_id: string; actor_ref: string; expected_revision?: number }): Promise<{ source_object_key: string | null }> {
    return this.prisma.$transaction(async (tx) => {
      await this.assertDraft(tx, input.tenant_id, input.envelope_id, input.expected_revision);
      const doc = await tx.envelopeDocument.findFirst({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id, id: input.document_id } });
      if (doc === null) throw new EnvelopeNotFoundError(`${input.envelope_id}/${input.document_id}`);
      await tx.signatureField.deleteMany({ where: { tenant_id: input.tenant_id, envelope_document_id: doc.id } });
      await tx.envelopeDocument.delete({ where: { id: doc.id } });
      const rest = await tx.envelopeDocument.findMany({
        where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id },
        orderBy: { ordinal: 'asc' },
        select: { id: true },
      });
      for (const [i, d] of rest.entries()) {
        await tx.envelopeDocument.update({ where: { id: d.id }, data: { ordinal: i } });
      }
      await this.repo.appendEvent(tx, {
        tenant_id: input.tenant_id,
        envelope_id: input.envelope_id,
        event_type: 'DOCUMENT_REMOVED',
        actor_type: 'SERVICE',
        actor_ref: input.actor_ref,
        payload: { envelope_document_id: doc.id, title: doc.title },
      });
      return { source_object_key: doc.source_object_key };
    });
  }

  // Replaces the recipient list: keeps (and updates) listed existing ids, creates
  // new ones, deletes the rest together with their fields. Signing order follows
  // list position (1..N). Multi-Signer §6 — reorder-safe: the kept signers are first
  // parked on temporary positions beyond any final one, so rewriting the order never
  // collides with the (envelope, signing_order) unique index mid-way.
  async replaceDraftRecipients(input: { tenant_id: string; envelope_id: string; recipients: readonly SenderRecipientInput[]; expected_revision?: number }) {
    return this.prisma.$transaction(async (tx) => {
      await this.assertDraft(tx, input.tenant_id, input.envelope_id, input.expected_revision);
      const existing = await tx.signer.findMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id }, select: { id: true } });
      const keep = new Set(input.recipients.map((r) => r.id).filter((id): id is string => id !== undefined));
      const existingIds = new Set(existing.map((s) => s.id));
      for (const id of keep) {
        if (!existingIds.has(id)) throw new EnvelopeNotFoundError(`signer ${id}`);
      }
      const removed = existing.filter((s) => !keep.has(s.id)).map((s) => s.id);
      if (removed.length > 0) {
        await tx.signatureField.deleteMany({ where: { tenant_id: input.tenant_id, signer_id: { in: removed } } });
        await tx.signer.deleteMany({ where: { tenant_id: input.tenant_id, id: { in: removed } } });
      }
      const PARK = 1000;
      for (const [i, r] of input.recipients.entries()) {
        if (r.id !== undefined) await tx.signer.update({ where: { id: r.id }, data: { signing_order: PARK + i + 1 } });
      }
      // Feature-Parity §1.17 — ids are fixed first so a witness can name a recipient created
      // in this same write (Signer_witness_for_fkey is deferred to commit).
      const ids = input.recipients.map((r) => r.id ?? randomUUID());
      const extra = (r: SenderRecipientInput) => recipientExtraData(r, ids);
      for (const [i, r] of input.recipients.entries()) {
        if (r.id !== undefined) {
          await tx.signer.update({ where: { id: r.id }, data: { name: r.name, email: r.email, signing_order: i + 1, ...recipientKindData(r), ...extra(r), ...identityVerificationData(r), ...emailOtpData(r) } });
        } else {
          await tx.signer.create({
            data: {
              id: ids[i] as string,
              tenant_id: input.tenant_id,
              envelope_id: input.envelope_id,
              name: r.name,
              email: r.email,
              signing_order: i + 1,
              signer_role: null,
              status: 'PENDING',
              ...recipientKindData(r),
              ...extra(r), ...identityVerificationData(r), ...emailOtpData(r),
            },
          });
        }
      }
      return tx.signer.findMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id }, orderBy: { signing_order: 'asc' } });
    });
  }

  // Replaces every field of the envelope. Documents and signers must belong to it.
  // FIELD-PARITY-1 P3 S-5 — a sender_filled field may carry the sender's value (sender_value):
  // it is stored as the field's value (filled_at = now), and the write is recorded in the
  // hash-chained ledger as SENDER_FIELD_VALUES_SET, attributed to the sender (actor_ref), with
  // each value's SHA-256 (never the value itself).
  // SIGN-CORRECT-1 (LOCKED 6cb97ccd) + A1 — one transaction under the envelope row lock (and the
  // If-Match revision when given): the envelope must still be open for signing (the shared rule
  // re-checks everything else on the rows read under the lock).
  async correctRecipients(input: { tenant_id: string; envelope_id: string; actor_ref: string; operations: readonly CorrectionInputOperation[]; expected_revision?: number }): Promise<CorrectionResult> {
    return this.prisma.$transaction(async (tx) => {
      await this.repo.lockEnvelopeRevision(tx, input.tenant_id, input.envelope_id, input.expected_revision);
      // SIGN-CORRECT-1 A2 — another sender's live pause refuses the save; the caller's pause ends
      // and D-4 moves a near or passed end date to 24 hours after now.
      await releaseOnSave(tx, this.pauseDeps(), { tenant_id: input.tenant_id, envelope_id: input.envelope_id, actor_ref: input.actor_ref, now: new Date() });
      return applyCorrection(tx, { appendEvent: (t, e) => this.repo.appendEvent(t, e as never) }, input);
    });
  }

  // ── SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — the correction pause ──

  private pauseDeps(): PauseDeps {
    return {
      lockEnvelope: (tx, tenant_id, envelope_id) => this.repo.lockEnvelope(tx, tenant_id, envelope_id),
      appendEvent: (tx, e) => this.repo.appendEvent(tx, e as never),
    };
  }

  /** The editor opens: pause signing (or renew the caller's own pause). Returns the pause and the envelope revision after it. */
  async startCorrectionPause(input: { tenant_id: string; envelope_id: string; actor_ref: string }): Promise<{ pause: PauseView; revision: number }> {
    return this.prisma.$transaction(async (tx) => {
      const pause = await startPause(tx, this.pauseDeps(), { ...input, now: new Date() });
      return { pause, revision: await this.repo.revisionIn(tx, input.envelope_id) };
    });
  }

  async heartbeatCorrectionPause(input: { tenant_id: string; envelope_id: string; actor_ref: string }): Promise<Date> {
    return this.prisma.$transaction((tx) => heartbeatPause(tx, { ...input, now: new Date() }));
  }

  async cancelCorrectionPause(input: { tenant_id: string; envelope_id: string; actor_ref: string }): Promise<void> {
    await this.prisma.$transaction((tx) => cancelPause(tx, this.pauseDeps(), { ...input, now: new Date() }));
  }

  async adminEndCorrectionPause(input: { tenant_id: string; envelope_id: string; actor_ref: string }): Promise<boolean> {
    return this.prisma.$transaction((tx) => adminEndPause(tx, this.pauseDeps(), { ...input, now: new Date() }));
  }

  async correctionPauseOf(tenant_id: string, envelope_id: string): Promise<PauseView | null> {
    return pauseOf(this.prisma, tenant_id, envelope_id, new Date());
  }

  /** The expiry worker: end pauses whose editor went away (each under its envelope lock). */
  async endTimedOutCorrectionPauses(now: Date = new Date()): Promise<number> {
    const stale = await stalePauses(this.prisma, now);
    let ended = 0;
    for (const p of stale) {
      if (await this.prisma.$transaction((tx) => endTimedOutPause(tx, this.pauseDeps(), p, now))) ended += 1;
    }
    return ended;
  }

  async replaceDraftFields(input: { tenant_id: string; envelope_id: string; fields: readonly SenderFieldInput[]; expected_revision?: number; actor_ref?: string }): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      await this.assertDraft(tx, input.tenant_id, input.envelope_id, input.expected_revision);
      const docs = await tx.envelopeDocument.findMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id }, select: { id: true } });
      const signers = await tx.signer.findMany({ where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id }, select: { id: true } });
      const docIds = new Set(docs.map((d) => d.id));
      const signerIds = new Set(signers.map((s) => s.id));
      for (const f of input.fields) {
        if (!docIds.has(f.envelope_document_id)) throw new EnvelopeNotFoundError(`document ${f.envelope_document_id}`);
        if (f.passthrough_id === undefined && (f.signer_id === null || !signerIds.has(f.signer_id))) throw new EnvelopeNotFoundError(`signer ${f.signer_id ?? 'none'}`);
      }
      // M-A6 §2 (coordinator ruling) — an engine-only field passes through only when
      // it is byte-identical to its stored row on this envelope; that row is kept.
      const keep: string[] = [];
      for (const [index, f] of input.fields.entries()) {
        if (f.passthrough_id === undefined) continue;
        const stored = docIds.size === 0 ? null : await tx.signatureField.findFirst({
          where: { id: f.passthrough_id, tenant_id: input.tenant_id, envelope_document_id: { in: [...docIds] } },
        });
        if (stored === null || keep.includes(stored.id) || !sameField(stored, f)) throw new SenderFieldPassthroughRefusedError(index);
        keep.push(stored.id);
      }
      if (docIds.size > 0) {
        await tx.signatureField.deleteMany({ where: { tenant_id: input.tenant_id, envelope_document_id: { in: [...docIds] }, ...(keep.length > 0 ? { id: { notIn: keep } } : {}) } });
      }
      const senderValues: Array<{ field_id: string; field_type: string; label: string | null; data_name: string | null; value_sha256: string }> = [];
      const now = new Date();
      for (const f of input.fields) {
        if (f.passthrough_id !== undefined) continue;
        const id = randomUUID();
        const senderValue = f.sender_filled === true && typeof f.sender_value === 'string' ? f.sender_value : null;
        await tx.signatureField.create({
          data: {
            id,
            tenant_id: input.tenant_id,
            envelope_document_id: f.envelope_document_id,
            signer_id: f.signer_id,
            field_type: f.field_type,
            page_number: f.page_number,
            x: f.x,
            y: f.y,
            width: f.width,
            height: f.height,
            required: f.required,
            label: f.label ?? null,
            group_key: f.group_key ?? null,
            group_rule: f.group_rule ?? null,
            min_selected: f.min_selected ?? null,
            name_mode: f.name_mode ?? null,
            payment_amount_minor: f.payment_amount_minor ?? null,
            payment_currency: f.payment_currency ?? null,
            // FIELD-PARITY-2 B-1 — the key survives the re-create (the input carries it).
            field_key: f.field_key ?? null,
            ...fieldSettingColumns(f),
            ...(senderValue !== null ? { value: senderValue, filled_at: now } : {}),
          },
        });
        if (senderValue !== null) {
          senderValues.push({ field_id: id, field_type: f.field_type, label: f.label ?? null, data_name: f.data_name ?? null, value_sha256: createHash('sha256').update(senderValue).digest('hex') });
        }
      }
      if (senderValues.length > 0) {
        await this.repo.appendEvent(tx, {
          tenant_id: input.tenant_id,
          envelope_id: input.envelope_id,
          event_type: SENDER_FIELD_VALUES_SET_EVENT,
          actor_type: 'SERVICE',
          ...(input.actor_ref !== undefined ? { actor_ref: input.actor_ref } : {}),
          payload: { entered_by: 'SENDER', fields: senderValues },
        });
      }
      return input.fields.length;
    });
  }
}

// M-A6 §2 (coordinator ruling) — identical type, recipient, document, page,
// geometry, required setting and configuration.
function sameField(
  stored: {
    field_type: string;
    signer_id: string | null;
    envelope_document_id: string;
    page_number: number;
    x: number;
    y: number;
    width: number | null;
    height: number | null;
    required: boolean;
    label: string | null;
    group_key: string | null;
    group_rule: string | null;
    min_selected: number | null;
    name_mode: string | null;
    read_only?: boolean;
    sender_filled?: boolean;
  },
  f: SenderFieldInput,
): boolean {
  return stored.field_type === f.field_type
    && stored.signer_id === f.signer_id
    && stored.envelope_document_id === f.envelope_document_id
    && stored.page_number === f.page_number
    && stored.x === f.x
    && stored.y === f.y
    && stored.width === f.width
    && stored.height === f.height
    && stored.required === f.required
    && stored.label === (f.label ?? null)
    && stored.group_key === (f.group_key ?? null)
    && stored.group_rule === (f.group_rule ?? null)
    && stored.min_selected === (f.min_selected ?? null)
    && stored.name_mode === (f.name_mode ?? null)
    // FIELD-PARITY-1 P3 — a passed-through engine field is never sender-filled or read-only.
    && (stored.read_only ?? false) === false
    && (stored.sender_filled ?? false) === false;
}

/** FIELD-PARITY-1 P3 S-5 — the ledger event of the sender's values for sender-filled fields. */
export const SENDER_FIELD_VALUES_SET_EVENT = 'SENDER_FIELD_VALUES_SET';

export type { Db as SenderWorkspaceDb };

// M-A5 §1 / §2 / §4 — the recipient-kind columns a PUT recipients item writes (a
// full replacement: an omitted kind is SIGNER, an omitted binding is cleared).
// Feature-Parity §1.17 / §1.9 — the witness link (by list position) and the access code
// hash. A recipient that cannot carry an access code (in-person, copy) always has none.
function recipientExtraData(r: SenderRecipientInput, ids: readonly string[]): { witness_for_signer_id: string | null; access_code_hash?: string | null; access_code_failed_count?: number; access_code_locked_at?: null } {
  const kind = r.recipient_kind ?? 'SIGNER';
  const witness_for_signer_id = kind === 'WITNESS' && typeof r.witness_for_index === 'number' ? (ids[r.witness_for_index] ?? null) : null;
  const codeAllowed = kind === 'SIGNER' || kind === 'WITNESS';
  if (!codeAllowed) return { witness_for_signer_id, access_code_hash: null, access_code_failed_count: 0, access_code_locked_at: null };
  if (r.access_code_hash === undefined) return { witness_for_signer_id };
  return { witness_for_signer_id, access_code_hash: r.access_code_hash, access_code_failed_count: 0, access_code_locked_at: null };
}

function recipientKindData(r: SenderRecipientInput): { recipient_kind: string; copy_delivery: string | null; bound_user_id: string | null } {
  const kind = r.recipient_kind ?? 'SIGNER';
  return {
    recipient_kind: kind,
    copy_delivery: kind === 'RECEIVES_COPY' ? (r.copy_delivery ?? null) : null,
    bound_user_id: kind === 'RECEIVES_COPY' ? null : (r.bound_user_id ?? null),
  };
}

// SIGN-FREE-PARITY-1 S3 — the email-code column a PUT recipients item writes: omitted keeps
// the stored value; a recipient who does not sign through a link never carries it.
function emailOtpData(r: SenderRecipientInput): { email_otp_required?: boolean } {
  const kind = r.recipient_kind ?? 'SIGNER';
  if (kind !== 'SIGNER' && kind !== 'WITNESS') return { email_otp_required: false };
  return r.email_otp_required === undefined ? {} : { email_otp_required: r.email_otp_required };
}

// Feature-Parity §1.9 — the identity-verification column a PUT recipients item writes:
// omitted keeps the stored method; a copy recipient never carries one (DB CHECK).
function identityVerificationData(r: SenderRecipientInput): { identity_verification_method?: string | null } {
  if (r.recipient_kind === 'RECEIVES_COPY') return { identity_verification_method: null };
  return r.identity_verification_method === undefined ? {} : { identity_verification_method: r.identity_verification_method };
}
