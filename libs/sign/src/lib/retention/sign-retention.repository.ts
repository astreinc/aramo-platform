import { randomUUID } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';

import { deleteUserGrantsIn } from '../integration.repository.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SIGN_ORG_FACTS_PORT, type SignConvenienceLifecycle, type SignOrgFactsPort } from '../ports/sign-org-facts.port.js';
import { SIGN_IDEMPOTENCY_TTL_MS } from '../sign-idempotency.repository.js';

// Privacy Notice 1.1 remediation — retention cleanup (E-1 to E-4).
// Governing: Aramo-Privacy-Notice-1_1-Remediation-Directive-v1_0-LOCKED §4, decisions 2 to 5.
//
// CONVENIENCE DATA IS NOT SIGNING EVIDENCE. Nothing here reads, changes or deletes an
// envelope, signer, field value, signing session, ledger event (SignatureEvent),
// executed document, execution certificate, disclosure acceptance or legal
// acceptance. The tables this file deletes from are exactly:
//   E-1  sign.SignSavedSignature, SignContact, SignUserNotification,
//        SignNotificationPreference, SignPushDevice, SignPushJob, SignCloudConnection,
//        SignCloudOAuthState (one user, one tenant)
//   E-2  auth_storage.NativeDeviceSession (consumer 'sign' only), sign.SignPushDevice (revoked)
//   E-3  sign.SignIdempotencyKey (expired)
//   E-4  sign.SignNotificationOutbox (processed), sign.SignPushJob (finished)
//
// HOLDS: the documented hold is identity."Tenant".legal_hold (a deletion-suspend
// marker, TM-L12). A tenant under legal hold is skipped by E-1, E-2 and E-4 — its rows
// stay until the hold is released. E-3 rows are short-lived request-replay records,
// not covered by a hold (Privacy Notice 1.1 §9 D-3 carries no hold exception).
// No per-user or security hold exists in the codebase.
//
// D-7(b) R-6 / S5 — ORGANIZATION FACTS COME FROM ORG-SERVICE. No statement here reads the identity schema.
// The hold set is org-service's tenants/legal-holds (SignOrgFactsPort.tenantsUnderLegalHold), read once per
// batch and passed to the statement as a uuid[] (the NOT_HELD filter); one tenant's hold is tenants/by-id
// legal_hold. The E-1 triggers (organization closed, user removed, user deactivated — each past the grace
// cutoff) are org-service's users/lifecycle, evaluated by org-service at the cutoff for the (tenant, user)
// pairs that own convenience data here. Consistency: the identity rows were never locked by these
// statements (plain reads under READ COMMITTED); the hold set is now read just before the statement instead
// of at its start, and an E-1 purge still re-reads the hold and its trigger under its (tenant, user) lock
// before deleting. A failed org read raises (fail closed): nothing is deleted on an unknown hold.
//
// AUDIT: counts only, never row contents or identifiers of deleted rows. E-1 writes a
// SignConvenienceDataPurge row per (tenant, user) purge; E-2 to E-4 write a
// SignRetentionSweep row per job and tenant, in the SAME statement as the delete, so
// a deletion never commits without its evidence.
//
// CONCURRENCY: time-based sweeps claim rows with FOR UPDATE SKIP LOCKED, so two
// runners delete disjoint rows. An E-1 purge takes a transaction-scoped advisory lock
// on (tenant, user) and re-checks its trigger and the hold under it, so a second
// runner finds nothing left and records nothing.

/** Why a user's convenience data is purged (E-1). Stored in SignConvenienceDataPurge.reason. */
export type ConvenienceRetentionReason = 'organization_closed' | 'user_removed' | 'user_deactivated' | 'verified_request';

export type RetentionSweepJob = 'native_sessions' | 'revoked_push_devices' | 'idempotency_keys' | 'notification_outbox' | 'push_jobs';

/** A (tenant, user) whose convenience data is due for deletion (E-1). */
export interface ConvenienceTarget {
  tenant_id: string;
  user_id: string;
  reason: ConvenienceRetentionReason;
  /** Set for an operator-recorded verified request (trigger c). */
  request_id: string | null;
}

export interface ConvenienceDeletionCounts {
  saved_signatures_deleted: number;
  contacts_deleted: number;
  notifications_deleted: number;
  preferences_deleted: number;
  devices_deleted: number;
  devices_revoked: number;
  push_jobs_cancelled: number;
  // SIGN-FREE-PARITY-1 S6 — connected cloud storage accounts.
  cloud_connections_deleted: number;
}

export type ConvenienceDeletionOutcome =
  | { status: 'purged'; purge_id: string; counts: ConvenienceDeletionCounts }
  // The tenant is under legal hold: nothing deleted, a request stays open.
  | { status: 'held' }
  // Nothing left to do (another runner finished it, the trigger no longer applies, or the request is already complete).
  | { status: 'skipped' };

/** Per-tenant counts of one sweep batch. */
export type SweepCounts = Array<{ tenant_id: string; deleted: number }>;

// E-1 — a removal or closure is acted on only after this grace period, so a
// compensating re-enable (the membership-disable saga restores a membership when its
// Cognito leg fails) never loses data. With the hourly default sweep, deletion still
// happens about one day after the trigger: well inside the 30-day promise.
export const CONVENIENCE_PURGE_GRACE_MS = 24 * 60 * 60 * 1000;
// E-2 — terminated native sessions and revoked push devices are kept 180 days.
export const TERMINATED_SESSION_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
// E-4 — processed outbox rows and finished push jobs are kept 30 days (identifiers
// only, no message content; internal delivery records used for troubleshooting).
export const DELIVERY_QUEUE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const NATIVE_SIGN_CONSUMER = 'sign';
// The row's tenant is not among the held tenants passed as parameter $n (a uuid[] from org-service).
const NOT_HELD = (alias: string, n: number) => `NOT (${alias}.tenant_id = ANY($${n}::uuid[]))`;

// Every (tenant, user) that owns convenience data (the sign tables only).
const OWNERS_SQL = `
    SELECT tenant_id, user_id FROM "sign"."SignSavedSignature"
    UNION SELECT tenant_id, owner_user_id FROM "sign"."SignContact"
    UNION SELECT tenant_id, user_id FROM "sign"."SignUserNotification"
    UNION SELECT tenant_id, user_id FROM "sign"."SignNotificationPreference"
    UNION SELECT tenant_id, user_id FROM "sign"."SignPushDevice"
    UNION SELECT tenant_id, user_id FROM "sign"."SignPushJob"
    UNION SELECT tenant_id, user_id FROM "sign"."SignCloudConnection"
    UNION SELECT tenant_id, user_id FROM "sign"."SignUserGrant"`;

// The owners read per page (keyset on the text (tenant, user) order the E-1 selection always used); each
// page's triggers are one org-service users/lifecycle read (its batch limit).
const OWNERS_PAGE = 200;

/** The E-1 trigger that applies, in priority order (a closed organization first), or null. */
export function convenienceReasonOf(l: Pick<SignConvenienceLifecycle, 'organization_closed' | 'user_removed' | 'user_deactivated'>): Exclude<ConvenienceRetentionReason, 'verified_request'> | null {
  if (l.organization_closed) return 'organization_closed';
  if (l.user_removed) return 'user_removed';
  if (l.user_deactivated) return 'user_deactivated';
  return null;
}

@Injectable()
export class SignRetentionRepository {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SIGN_ORG_FACTS_PORT) private readonly org: SignOrgFactsPort,
  ) {}

  // ── E-1 — business convenience data ──

  /**
   * The (tenant, user) pairs due for an E-1 purge: open verified requests first, then
   * owners whose organization closed or who were removed / deactivated more than the
   * grace period ago. Held tenants are excluded. Bounded by `limit`.
   */
  async dueConvenienceTargets(now: Date, limit: number): Promise<ConvenienceTarget[]> {
    const held = await this.org.tenantsUnderLegalHold();
    const requests = await this.prisma.$queryRawUnsafe<Array<{ id: string; tenant_id: string; user_id: string }>>(
      `SELECT r.id::text AS id, r.tenant_id::text AS tenant_id, r.user_id::text AS user_id
         FROM "sign"."SignConvenienceDeletionRequest" r
        WHERE r.completed_at IS NULL AND ${NOT_HELD('r', 2)}
        ORDER BY r.recorded_at, r.id
        LIMIT $1`,
      limit,
      held,
    );
    const out: ConvenienceTarget[] = requests.map((r) => ({ tenant_id: r.tenant_id, user_id: r.user_id, reason: 'verified_request', request_id: r.id }));
    if (out.length >= limit) return out;
    // The owners in (tenant, user) order, unheld, a page at a time; each page's triggers at the grace cutoff
    // from org-service; the first `limit` triggered owners, each with its highest-priority reason.
    const cutoff = new Date(now.getTime() - CONVENIENCE_PURGE_GRACE_MS);
    let after: { tenant_id: string; user_id: string } | null = null;
    while (out.length < limit) {
      const page: Array<{ tenant_id: string; user_id: string }> = await this.prisma.$queryRawUnsafe<Array<{ tenant_id: string; user_id: string }>>(
        `SELECT o.tenant_id::text AS tenant_id, o.user_id::text AS user_id
           FROM (${OWNERS_SQL}) o
          WHERE ${NOT_HELD('o', 1)}
            AND ($2::text IS NULL OR (o.tenant_id::text, o.user_id::text) > ($2::text, $3::text))
          ORDER BY 1, 2
          LIMIT $4`,
        held,
        after?.tenant_id ?? null,
        after?.user_id ?? null,
        OWNERS_PAGE,
      );
      if (page.length === 0) break;
      const lifecycle = await this.org.convenienceLifecycle(cutoff, page);
      const byPair = new Map(lifecycle.map((l) => [`${l.tenant_id}:${l.user_id}`, l]));
      for (const o of page) {
        const l = byPair.get(`${o.tenant_id}:${o.user_id}`);
        const reason = l === undefined ? null : convenienceReasonOf(l);
        if (reason === null) continue;
        out.push({ tenant_id: o.tenant_id, user_id: o.user_id, reason, request_id: null });
        if (out.length >= limit) break;
      }
      if (page.length < OWNERS_PAGE) break;
      after = page[page.length - 1] ?? null;
    }
    return out;
  }

  /**
   * Delete one user's convenience data in one tenant, with a counts-only audit row, in
   * one transaction. Re-checks the hold and the trigger under a (tenant, user) lock.
   * Idempotent: a repeat finds nothing and records nothing (a request is completed once).
   */
  async purgeConvenienceData(target: ConvenienceTarget, now: Date): Promise<ConvenienceDeletionOutcome> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, `sign-retention:e1:${target.tenant_id}:${target.user_id}`);
      // D-7(b) R-6 — the hold, re-read under the (tenant, user) lock (org-service; fail closed).
      if (await this.org.tenantUnderLegalHold(target.tenant_id)) return { status: 'held' as const };
      if (target.request_id !== null) {
        const open = await tx.$queryRawUnsafe<Array<{ id: string }>>(
          `SELECT id::text AS id FROM "sign"."SignConvenienceDeletionRequest"
            WHERE id = $1::uuid AND tenant_id = $2::uuid AND user_id = $3::uuid AND completed_at IS NULL FOR UPDATE`,
          target.request_id,
          target.tenant_id,
          target.user_id,
        );
        if (open.length === 0) return { status: 'skipped' as const };
      } else {
        // Still an owner here, and still triggered at the grace cutoff (org-service users/lifecycle).
        const owns = await tx.$queryRawUnsafe<Array<{ one: number }>>(
          `SELECT 1 AS one FROM (${OWNERS_SQL}) o WHERE o.tenant_id::text = $1 AND o.user_id::text = $2 LIMIT 1`,
          target.tenant_id,
          target.user_id,
        );
        if (owns.length === 0) return { status: 'skipped' as const };
        const [still] = await this.org.convenienceLifecycle(new Date(now.getTime() - CONVENIENCE_PURGE_GRACE_MS), [{ tenant_id: target.tenant_id, user_id: target.user_id }]);
        if (still === undefined || convenienceReasonOf(still) === null) return { status: 'skipped' as const };
      }

      const owner = { tenant_id: target.tenant_id, user_id: target.user_id };
      const devices_revoked = await tx.signPushDevice.count({ where: { ...owner, revoked_at: null } });
      const push_jobs_cancelled = await tx.signPushJob.count({ where: { ...owner, status: 'PENDING' } });
      await tx.signPushJob.deleteMany({ where: owner });
      const devices = await tx.signPushDevice.deleteMany({ where: owner });
      const notifications = await tx.signUserNotification.deleteMany({ where: owner });
      const preferences = await tx.signNotificationPreference.deleteMany({ where: owner });
      const saved = await tx.signSavedSignature.deleteMany({ where: owner });
      const contacts = await tx.signContact.deleteMany({ where: { tenant_id: target.tenant_id, owner_user_id: target.user_id } });
      const cloud = await tx.signCloudConnection.deleteMany({ where: owner });
      await tx.signCloudOAuthState.deleteMany({ where: owner });
      // SIGN-FREE-PARITY-1 A6 R-6 — provenance, auto-save jobs and saved copies go with the connection.
      await tx.signCloudDocumentOrigin.deleteMany({ where: owner });
      await tx.signCloudAutoSave.deleteMany({ where: owner });
      await tx.signCloudSavedCopy.deleteMany({ where: owner });
      // Public API Phase 1 (R-2) — the owner's authorizations of applications.
      await deleteUserGrantsIn(tx, owner, now);
      const counts: ConvenienceDeletionCounts = {
        saved_signatures_deleted: saved.count,
        contacts_deleted: contacts.count,
        notifications_deleted: notifications.count,
        preferences_deleted: preferences.count,
        devices_deleted: devices.count,
        devices_revoked,
        push_jobs_cancelled,
        cloud_connections_deleted: cloud.count,
      };
      const purge_id = randomUUID();
      await tx.signConvenienceDataPurge.create({ data: { id: purge_id, ...owner, reason: target.reason, ...counts, created_at: now } });
      if (target.request_id !== null) {
        await tx.signConvenienceDeletionRequest.update({ where: { id: target.request_id }, data: { completed_at: now, purge_id } });
      }
      return { status: 'purged' as const, purge_id, counts };
    });
  }

  // ── E-2 — terminated native sessions and revoked push devices (180 days) ──

  /**
   * Delete Aramo Sign native device sessions terminated more than 180 days ago. A
   * session is terminated when it was revoked (sign-out, device revoke), or its current
   * refresh token was revoked (user-wide revocation, reuse cascade) or expired; the
   * termination time is the first of those that applies. Returns per-tenant counts;
   * 0 rows when the auth_storage table is absent (an isolated sign database).
   */
  async sweepNativeSessions(now: Date, limit: number): Promise<SweepCounts> {
    const present = await this.prisma.$queryRawUnsafe<Array<{ t: string | null }>>(`SELECT to_regclass('auth_storage."NativeDeviceSession"')::text AS t`);
    if (present[0]?.t === null || present[0]?.t === undefined) return [];
    return this.sweep(
      'native_sessions',
      `SELECT s.id FROM auth_storage."NativeDeviceSession" s
         LEFT JOIN auth_storage."RefreshToken" r ON r.id = s.current_refresh_token_id
        WHERE s.consumer_type = '${NATIVE_SIGN_CONSUMER}'
          AND COALESCE(s.revoked_at, r.revoked_at, CASE WHEN r.id IS NULL THEN s.last_seen_at ELSE r.expires_at END) < $1
          AND ${NOT_HELD('s', 3)}
        ORDER BY s.id LIMIT $2 FOR UPDATE OF s SKIP LOCKED`,
      `auth_storage."NativeDeviceSession"`,
      new Date(now.getTime() - TERMINATED_SESSION_RETENTION_MS),
      limit,
      await this.org.tenantsUnderLegalHold(),
    );
  }

  /** Delete push devices revoked more than 180 days ago (their token material was removed at revocation). */
  async sweepRevokedPushDevices(now: Date, limit: number): Promise<SweepCounts> {
    return this.sweep(
      'revoked_push_devices',
      `SELECT d.id FROM "sign"."SignPushDevice" d
        WHERE d.revoked_at IS NOT NULL AND d.revoked_at < $1 AND ${NOT_HELD('d', 3)}
        ORDER BY d.id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      `"sign"."SignPushDevice"`,
      new Date(now.getTime() - TERMINATED_SESSION_RETENTION_MS),
      limit,
      await this.org.tenantsUnderLegalHold(),
    );
  }

  // ── E-3 — expired request-idempotency records ──

  /**
   * Delete idempotency keys whose 24-hour retry window has closed (created_at + TTL <=
   * now). A key whose window is still open is never touched; run at least hourly, this
   * deletes each record well within 24 hours after it expires.
   */
  async sweepIdempotencyKeys(now: Date, limit: number): Promise<SweepCounts> {
    return this.sweep(
      'idempotency_keys',
      `SELECT k.id FROM "sign"."SignIdempotencyKey" k
        WHERE k.created_at <= $1
        ORDER BY k.created_at, k.id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      `"sign"."SignIdempotencyKey"`,
      new Date(now.getTime() - SIGN_IDEMPOTENCY_TTL_MS),
      limit,
    );
  }

  // ── E-4 — processed notification outbox rows and finished push jobs (30 days) ──
  //
  // Retention classification: internal delivery queues. They hold identifiers only
  // (envelope, signer, actor, user, device and notification ids, a kind/status and an
  // error code), never message content or a capability token. They are NOT signing
  // evidence (the ledger event they were derived from is kept) and NOT the user's feed
  // (SignUserNotification is E-1 convenience data). Kept 30 days after they finish, for
  // delivery troubleshooting. Unprocessed outbox rows and PENDING jobs are never deleted.

  async sweepNotificationOutbox(now: Date, limit: number): Promise<SweepCounts> {
    return this.sweep(
      'notification_outbox',
      `SELECT o.id FROM "sign"."SignNotificationOutbox" o
        WHERE o.processed_at IS NOT NULL AND o.processed_at < $1 AND ${NOT_HELD('o', 3)}
        ORDER BY o.processed_at, o.id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      `"sign"."SignNotificationOutbox"`,
      new Date(now.getTime() - DELIVERY_QUEUE_RETENTION_MS),
      limit,
      await this.org.tenantsUnderLegalHold(),
    );
  }

  async sweepFinishedPushJobs(now: Date, limit: number): Promise<SweepCounts> {
    return this.sweep(
      'push_jobs',
      `SELECT j.id FROM "sign"."SignPushJob" j
        WHERE j.status IN ('SENT', 'CANCELLED', 'FAILED', 'DEAD') AND j.updated_at < $1 AND ${NOT_HELD('j', 3)}
        ORDER BY j.updated_at, j.id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      `"sign"."SignPushJob"`,
      new Date(now.getTime() - DELIVERY_QUEUE_RETENTION_MS),
      limit,
      await this.org.tenantsUnderLegalHold(),
    );
  }

  // One batch: claim (SKIP LOCKED), delete, and record per-tenant counts — one statement. `held` (the
  // org-service hold set, $3) is passed only to a claim that filters on it.
  private async sweep(job: RetentionSweepJob, claimSql: string, table: string, cutoff: Date, limit: number, held?: string[]): Promise<SweepCounts> {
    const rows = await this.prisma.$queryRawUnsafe<Array<{ tenant_id: string; deleted: number }>>(
      `WITH doomed AS (${claimSql}),
            gone AS (DELETE FROM ${table} x USING doomed d WHERE x.id = d.id RETURNING x.tenant_id)
       INSERT INTO "sign"."SignRetentionSweep" (id, job, tenant_id, deleted)
       SELECT gen_random_uuid(), '${job}', tenant_id, count(*)::int FROM gone GROUP BY tenant_id
       RETURNING tenant_id::text AS tenant_id, deleted`,
      cutoff,
      limit,
      ...(held === undefined ? [] : [held]),
    );
    return rows;
  }
}
