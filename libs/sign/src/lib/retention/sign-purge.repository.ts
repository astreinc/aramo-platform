import { createHash, randomUUID } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { PURGE_ELIGIBLE_STATUSES, isPartyDeletable, isPurgeEligible, isPurgeExecuted, isPurgeQueued } from '@aramo/sign-client';

import { EsignRepository } from '../esign.repository.js';
import { computeEventHash } from '../hash-chain.js';
import { OutboxService } from '../outbox.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SIGN_ORG_FACTS_PORT, type SignOrgFactsPort } from '../ports/sign-org-facts.port.js';
import {
  SIGN_ENVELOPE_PURGE_EVENT_TYPE,
  type EsignPurgeReason,
  type EsignPurgeState,
} from '../ports/event-publisher.port.js';

// Aramo-Sign-Retention-and-Purge-DocuSign-Parity-Directive-v0_1-LOCKED (ebd41d99) — the
// database side of DocuSign-parity retention and purge (W1, W3, W4, W5, W6).
//
//   Setting   one row per tenant: retention_days NULL = keep forever (R-3), else 1..9999
//             days after the envelope reached COMPLETED / DECLINED / VOIDED (R-4, R-5),
//             and the purge level the retention purge applies. Every change is appended
//             to SignTenantRetentionPolicyEvent (actor, old, new).
//   Queue     an eligible envelope is QUEUED with purge_due_at = now + 14 days (R-7);
//             DEQUEUED cancels it before it executes. A retention run never re-queues an
//             envelope an administrator dequeued.
//   Execute   one transaction, under the envelope row lock, only while the purge is QUEUED
//             and due and the tenant is not under Aramo legal hold (R-12): artifact bytes to
//             NULL (rows, hashes and custody records stay), page cache removed, metadata and
//             personal data cleared per level, ledger events redacted per LD-2, then one
//             ENVELOPE_PURGED ledger event and the envelope marked EXECUTED (final).
//             The S3 objects are removed by the caller BEFORE this transaction.
//   Delete    the DocuSign "Deleted" folder: hidden for one party only (W5, LD-5).
//
// Every state change appends a ledger event and enqueues sign.envelope.purge.v1 in the same
// transaction. The database guards (migration 20261101100000) admit the purge writes only
// inside the due window, so a bug here cannot purge early.

export type PurgeLevel = 'DOCUMENTS' | 'DOCUMENTS_AND_METADATA' | 'DOCUMENTS_AND_METADATA_AND_REDACT';
export const PURGE_LEVELS: readonly PurgeLevel[] = ['DOCUMENTS', 'DOCUMENTS_AND_METADATA', 'DOCUMENTS_AND_METADATA_AND_REDACT'];
// C3 (D-1) — the eligible set and every in-lock state check are @aramo/sign-client's locked
// rules (the C1 actions predicates call the same functions).
export { PURGE_ELIGIBLE_STATUSES } from '@aramo/sign-client';
export const PURGE_QUEUE_DAYS = 14;
export const RETENTION_DAYS_MIN = 1;
export const RETENTION_DAYS_MAX = 9999;
export const PURGED_TEXT = '[purged]';
export const REDACTED_TEXT = '[redacted]';
export const REDACTED_PAYLOAD_VALUE = '[REDACTED]';
// Ledger payload keys that can carry personal data (LD-2). Every other key is an id,
// hash, size, version or enum and is kept.
// Feature-Parity §1.7–§1.9 — 'phone' (a masked number on the messaging and one-time-code events).
export const PII_PAYLOAD_KEYS: readonly string[] = ['title', 'reason', 'name', 'email', 'attested_name', 'subject', 'message', 'decline_reason', 'phone'];

export const PURGE_QUEUED_EVENT = 'ENVELOPE_PURGE_QUEUED';
export const PURGE_DEQUEUED_EVENT = 'ENVELOPE_PURGE_DEQUEUED';
export const PURGED_EVENT = 'ENVELOPE_PURGED';
export const PARTY_DELETED_EVENT = 'ENVELOPE_DELETED_BY_PARTY';
export const PARTY_RESTORED_EVENT = 'ENVELOPE_RESTORED_BY_PARTY';

const DAY_MS = 86_400_000;
const LEVEL_RANK: Record<PurgeLevel, number> = { DOCUMENTS: 1, DOCUMENTS_AND_METADATA: 2, DOCUMENTS_AND_METADATA_AND_REDACT: 3 };
// D-7(b) R-6 / S5 — the Aramo legal hold (R-12) comes from org-service: the hold set (tenants/legal-holds,
// SignOrgFactsPort) is read once per selection and passed as the uuid[] parameter $n; one tenant's hold is
// tenants/by-id legal_hold, re-read inside the execute transaction under the envelope row lock as before
// (the identity row was never locked: a plain READ COMMITTED read of its latest committed state — what
// org-service answers). A failed read raises (fail closed): nothing is queued or executed on an unknown hold.
const NOT_HELD = (alias: string, n: number) => `NOT (${alias}.tenant_id = ANY($${n}::uuid[]))`;

export function isPurgeLevel(v: unknown): v is PurgeLevel {
  return typeof v === 'string' && (PURGE_LEVELS as readonly string[]).includes(v);
}

/** DocuSign purgeState string for a queued level, a dequeue, or an execution. */
export function purgeStateFor(state: 'QUEUED' | 'DEQUEUED' | 'EXECUTED', level: PurgeLevel): EsignPurgeState {
  if (state === 'DEQUEUED') return 'documents_dequeued';
  if (state === 'EXECUTED') return 'executed';
  if (level === 'DOCUMENTS') return 'documents_queued';
  if (level === 'DOCUMENTS_AND_METADATA') return 'documents_and_metadata_queued';
  return 'documents_and_metadata_and_redact_queued';
}

export interface RetentionPolicy {
  tenant_id: string;
  retention_days: number | null;
  purge_level: PurgeLevel;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface EnvelopePurgeStatus {
  state: 'QUEUED' | 'DEQUEUED' | 'EXECUTED';
  level: PurgeLevel;
  reason: EsignPurgeReason;
  queued_at: Date;
  due_at: Date;
  waiting_until: Date | null;
  executed_at: Date | null;
}

export type QueueOutcome = 'queued' | 'upgraded' | 'already_queued' | 'not_eligible' | 'executed' | 'dequeued_by_admin';

export interface DueEnvelope {
  tenant_id: string;
  envelope_id: string;
  level: PurgeLevel;
  reason: EsignPurgeReason;
}

export interface PurgeObjectsReport {
  deleted: number;
  locked: Array<{ key: string; retain_until: Date }>;
}

export type ExecuteOutcome =
  | { status: 'executed'; level: PurgeLevel; documents: number; certificates: number; events_redacted: number }
  | { status: 'held' } // tenant under Aramo legal hold (R-12): stays queued
  | { status: 'not_due' }; // dequeued, already executed, or not yet due

interface EnvelopeRow {
  id: string;
  tenant_id: string;
  status: string;
  deleted_at: Date | null;
  purge_state: string | null;
  purge_level: string | null;
  purge_reason: string | null;
  purge_queued_at: Date | null;
  purge_due_at: Date | null;
  purge_waiting_until: Date | null;
  purge_executed_at: Date | null;
}

type Tx = Parameters<Parameters<PrismaService['$transaction']>[0]>[0];

@Injectable()
export class SignPurgeRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: EsignRepository,
    private readonly outbox: OutboxService,
    @Inject(SIGN_ORG_FACTS_PORT) private readonly org: SignOrgFactsPort,
  ) {}

  // ── W1: the tenant setting ────────────────────────────────────────────────

  async getPolicy(tenant_id: string): Promise<RetentionPolicy> {
    const row = await this.prisma.signTenantRetentionPolicy.findUnique({ where: { tenant_id } });
    if (row === null) return { tenant_id, retention_days: null, purge_level: 'DOCUMENTS', updated_at: null, updated_by: null };
    return { tenant_id, retention_days: row.retention_days, purge_level: isPurgeLevel(row.purge_level) ? row.purge_level : 'DOCUMENTS', updated_at: row.updated_at, updated_by: row.updated_by };
  }

  /** Upserts the setting and appends the change (actor, old, new) in one transaction. */
  async setPolicy(tenant_id: string, input: { retention_days: number | null; purge_level: PurgeLevel }, actor_user_id: string): Promise<RetentionPolicy> {
    if (input.retention_days !== null && (!Number.isInteger(input.retention_days) || input.retention_days < RETENTION_DAYS_MIN || input.retention_days > RETENTION_DAYS_MAX)) {
      throw new RangeError(`retention_days must be null or an integer ${RETENTION_DAYS_MIN}..${RETENTION_DAYS_MAX}`);
    }
    if (!isPurgeLevel(input.purge_level)) throw new RangeError('unknown purge_level');
    return this.prisma.$transaction(async (tx) => {
      const old = await tx.signTenantRetentionPolicy.findUnique({ where: { tenant_id } });
      const now = new Date();
      const row = await tx.signTenantRetentionPolicy.upsert({
        where: { tenant_id },
        create: { tenant_id, retention_days: input.retention_days, purge_level: input.purge_level, updated_by: actor_user_id, updated_at: now },
        update: { retention_days: input.retention_days, purge_level: input.purge_level, updated_by: actor_user_id, updated_at: now },
      });
      await tx.signTenantRetentionPolicyEvent.create({
        data: {
          id: randomUUID(),
          tenant_id,
          actor_user_id,
          old_retention_days: old?.retention_days ?? null,
          new_retention_days: input.retention_days,
          old_purge_level: old?.purge_level ?? null,
          new_purge_level: input.purge_level,
          changed_at: now,
        },
      });
      return { tenant_id, retention_days: row.retention_days, purge_level: input.purge_level, updated_at: row.updated_at, updated_by: row.updated_by };
    });
  }

  // ── Status ────────────────────────────────────────────────────────────────

  async status(tenant_id: string, envelope_id: string): Promise<EnvelopePurgeStatus | null> {
    const e = await this.prisma.signatureEnvelope.findFirst({ where: { id: envelope_id, tenant_id }, select: PURGE_SELECT });
    return e === null ? null : toStatus(e as unknown as EnvelopeRow);
  }

  // ── W4: queue / dequeue ───────────────────────────────────────────────────

  /**
   * Queues one envelope for purge (R-7: 14-day queue). A higher level upgrades an
   * envelope already queued; an executed purge is final; only a non-retention request
   * re-queues an envelope an administrator dequeued.
   */
  async queue(
    tenant_id: string,
    envelope_id: string,
    input: { level: PurgeLevel; reason: EsignPurgeReason; actor_user_id?: string | null; now?: Date },
  ): Promise<QueueOutcome> {
    const now = input.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      await this.repo.lockEnvelope(tx as never, tenant_id, envelope_id);
      const e = await this.envelopeRow(tx, tenant_id, envelope_id);
      if (e === null || !isPurgeEligible(e.status) || e.deleted_at !== null) return 'not_eligible';
      if (isPurgeExecuted(e.purge_state)) return 'executed';
      if (e.purge_state === 'DEQUEUED' && input.reason === 'retention') return 'dequeued_by_admin';
      if (isPurgeQueued(e.purge_state)) {
        const current = e.purge_level as PurgeLevel;
        if (LEVEL_RANK[input.level] <= LEVEL_RANK[current]) return 'already_queued';
        await tx.signatureEnvelope.update({ where: { id: envelope_id }, data: { purge_level: input.level } });
        await this.recordTransition(tx, tenant_id, envelope_id, PURGE_QUEUED_EVENT, 'QUEUED', input.level, (e.purge_reason as EsignPurgeReason) ?? input.reason, e.purge_due_at, input.actor_user_id ?? null, { upgraded_from: current });
        return 'upgraded';
      }
      const due = new Date(now.getTime() + PURGE_QUEUE_DAYS * DAY_MS);
      await tx.signatureEnvelope.update({
        where: { id: envelope_id },
        data: {
          purge_state: 'QUEUED',
          purge_level: input.level,
          purge_reason: input.reason,
          purge_requested_by: input.actor_user_id ?? null,
          purge_queued_at: now,
          purge_due_at: due,
          purge_waiting_until: null,
        },
      });
      await this.recordTransition(tx, tenant_id, envelope_id, PURGE_QUEUED_EVENT, 'QUEUED', input.level, input.reason, due, input.actor_user_id ?? null);
      return 'queued';
    });
  }

  /** Cancels a queued purge before it executes (DocuSign documents_dequeued). */
  async dequeue(tenant_id: string, envelope_id: string, actor_user_id: string): Promise<'dequeued' | 'not_queued'> {
    return this.prisma.$transaction(async (tx) => {
      await this.repo.lockEnvelope(tx as never, tenant_id, envelope_id);
      const e = await this.envelopeRow(tx, tenant_id, envelope_id);
      if (e === null || !isPurgeQueued(e.purge_state)) return 'not_queued';
      await tx.signatureEnvelope.update({ where: { id: envelope_id }, data: { purge_state: 'DEQUEUED', purge_waiting_until: null } });
      await this.recordTransition(tx, tenant_id, envelope_id, PURGE_DEQUEUED_EVENT, 'DEQUEUED', e.purge_level as PurgeLevel, e.purge_reason as EsignPurgeReason, null, actor_user_id);
      return 'dequeued';
    });
  }

  // ── W4: selection (bounded batches, oldest first) ─────────────────────────

  /** Terminal envelopes past their tenant's retention period, not yet queued, not held. */
  async retentionDue(now: Date, limit: number): Promise<Array<{ tenant_id: string; envelope_id: string; level: PurgeLevel }>> {
    const rows = await this.prisma.$queryRawUnsafe<Array<{ tenant_id: string; envelope_id: string; level: string }>>(
      `SELECT e.tenant_id::text AS tenant_id, e.id::text AS envelope_id, p.purge_level AS level
         FROM "sign"."SignatureEnvelope" e
         JOIN "sign"."SignTenantRetentionPolicy" p ON p.tenant_id = e.tenant_id
        WHERE p.retention_days IS NOT NULL
          AND e.status IN ('COMPLETED', 'DECLINED', 'VOIDED')
          AND e.purge_state IS NULL
          AND e.deleted_at IS NULL
          AND COALESCE(e.completed_at, e.declined_at, e.voided_at) + make_interval(days => p.retention_days) <= $1
          AND ${NOT_HELD('e', 3)}
        ORDER BY COALESCE(e.completed_at, e.declined_at, e.voided_at) ASC
        LIMIT $2`,
      now,
      limit,
      await this.org.tenantsUnderLegalHold(),
    );
    return rows.map((r) => ({ ...r, level: isPurgeLevel(r.level) ? r.level : 'DOCUMENTS' }));
  }

  /**
   * Terminal envelopes every party has deleted (R-10): the sending tenant's SENDER row is
   * active and every active recipient binding's user has an active RECIPIENT row.
   */
  async allPartiesDeletedDue(limit: number): Promise<Array<{ tenant_id: string; envelope_id: string }>> {
    return this.prisma.$queryRawUnsafe<Array<{ tenant_id: string; envelope_id: string }>>(
      `SELECT e.tenant_id::text AS tenant_id, e.id::text AS envelope_id
         FROM "sign"."SignatureEnvelope" e
        WHERE e.status IN ('COMPLETED', 'DECLINED', 'VOIDED')
          AND e.purge_state IS NULL
          AND e.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM "sign"."SignEnvelopePartyDeletion" d
                       WHERE d.envelope_id = e.id AND d.party_kind = 'SENDER' AND d.party_key = e.tenant_id AND d.restored_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM "sign"."SignRecipientBinding" b
                           WHERE b.envelope_id = e.id AND b.revoked_at IS NULL
                             AND NOT EXISTS (SELECT 1 FROM "sign"."SignEnvelopePartyDeletion" d
                                              WHERE d.envelope_id = e.id AND d.party_kind = 'RECIPIENT' AND d.party_key = b.user_id AND d.restored_at IS NULL))
          AND ${NOT_HELD('e', 2)}
        ORDER BY e.updated_at ASC
        LIMIT $1`,
      limit,
      await this.org.tenantsUnderLegalHold(),
    );
  }

  /** Queued purges that are due, not waiting on an Object Lock, for tenants not held. */
  async dueForExecution(now: Date, limit: number): Promise<DueEnvelope[]> {
    const rows = await this.prisma.$queryRawUnsafe<Array<{ tenant_id: string; envelope_id: string; level: string; reason: string }>>(
      `SELECT e.tenant_id::text AS tenant_id, e.id::text AS envelope_id, e.purge_level AS level, e.purge_reason AS reason
         FROM "sign"."SignatureEnvelope" e
        WHERE e.purge_state = 'QUEUED'
          AND e.purge_due_at <= $1
          AND (e.purge_waiting_until IS NULL OR e.purge_waiting_until <= $1)
          AND ${NOT_HELD('e', 3)}
        ORDER BY e.purge_due_at ASC
        LIMIT $2`,
      now,
      limit,
      await this.org.tenantsUnderLegalHold(),
    );
    return rows.map((r) => ({ tenant_id: r.tenant_id, envelope_id: r.envelope_id, level: r.level as PurgeLevel, reason: r.reason as EsignPurgeReason }));
  }

  /**
   * R-9: the tenant's terminal envelopes sent from, or signed by, an email address. D-7(b) R-6 / S5 — "sent
   * from" (the creator's account email, lower() equal) reads the creators' emails from org-service
   * (users/batch over the distinct creators of the tenant's terminal envelopes) instead of joining
   * identity."User"; the creators whose email matches are passed as the uuid[] $3. A creator is a user of
   * the envelope's tenant (the sender acts in their own membership tenant, IC-1).
   */
  async targetedEnvelopeIds(tenant_id: string, email: string): Promise<string[]> {
    const creators = await this.prisma.$queryRawUnsafe<Array<{ created_by: string }>>(
      `SELECT DISTINCT e.created_by::text AS created_by
         FROM "sign"."SignatureEnvelope" e
        WHERE e.tenant_id = $1::uuid
          AND e.status IN ('COMPLETED', 'DECLINED', 'VOIDED')
          AND e.deleted_at IS NULL`,
      tenant_id,
    );
    const wanted = email.toLowerCase();
    const senders =
      creators.length === 0
        ? []
        : (await this.org.userEmails({ tenant_id, user_ids: creators.map((c) => c.created_by) })).filter((u) => u.email.toLowerCase() === wanted).map((u) => u.user_id);
    const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT DISTINCT e.id::text AS id
         FROM "sign"."SignatureEnvelope" e
        WHERE e.tenant_id = $1::uuid
          AND e.status IN ('COMPLETED', 'DECLINED', 'VOIDED')
          AND e.deleted_at IS NULL
          AND (EXISTS (SELECT 1 FROM "sign"."Signer" s WHERE s.envelope_id = e.id AND (lower(s.email) = lower($2) OR lower(s.delegated_from_email) = lower($2)))
               -- SIGN-CORRECT-1 — an address the sender corrected away from (or to) is still this person's envelope.
               OR EXISTS (SELECT 1 FROM "sign"."SignRecipientCorrection" c WHERE c.envelope_id = e.id AND (lower(c.from_email) = lower($2) OR lower(c.to_email) = lower($2)))
               OR e.created_by = ANY($3::uuid[]))`,
      tenant_id,
      email,
      senders,
    );
    return rows.map((r) => r.id);
  }

  /** R-11: every terminal envelope of a closing tenant. */
  async tenantTerminalEnvelopeIds(tenant_id: string): Promise<string[]> {
    const rows = await this.prisma.signatureEnvelope.findMany({
      where: { tenant_id, status: { in: [...PURGE_ELIGIBLE_STATUSES] }, deleted_at: null, NOT: { purge_state: 'EXECUTED' } },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /** The queued envelope must wait for an S3 Object Lock (R-16): retried after `until`. */
  async markWaiting(tenant_id: string, envelope_id: string, until: Date): Promise<void> {
    await this.prisma.signatureEnvelope.updateMany({ where: { id: envelope_id, tenant_id, purge_state: 'QUEUED' }, data: { purge_waiting_until: until } });
  }

  /**
   * R-13 — for an integration envelope (sent by an application, e.g. the ATS) that completed:
   * whether its executed event ever reached the integration (a DELIVERED subscription webhook
   * or a published outbox event). null when the envelope is not an integration envelope.
   */
  async integrationCopyDelivered(tenant_id: string, envelope_id: string): Promise<boolean | null> {
    const env = await this.prisma.signatureEnvelope.findFirst({ where: { id: envelope_id, tenant_id }, select: { source_application: true, status: true } });
    if (env === null || env.source_application === 'aramo-sign' || env.status !== 'COMPLETED') return null;
    const delivered = await this.prisma.signWebhookDelivery.count({ where: { tenant_id, envelope_id, event_type: 'sign.envelope.executed.v1', status: 'DELIVERED' } });
    if (delivered > 0) return true;
    const published = await this.prisma.outboxEvent.count({ where: { tenant_id, event_type: 'sign.envelope.executed.v1', published_at: { not: null }, event_payload: { path: ['envelope_id'], equals: envelope_id } } });
    return published > 0;
  }

  /** True when the tenant is under Aramo's internal legal hold (R-12; org-service tenants/by-id). */
  async tenantHeld(tenant_id: string): Promise<boolean> {
    return this.org.tenantUnderLegalHold(tenant_id);
  }

  // ── W4: execution (database part; S3 objects are removed first by the caller) ──

  async execute(tenant_id: string, envelope_id: string, objects: PurgeObjectsReport, now: Date = new Date()): Promise<ExecuteOutcome> {
    return this.prisma.$transaction(async (tx) => {
      await this.repo.lockEnvelope(tx as never, tenant_id, envelope_id);
      const e = await this.envelopeRow(tx, tenant_id, envelope_id);
      if (e === null || e.purge_state !== 'QUEUED' || e.purge_due_at === null || e.purge_due_at > now) return { status: 'not_due' };
      if (e.purge_waiting_until !== null && e.purge_waiting_until > now) return { status: 'not_due' };
      if (await this.org.tenantUnderLegalHold(tenant_id)) return { status: 'held' };
      const level = e.purge_level as PurgeLevel;

      // Documents (every level): bytes go, rows / hashes / custody records stay (LD-3, LD-4).
      const documents = await tx.executedDocument.updateMany({ where: { tenant_id, envelope_id, purged_at: null }, data: { executed_bytes: null, purged_at: now } });
      const certificates = await tx.executionCertificate.updateMany({ where: { tenant_id, envelope_id, purged_at: null }, data: { certificate_bytes: null, purged_at: now } });
      // M-A13 R-1b — a corrected reissue's bytes go with the originals' (rows and hashes stay).
      await tx.executedDocumentReissue.updateMany({ where: { tenant_id, envelope_id, purged_at: null }, data: { executed_bytes: null, purged_at: now } });
      await tx.executionCertificateReissue.updateMany({ where: { tenant_id, envelope_id, purged_at: null }, data: { certificate_bytes: null, purged_at: now } });
      // Feature-Parity §1.15 — the seal tail of a sealed copy goes with the executed bytes.
      await tx.executedDocumentSeal.updateMany({ where: { tenant_id, envelope_id, purged_at: null }, data: { seal_tail: null, purged_at: now } });
      const docIds = (await tx.envelopeDocument.findMany({ where: { tenant_id, envelope_id }, select: { id: true } })).map((d) => d.id);
      if (docIds.length > 0) await tx.signEnvelopeDocumentPages.deleteMany({ where: { tenant_id, envelope_document_id: { in: docIds } } });
      // SIGN-FREE-PARITY-1 A6 R-6 — the envelope's cloud provenance, auto-save jobs and saved-copy
      // records (convenience data) go at every level.
      await tx.signCloudDocumentOrigin.deleteMany({ where: { tenant_id, envelope_id } });
      await tx.signCloudAutoSave.deleteMany({ where: { tenant_id, envelope_id } });
      await tx.signCloudSavedCopy.deleteMany({ where: { tenant_id, envelope_id } });
      // Phase 3 R-7 — the envelope's SharePoint filing job and filed-copy records (Microsoft ids
      // and the URL, convenience data) go at every level. The organization's filed file stays in
      // its SharePoint library: that copy is the organization's own record.
      await tx.signSharePointFilingJob.deleteMany({ where: { tenant_id, envelope_id } });
      await tx.signSharePointFiledCopy.deleteMany({ where: { tenant_id, envelope_id } });

      let events_redacted = 0;
      if (LEVEL_RANK[level] >= LEVEL_RANK.DOCUMENTS_AND_METADATA) {
        await tx.signatureEnvelope.update({ where: { id: envelope_id }, data: { subject: PURGED_TEXT, message: null } });
        await tx.envelopeDocument.updateMany({ where: { tenant_id, envelope_id }, data: { title: PURGED_TEXT } });
        if (docIds.length > 0) await tx.signatureField.updateMany({ where: { tenant_id, envelope_document_id: { in: docIds } }, data: { value: null } });
        // Documents Amendment A4-1 — the envelope's pre-A2 render records (title, author, render
        // history) go with its metadata. The archive's guard admits this DELETE only while this
        // purge is QUEUED and due at a metadata level (the window this transaction holds).
        if (docIds.length > 0) {
          await tx.$executeRawUnsafe(
            `DELETE FROM "sign"."LegacyRenderRecord" WHERE tenant_id = $1::uuid AND envelope_document_id = ANY($2::uuid[])`,
            tenant_id,
            docIds,
          );
        }
      }
      if (LEVEL_RANK[level] >= LEVEL_RANK.DOCUMENTS_AND_METADATA_AND_REDACT) {
        const signerIds = (await tx.signer.findMany({ where: { tenant_id, envelope_id }, select: { id: true } })).map((s) => s.id);
        await tx.signer.updateMany({ where: { tenant_id, envelope_id }, data: { name: REDACTED_TEXT, email: REDACTED_TEXT, decline_reason: null, access_code_hash: null } /* email stays non-null: Signer_email_required_check */ });
        // Feature-Parity §1.17 — the original recipient of a delegated slot (Signer_delegation_check keeps them non-null).
        await tx.signer.updateMany({ where: { tenant_id, envelope_id, delegated_at: { not: null } }, data: { delegated_from_name: REDACTED_TEXT, delegated_from_email: REDACTED_TEXT } });
        // SIGN-CORRECT-1 — the recipient corrections (the append-only trigger admits exactly this redaction).
        // All four in one statement: the trigger checks the whole row.
        await tx.$executeRawUnsafe(
          `UPDATE "sign"."SignRecipientCorrection"
              SET from_name  = CASE WHEN from_name  IS NULL THEN NULL ELSE $3 END,
                  from_email = CASE WHEN from_email IS NULL THEN NULL ELSE $3 END,
                  to_name    = CASE WHEN to_name    IS NULL THEN NULL ELSE $3 END,
                  to_email   = CASE WHEN to_email   IS NULL THEN NULL ELSE $3 END
            WHERE tenant_id = $1::uuid AND envelope_id = $2::uuid`,
          tenant_id,
          envelope_id,
          REDACTED_TEXT,
        );
        if (signerIds.length > 0) {
          await tx.signerDisclosureAcceptance.updateMany({ where: { tenant_id, signer_id: { in: signerIds } }, data: { ip_address: null, user_agent: null, attested_name: null } });
        }
        await tx.signRecipientBinding.updateMany({ where: { envelope_id }, data: { email: REDACTED_TEXT } });
        await tx.notificationDelivery.updateMany({ where: { tenant_id, envelope_id }, data: { last_error: null } });
        // Feature-Parity §1.7–§1.9 — the recipient's phone number and its traces.
        await tx.signRecipientMessaging.deleteMany({ where: { tenant_id, envelope_id } });
        await tx.signMessageDelivery.updateMany({ where: { tenant_id, envelope_id }, data: { phone_hash: null, phone_masked: null } });
        await tx.signRecipientOtpChallenge.updateMany({ where: { tenant_id, envelope_id }, data: { phone_hash: null, phone_masked: null } });
        events_redacted = await this.redactLedger(tx, tenant_id, envelope_id, now);
      }

      await this.repo.appendEvent(tx as never, {
        tenant_id,
        envelope_id,
        event_type: PURGED_EVENT,
        actor_type: 'SERVICE',
        payload: {
          level,
          purge_reason: e.purge_reason,
          executed_documents: documents.count,
          certificates: certificates.count,
          s3_versions_deleted: objects.deleted,
          s3_versions_locked: objects.locked.length,
          events_redacted,
        },
      });
      await tx.signatureEnvelope.update({ where: { id: envelope_id }, data: { purge_state: 'EXECUTED', purge_executed_at: now, purge_waiting_until: null } });
      await this.enqueuePurgeEvent(tx, tenant_id, envelope_id, 'executed', null, e.purge_reason as EsignPurgeReason);
      return { status: 'executed', level, documents: documents.count, certificates: certificates.count, events_redacted };
    });
  }

  // LD-2 — for each event carrying personal data: verify its hash from the unredacted row,
  // write the SignatureEventRedaction record (original hash, payload commitment, verdict),
  // then clear ip_address / user_agent and replace PII payload values with "[REDACTED]".
  // event_hash / previous_event_hash never change.
  private async redactLedger(tx: Tx, tenant_id: string, envelope_id: string, now: Date): Promise<number> {
    const events = await tx.signatureEvent.findMany({
      where: { tenant_id, envelope_id, redaction: null },
      orderBy: [{ occurred_at: 'asc' }, { id: 'asc' }],
    });
    let count = 0;
    for (const ev of events) {
      const payload = ev.payload as unknown;
      const isObject = payload !== null && typeof payload === 'object' && !Array.isArray(payload);
      const keys = isObject ? Object.keys(payload as Record<string, unknown>).filter((k) => PII_PAYLOAD_KEYS.includes(k) && (payload as Record<string, unknown>)[k] !== REDACTED_PAYLOAD_VALUE) : [];
      if (keys.length === 0 && ev.ip_address === null && ev.user_agent === null) continue;
      const recomputed = computeEventHash(ev.previous_event_hash, {
        envelope_id: ev.envelope_id,
        event_type: ev.event_type,
        actor_type: ev.actor_type,
        actor_ref: ev.actor_ref,
        payload: payload ?? null,
        occurred_at: ev.occurred_at.toISOString(),
        // Public API Phase 1 (R-6) — the hashed integration fields, when present.
        via: ev.via,
        application_id: ev.application_id,
        installation_id: ev.installation_id,
      });
      await tx.signatureEventRedaction.create({
        data: {
          event_id: ev.id,
          tenant_id,
          envelope_id,
          redacted_at: now,
          redacted_fields: keys,
          original_event_hash: ev.event_hash,
          original_payload_sha256: createHash('sha256').update(JSON.stringify(payload ?? null)).digest('hex'),
          verified_before_redaction: recomputed === ev.event_hash,
        },
      });
      const nextPayload = keys.length === 0 ? undefined : { ...(payload as Record<string, unknown>), ...Object.fromEntries(keys.map((k) => [k, REDACTED_PAYLOAD_VALUE])) };
      await tx.signatureEvent.update({
        where: { id: ev.id },
        data: { ip_address: null, user_agent: null, ...(nextPayload !== undefined ? { payload: nextPayload as never } : {}) },
      });
      count += 1;
    }
    return count;
  }

  // ── W5: per-party delete ("Deleted" folder) ───────────────────────────────

  async partyDelete(tenant_id: string, envelope_id: string, party: { kind: 'SENDER' | 'RECIPIENT'; key: string }, actor_user_id: string): Promise<'deleted' | 'already' | 'not_eligible'> {
    return this.prisma.$transaction(async (tx) => {
      await this.repo.lockEnvelope(tx as never, tenant_id, envelope_id);
      const e = await this.envelopeRow(tx, tenant_id, envelope_id);
      if (e === null || !isPartyDeletable(e.status)) return 'not_eligible';
      const existing = await tx.signEnvelopePartyDeletion.findUnique({ where: { envelope_id_party_kind_party_key: { envelope_id, party_kind: party.kind, party_key: party.key } } });
      if (existing !== null && existing.restored_at === null) return 'already';
      if (existing === null) {
        await tx.signEnvelopePartyDeletion.create({ data: { id: randomUUID(), tenant_id, envelope_id, party_kind: party.kind, party_key: party.key, actor_user_id } });
      } else {
        await tx.signEnvelopePartyDeletion.update({ where: { id: existing.id }, data: { restored_at: null, deleted_at: new Date(), actor_user_id } });
      }
      await this.repo.appendEvent(tx as never, { tenant_id, envelope_id, event_type: PARTY_DELETED_EVENT, actor_type: 'SERVICE', actor_ref: actor_user_id, payload: { party_kind: party.kind } });
      return 'deleted';
    });
  }

  async partyRestore(tenant_id: string, envelope_id: string, party: { kind: 'SENDER' | 'RECIPIENT'; key: string }, actor_user_id: string): Promise<'restored' | 'not_deleted' | 'purged'> {
    return this.prisma.$transaction(async (tx) => {
      await this.repo.lockEnvelope(tx as never, tenant_id, envelope_id);
      const e = await this.envelopeRow(tx, tenant_id, envelope_id);
      if (isPurgeExecuted(e?.purge_state)) return 'purged';
      const existing = await tx.signEnvelopePartyDeletion.findUnique({ where: { envelope_id_party_kind_party_key: { envelope_id, party_kind: party.kind, party_key: party.key } } });
      if (existing === null || existing.restored_at !== null) return 'not_deleted';
      await tx.signEnvelopePartyDeletion.update({ where: { id: existing.id }, data: { restored_at: new Date() } });
      await this.repo.appendEvent(tx as never, { tenant_id, envelope_id, event_type: PARTY_RESTORED_EVENT, actor_type: 'SERVICE', actor_ref: actor_user_id, payload: { party_kind: party.kind } });
      // §3.5 — restore is allowed until a purge executes. A purge queued because every party
      // deleted (R-10) no longer holds once one party restores, so it is dequeued here. A
      // retention or targeted purge does not depend on the Deleted folder and stays queued.
      if (e?.purge_state === 'QUEUED' && e.purge_reason === 'all_parties_deleted') {
        await tx.signatureEnvelope.update({ where: { id: envelope_id }, data: { purge_state: 'DEQUEUED', purge_waiting_until: null } });
        await this.recordTransition(tx, tenant_id, envelope_id, PURGE_DEQUEUED_EVENT, 'DEQUEUED', e.purge_level as PurgeLevel, 'all_parties_deleted', null, actor_user_id);
      }
      return 'restored';
    });
  }

  /** Whether this party has this envelope in its Deleted folder (an active row). */
  async isDeletedBy(envelope_id: string, party: { kind: 'SENDER' | 'RECIPIENT'; key: string }): Promise<boolean> {
    const row = await this.prisma.signEnvelopePartyDeletion.findUnique({
      where: { envelope_id_party_kind_party_key: { envelope_id, party_kind: party.kind, party_key: party.key } },
      select: { restored_at: true },
    });
    return row !== null && row.restored_at === null;
  }

  /** Envelope ids this party has deleted (active rows): list filters hide or show them. */
  async deletedEnvelopeIds(party: { kind: 'SENDER' | 'RECIPIENT'; key: string }): Promise<string[]> {
    const rows = await this.prisma.signEnvelopePartyDeletion.findMany({ where: { party_kind: party.kind, party_key: party.key, restored_at: null }, select: { envelope_id: true } });
    return rows.map((r) => r.envelope_id);
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private async envelopeRow(tx: Tx, tenant_id: string, envelope_id: string): Promise<EnvelopeRow | null> {
    const e = await tx.signatureEnvelope.findFirst({ where: { id: envelope_id, tenant_id }, select: { id: true, tenant_id: true, status: true, deleted_at: true, ...PURGE_SELECT } });
    return e as unknown as EnvelopeRow | null;
  }

  private async recordTransition(
    tx: Tx,
    tenant_id: string,
    envelope_id: string,
    event_type: string,
    state: 'QUEUED' | 'DEQUEUED',
    level: PurgeLevel,
    reason: EsignPurgeReason,
    due: Date | null,
    actor_user_id: string | null,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await this.repo.appendEvent(tx as never, {
      tenant_id,
      envelope_id,
      event_type,
      actor_type: 'SERVICE',
      ...(actor_user_id !== null ? { actor_ref: actor_user_id } : {}),
      payload: { level, purge_reason: reason, due_at: due !== null ? due.toISOString() : null, ...extra },
    });
    await this.enqueuePurgeEvent(tx, tenant_id, envelope_id, purgeStateFor(state, level), due, reason);
  }

  private async enqueuePurgeEvent(tx: Tx, tenant_id: string, envelope_id: string, purge_state: EsignPurgeState, due: Date | null, reason: EsignPurgeReason): Promise<void> {
    await this.outbox.enqueue(tx, {
      event_type: SIGN_ENVELOPE_PURGE_EVENT_TYPE,
      envelope_id,
      tenant_id,
      correlation_id: randomUUID(),
      artifact_refs: { executed_document_ids: [], has_certificate: false },
      purge: { purge_state, purge_due_at: due !== null ? due.toISOString() : null, reason },
    });
  }
}

const PURGE_SELECT = {
  purge_state: true,
  purge_level: true,
  purge_reason: true,
  purge_queued_at: true,
  purge_due_at: true,
  purge_waiting_until: true,
  purge_executed_at: true,
} as const;

function toStatus(e: EnvelopeRow): EnvelopePurgeStatus | null {
  if (e.purge_state === null || e.purge_level === null || e.purge_queued_at === null || e.purge_due_at === null) return null;
  return {
    state: e.purge_state as EnvelopePurgeStatus['state'],
    level: e.purge_level as PurgeLevel,
    reason: e.purge_reason as EsignPurgeReason,
    queued_at: e.purge_queued_at,
    due_at: e.purge_due_at,
    waiting_until: e.purge_waiting_until,
    executed_at: e.purge_executed_at,
  };
}
