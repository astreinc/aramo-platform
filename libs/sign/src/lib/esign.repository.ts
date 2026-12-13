import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { PrismaService } from './prisma/prisma.service.js';
import { computeEventHash } from './hash-chain.js';
import {
  EnvelopeAlreadyExecutedError,
  EnvelopeCorrectionInProgressError,
  EnvelopeIllegalTransitionError,
  EnvelopeNotFoundError,
  SignerNotFoundError,
} from './domain/errors.js';
import {
  LIVE_SESSION_STATUSES,
  isTerminalEnvelopeStatus,
  predecessorsOf,
} from './domain/envelope-lifecycle.js';
import { EnvelopeRevisionMismatchError } from './domain/envelope-contract-errors.js';
import { type EnvelopeDocumentSourceMode } from './ports/document-source-provider.port.js';
import { recordNotificationFact } from './notifications/notification-outbox.js';
import { currentIntegrationActor } from './integration-actor.js';
import { writeProgressEvent } from './public-events.js';

// DOC-3 boundary 1-2 — E-Sign persistence + append-only hash-chained event
// ledger. ATS-neutral: Documents referenced by opaque UUID only. Any Prisma tx
// client works for the transactional helpers.

type Tx = Pick<PrismaService, 'signatureEnvelope' | 'signer' | 'signatureField' | 'signatureEvent' | 'envelopeDocument' | 'signingSession' | 'signerDisclosureAcceptance' | 'outboxEvent' | 'idempotencyKey'>;

// ES-1 — an interactive-transaction client that can also take a row lock.
export type LockingTx = Tx & Pick<PrismaService, '$queryRaw'>;

export interface TransitionEnvelopeInput {
  tenant_id: string;
  envelope_id: string;
  to: string;
  event_type: string;
  actor_type: string;
  actor_ref?: string;
  timestampField?: 'sent_at' | 'completed_at' | 'declined_at' | 'voided_at';
  payload?: unknown;
}

export interface CreateEnvelopeInput {
  tenant_id: string;
  subject: string;
  execution_mode: string;
  created_by: string;
  // Sign Unified Product S-1 — provenance. Omitted ⇒ the column defaults
  // ('aramo-sign', no installation, USER).
  source_application?: string;
  installation_id?: string | null;
  origin_actor_kind?: 'USER' | 'APPLICATION';
  // Multi-Signer §4 — PARALLEL (default) | SEQUENTIAL.
  routing_mode?: 'PARALLEL' | 'SEQUENTIAL';
  // Amendment M-A6 §3.6 — template provenance (from-template only; both or neither).
  template_ref?: string;
  template_version_ref?: string;
  // Aramo Sign Mobile M-A12 W1-A — SELF: the caller signs alone (omitted ⇒ STANDARD).
  envelope_mode?: 'STANDARD' | 'SELF';
}

// PX-V1 F1 — CORE_REF (legacy ATS: document_ref/document_revision_ref) OR OWNED
// (standalone: source_object_key + content_type/byte_size). source_mode defaults
// to CORE_REF so every existing caller is unchanged.
export interface AddDocumentInput {
  tenant_id: string;
  envelope_id: string;
  source_mode?: EnvelopeDocumentSourceMode;
  document_ref?: string | null;
  document_revision_ref?: string | null;
  source_object_key?: string | null;
  content_type?: string | null;
  byte_size?: number | null;
  title: string;
  source_sha256: string;
  ordinal: number;
}

export interface AddSignerInput {
  tenant_id: string;
  envelope_id: string;
  email: string;
  name: string;
  signing_order: number;
  signer_role?: string;
}

export interface AddFieldInput {
  tenant_id: string;
  envelope_document_id: string;
  signer_id?: string;
  field_type: string;
  page_number: number;
  x: number;
  y: number;
  width?: number;
  height?: number;
  required?: boolean;
}

export interface AppendEventInput {
  tenant_id: string;
  envelope_id: string;
  signer_id?: string;
  event_type: string;
  actor_type: string; // SIGNER|SYSTEM|SERVICE
  actor_ref?: string;
  payload?: unknown;
  ip_address?: string;
  user_agent?: string;
}

@Injectable()
export class EsignRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ── Append-only hash-chained event (R20/§256). Reads the current terminal
  // event for the envelope and chains from it. Call once per operation. ──
  async appendEvent(tx: Tx, input: AppendEventInput): Promise<string> {
    const prev = await tx.signatureEvent.findFirst({
      where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id },
      orderBy: [{ occurred_at: 'desc' }, { id: 'desc' }],
      select: { event_hash: true },
    });
    const occurredAt = new Date();
    const previousHash = prev?.event_hash ?? null;
    // Public API Phase 1 (R-6) — an action made through the Sign API records who it came through.
    const integration = currentIntegrationActor();
    const actorType = integration?.mode === 'APPLICATION' && input.actor_type === 'SERVICE' ? 'APPLICATION' : input.actor_type;
    const stamp = integration === undefined ? {} : { via: integration.via, application_id: integration.application_id, installation_id: integration.installation_id };
    const eventHash = computeEventHash(previousHash, {
      envelope_id: input.envelope_id,
      event_type: input.event_type,
      actor_type: actorType,
      actor_ref: input.actor_ref ?? null,
      payload: input.payload ?? null,
      occurred_at: occurredAt.toISOString(),
      ...stamp,
    });
    const id = randomUUID();
    await tx.signatureEvent.create({
      data: {
        id,
        tenant_id: input.tenant_id,
        envelope_id: input.envelope_id,
        signer_id: input.signer_id ?? null,
        event_type: input.event_type,
        actor_type: actorType,
        actor_ref: input.actor_ref ?? null,
        ...stamp,
        payload: (input.payload ?? undefined) as never,
        previous_event_hash: previousHash,
        event_hash: eventHash,
        occurred_at: occurredAt,
        ip_address: input.ip_address ?? null,
        user_agent: input.user_agent ?? null,
      },
    });
    // Sign Mobile M-A3 §1 — a notifiable fact also lands in the notification outbox,
    // in THIS transaction (refs only; the fan-out worker never replays the ledger).
    await recordNotificationFact(tx, input);
    return eventHash;
  }

  // Public API Phase 1 (R-3) — the envelopes one integration may list: those it created (this
  // installation, or — before installations existed — its application key with no installation),
  // optionally only the caller's own; newest change first, keyset-paginated on (updated_at, id).
  async listForIntegration(input: {
    tenant_id: string;
    installation_id: string;
    application_key: string;
    created_by?: string;
    statuses?: readonly string[];
    updated_since?: Date;
    after?: { updated_at: Date; id: string };
    limit: number;
  }) {
    return this.prisma.signatureEnvelope.findMany({
      where: {
        tenant_id: input.tenant_id,
        deleted_at: null,
        AND: [
          { OR: [{ installation_id: input.installation_id }, { installation_id: null, source_application: input.application_key }] },
          ...(input.after !== undefined ? [{ OR: [{ updated_at: { lt: input.after.updated_at } }, { updated_at: input.after.updated_at, id: { lt: input.after.id } }] }] : []),
        ],
        ...(input.created_by !== undefined ? { created_by: input.created_by } : {}),
        ...(input.statuses !== undefined && input.statuses.length > 0 ? { status: { in: [...input.statuses] } } : {}),
        ...(input.updated_since !== undefined ? { updated_at: { gte: input.updated_since } } : {}),
      },
      orderBy: [{ updated_at: 'desc' }, { id: 'desc' }],
      take: input.limit,
      select: { id: true, subject: true, status: true, created_by: true, created_at: true, updated_at: true, sent_at: true, completed_at: true },
    });
  }

  async createEnvelope(input: CreateEnvelopeInput) {
    const id = randomUUID();
    return this.prisma.$transaction(async (tx) => {
      const env = await tx.signatureEnvelope.create({
        data: {
          id,
          tenant_id: input.tenant_id,
          subject: input.subject,
          status: 'DRAFT',
          execution_mode: input.execution_mode,
          created_by: input.created_by,
          ...(input.source_application !== undefined ? { source_application: input.source_application } : {}),
          ...(input.installation_id !== undefined && input.installation_id !== null ? { installation_id: input.installation_id } : {}),
          ...(input.origin_actor_kind !== undefined ? { origin_actor_kind: input.origin_actor_kind } : {}),
          ...(input.routing_mode !== undefined ? { routing_mode: input.routing_mode } : {}),
          ...(input.envelope_mode === 'SELF' ? { envelope_mode: 'SELF' } : {}),
          ...(input.template_ref !== undefined && input.template_version_ref !== undefined
            ? { template_ref: input.template_ref, template_version_ref: input.template_version_ref }
            : {}),
        },
      });
      await this.appendEvent(tx, {
        tenant_id: input.tenant_id,
        envelope_id: id,
        event_type: 'ENVELOPE_CREATED',
        actor_type: 'SERVICE',
        actor_ref: input.created_by,
        // M-A12 — a SELF envelope says so in its creation event (STANDARD payloads unchanged).
        payload: { execution_mode: input.execution_mode, ...(input.envelope_mode === 'SELF' ? { envelope_mode: 'SELF' } : {}) },
      });
      return env;
    });
  }

  async getEnvelope(tenant_id: string, id: string) {
    const env = await this.prisma.signatureEnvelope.findFirst({ where: { tenant_id, id } });
    if (env === null) throw new EnvelopeNotFoundError(id);
    return env;
  }

  async getEnvelopeFull(tenant_id: string, id: string) {
    const env = await this.prisma.signatureEnvelope.findFirst({
      where: { tenant_id, id },
      include: {
        documents: { orderBy: { ordinal: 'asc' }, include: { fields: true } },
        signers: { orderBy: { signing_order: 'asc' } },
      },
    });
    if (env === null) throw new EnvelopeNotFoundError(id);
    return env;
  }

  async addDocument(input: AddDocumentInput) {
    await this.getEnvelope(input.tenant_id, input.envelope_id);
    return this.prisma.envelopeDocument.create({ data: { id: randomUUID(), ...input } });
  }

  async addSigner(input: AddSignerInput) {
    await this.getEnvelope(input.tenant_id, input.envelope_id);
    return this.prisma.signer.create({
      data: {
        id: randomUUID(),
        tenant_id: input.tenant_id,
        envelope_id: input.envelope_id,
        email: input.email,
        name: input.name,
        signing_order: input.signing_order,
        signer_role: input.signer_role ?? null,
        status: 'PENDING',
      },
    });
  }

  async getSigner(tenant_id: string, id: string) {
    const s = await this.prisma.signer.findFirst({ where: { tenant_id, id } });
    if (s === null) throw new SignerNotFoundError(id);
    return s;
  }

  async addField(input: AddFieldInput) {
    return this.prisma.signatureField.create({
      data: {
        id: randomUUID(),
        tenant_id: input.tenant_id,
        envelope_document_id: input.envelope_document_id,
        signer_id: input.signer_id ?? null,
        field_type: input.field_type,
        page_number: input.page_number,
        x: input.x,
        y: input.y,
        width: input.width ?? null,
        height: input.height ?? null,
        required: input.required ?? true,
      },
    });
  }

  async listSignerRequiredFields(tenant_id: string, signer_id: string) {
    return this.prisma.signatureField.findMany({ where: { tenant_id, signer_id, required: true } });
  }

  // ES-1 — transactional envelope status change + single hash-chained event.
  // The status write is a COMPARE-AND-SET against the lifecycle predecessors of
  // `to`: `UPDATE … WHERE status IN (predecessors)` takes the row lock and
  // re-checks the predicate atomically, so of two racing transitions exactly one
  // matches and the other fails with EnvelopeIllegalTransitionError (its
  // transaction rolls back). Entering a terminal state revokes every live signing
  // session of the envelope in the SAME transaction.
  async transitionEnvelope(input: TransitionEnvelopeInput) {
    return this.prisma.$transaction((tx) => this.transitionEnvelopeIn(tx, input));
  }

  async transitionEnvelopeIn(tx: Tx, input: TransitionEnvelopeInput) {
    const now = new Date();
    const data: Record<string, unknown> = { status: input.to };
    if (input.timestampField) data[input.timestampField] = now;
    const won = await tx.signatureEnvelope.updateMany({
      where: { id: input.envelope_id, tenant_id: input.tenant_id, status: { in: predecessorsOf(input.to) } },
      data,
    });
    if (won.count !== 1) {
      const current = await tx.signatureEnvelope.findFirst({
        where: { id: input.envelope_id, tenant_id: input.tenant_id },
        select: { status: true },
      });
      if (current === null) throw new EnvelopeNotFoundError(input.envelope_id);
      throw new EnvelopeIllegalTransitionError(current.status, input.to);
    }
    if (isTerminalEnvelopeStatus(input.to)) {
      await tx.signingSession.updateMany({
        where: { tenant_id: input.tenant_id, envelope_id: input.envelope_id, status: { in: [...LIVE_SESSION_STATUSES] } },
        data: { status: 'REVOKED', revoked_at: now },
      });
    }
    await this.appendEvent(tx, {
      tenant_id: input.tenant_id,
      envelope_id: input.envelope_id,
      event_type: input.event_type,
      actor_type: input.actor_type,
      actor_ref: input.actor_ref,
      payload: input.payload,
    });
    // Pipeline & RTR Recon Remediation Directive v1.0 §2 R2 (DEF-12) — a declined / voided / expired
    // envelope is PUBLISHED to its consuming application through the SAME transactional outbox as
    // the executed event (refs only, no bytes / PII), in THIS transaction: the state change and its
    // event commit together. Previously only execution was published, so the ATS never learned an
    // RTR was declined or expired.
    // Public API Phase 1 (R-4) — sending is published too (same outbox, same transaction).
    if (input.to === 'SENT') await writeProgressEvent(tx, { tenant_id: input.tenant_id, envelope_id: input.envelope_id, event_type: 'sign.envelope.sent.v1' });
    const terminalEventType = TERMINAL_OUTBOX_EVENT_TYPES[input.to];
    if (terminalEventType !== undefined) {
      await tx.outboxEvent.create({
        data: {
          id: randomUUID(),
          tenant_id: input.tenant_id,
          event_type: terminalEventType,
          event_payload: {
            envelope_id: input.envelope_id,
            correlation_id: randomUUID(),
            artifact_refs: { executed_document_ids: [], has_certificate: false },
          },
        },
      });
    }
    return tx.signatureEnvelope.findFirstOrThrow({ where: { id: input.envelope_id, tenant_id: input.tenant_id } });
  }

  // ES-1 — take the envelope row lock (SELECT … FOR UPDATE) for the rest of the
  // transaction and return the status read UNDER that lock. Every signer-side
  // mutation and every status change locks the same row, so they serialize per
  // envelope: a signer action can never interleave with void / decline / expiry
  // / completion, and the hash-chained events it appends stay linear.
  async lockEnvelope(tx: LockingTx, tenant_id: string, envelope_id: string): Promise<string> {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM "sign"."SignatureEnvelope"
      WHERE id = ${envelope_id}::uuid AND tenant_id = ${tenant_id}::uuid
      FOR UPDATE`;
    const row = rows[0];
    if (row === undefined) throw new EnvelopeNotFoundError(envelope_id);
    return row.status;
  }

  // Sign Mobile M-A3 §6 — take the envelope row lock and, when the caller sent a
  // precondition, compare it with the revision read UNDER that lock. Two writers
  // holding the same revision serialize here: the first commits and raises the
  // revision (DB trigger), the second then reads the new value and is refused.
  async lockEnvelopeRevision(tx: LockingTx, tenant_id: string, envelope_id: string, expected_revision?: number): Promise<{ status: string; revision: number }> {
    const rows = await tx.$queryRaw<{ status: string; revision: number }[]>`
      SELECT status, revision FROM "sign"."SignatureEnvelope"
      WHERE id = ${envelope_id}::uuid AND tenant_id = ${tenant_id}::uuid
      FOR UPDATE`;
    const row = rows[0];
    if (row === undefined) throw new EnvelopeNotFoundError(envelope_id);
    if (expected_revision !== undefined && row.revision !== expected_revision) {
      throw new EnvelopeRevisionMismatchError(envelope_id, row.revision, expected_revision);
    }
    return row;
  }

  // Sign Mobile M-A3 §6 — the envelope revision as this transaction sees it (after
  // its own writes, so a caller can return the new ETag).
  async revisionIn(tx: Pick<PrismaService, '$queryRaw'>, envelope_id: string): Promise<number> {
    const rows = await tx.$queryRaw<{ revision: number }[]>`SELECT revision FROM "sign"."SignatureEnvelope" WHERE id = ${envelope_id}::uuid`;
    const row = rows[0];
    if (row === undefined) throw new EnvelopeNotFoundError(envelope_id);
    return row.revision;
  }

  // SIGN-CORRECT-1 A2 (LOCKED 2026-12-10) — refuse a signer action while the sender is correcting
  // the envelope. Called with the envelope row lock held, so a pause that starts (it takes the
  // same lock) and a signer action never interleave. A pause past its expires_at is no pause.
  async assertNotPaused(tx: LockingTx, tenant_id: string, envelope_id: string, now: Date = new Date()): Promise<void> {
    const rows = await tx.$queryRaw<{ expires_at: Date }[]>`
      SELECT expires_at FROM "sign"."SignEnvelopeCorrectionPause"
      WHERE envelope_id = ${envelope_id}::uuid AND tenant_id = ${tenant_id}::uuid AND expires_at > ${now}`;
    const row = rows[0];
    if (row !== undefined) throw new EnvelopeCorrectionInProgressError(envelope_id, row.expires_at);
  }

  // ES-1 — lock the envelope and require that a signer may still act on it.
  // Terminal → EnvelopeAlreadyExecutedError(status); any other non-signable
  // status (DRAFT) → EnvelopeIllegalTransitionError.
  async lockSignableEnvelope(tx: LockingTx, tenant_id: string, envelope_id: string): Promise<'SENT' | 'IN_PROGRESS'> {
    const status = await this.lockEnvelope(tx, tenant_id, envelope_id);
    if (status === 'SENT' || status === 'IN_PROGRESS') {
      await this.assertNotPaused(tx, tenant_id, envelope_id);
      return status;
    }
    if (isTerminalEnvelopeStatus(status)) throw new EnvelopeAlreadyExecutedError(envelope_id, status);
    throw new EnvelopeIllegalTransitionError(status, 'SIGN');
  }

  async listEvents(tenant_id: string, envelope_id: string) {
    await this.getEnvelope(tenant_id, envelope_id);
    return this.prisma.signatureEvent.findMany({
      where: { tenant_id, envelope_id },
      orderBy: [{ occurred_at: 'asc' }, { id: 'asc' }],
    });
  }

  async terminalEventHash(tenant_id: string, envelope_id: string): Promise<string | null> {
    const last = await this.prisma.signatureEvent.findFirst({
      where: { tenant_id, envelope_id },
      orderBy: [{ occurred_at: 'desc' }, { id: 'desc' }],
      select: { event_hash: true },
    });
    return last?.event_hash ?? null;
  }

  // DOC-4 (R-4-7) — executed artifacts for the write-back pull. Each executed
  // document is joined to its EnvelopeDocument for the Documents refs.
  //
  // M-A13 R-1b — where an executed document has an append-only corrected reissue, the
  // corrected copy is the one served (same shape); the original row is kept unchanged.
  async listExecutedDocuments(tenant_id: string, envelope_id: string) {
    const rows = await this.prisma.executedDocument.findMany({ where: { tenant_id, envelope_id } });
    const reissues = await this.prisma.executedDocumentReissue.findMany({ where: { tenant_id, envelope_id } });
    const reissued = new Map(reissues.map((r) => [r.original_executed_document_id, r]));
    const docs = await this.prisma.envelopeDocument.findMany({ where: { envelope_id } });
    const byId = new Map(docs.map((d) => [d.id, d]));
    return rows.map((r) => {
      const served = reissued.get(r.id) ?? r;
      return {
        envelope_document_id: r.envelope_document_id,
        document_ref: byId.get(r.envelope_document_id)?.document_ref ?? null,
        document_revision_ref: byId.get(r.envelope_document_id)?.document_revision_ref ?? null,
        executed_sha256: served.executed_sha256,
        byte_size: served.byte_size,
        executed_bytes: served.executed_bytes,
      };
    });
  }

  // M-A13 R-1b — the reissued certificate (noting the correction) is served when one exists.
  async getExecutionCertificate(tenant_id: string, envelope_id: string) {
    const original = await this.prisma.executionCertificate.findFirst({ where: { tenant_id, envelope_id } });
    if (original === null) return null;
    const reissue = await this.prisma.executionCertificateReissue.findFirst({ where: { tenant_id, envelope_id, original_certificate_id: original.id } });
    if (reissue === null) return original;
    return {
      ...original,
      certificate_sha256: reissue.certificate_sha256,
      byte_size: reissue.byte_size,
      certificate_bytes: reissue.certificate_bytes,
      purged_at: reissue.purged_at ?? original.purged_at,
    };
  }

  // COMM-RECRUITER-W1 (W1-C1) — reverse-resolve the NON-TERMINAL envelope(s) for a
  // document revision. E-Sign owns envelope identity; this is the sole seam
  // Documents/RTR use to find an envelope from (tenant, document_ref,
  // document_revision_ref). Tenant-scoped; exact refs; terminal envelopes
  // (COMPLETED/DECLINED/VOIDED/EXPIRED) are excluded so historical envelopes may
  // coexist without ambiguity. Deterministic order (created_at, id) — the SERVICE
  // enforces the 0/1/>1 rule (it never picks "latest").
  async findNonTerminalEnvelopesByDocument(
    tenant_id: string,
    document_ref: string,
    document_revision_ref: string,
  ): Promise<{ id: string; status: string }[]> {
    const rows = await this.prisma.signatureEnvelope.findMany({
      where: {
        tenant_id,
        status: { in: ['DRAFT', 'SENT', 'IN_PROGRESS'] },
        documents: { some: { tenant_id, document_ref, document_revision_ref } },
      },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: { id: true, status: true },
    });
    return rows.map((r) => ({ id: r.id, status: r.status }));
  }

  // COMM-RECRUITER-W1 (W1-C2) — record a notification delivery attempt (the first
  // code path to write NotificationDelivery). status=SENT|FAILED|PENDING;
  // last_error is set on FAILED. One row per dispatch attempt.
  async recordNotificationDelivery(input: {
    tenant_id: string;
    envelope_id: string;
    signer_id?: string | null;
    notification_kind: string;
    status: string;
    last_error?: string | null;
  }): Promise<void> {
    await this.prisma.notificationDelivery.create({
      data: {
        id: randomUUID(),
        tenant_id: input.tenant_id,
        envelope_id: input.envelope_id,
        signer_id: input.signer_id ?? null,
        notification_kind: input.notification_kind,
        status: input.status,
        attempts: 1,
        last_error: input.last_error ?? null,
        sent_at: input.status === 'SENT' ? new Date() : null,
      },
    });
  }
}

// R2 (DEF-12) — the terminal envelope statuses published to consumers (besides execution).
const TERMINAL_OUTBOX_EVENT_TYPES: Readonly<Record<string, string>> = {
  DECLINED: 'sign.envelope.declined.v1',
  VOIDED: 'sign.envelope.voided.v1',
  EXPIRED: 'sign.envelope.expired.v1',
};
