import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';

import { LEGACY_RENDER_ERASURE_LOCK_SQL, type LegacyRenderErasureAdmission } from './sign-legacy-render-erasure.js';

// Aramo-Documents-Service-Amendment-A4-Sign-Render-History-Moves-Into-Sign-v1_0-LOCKED A4-1 —
// sign."LegacyRenderRecord", Sign's archive of the pre-A2 render records (written once by the A3-6
// cut-over copy job, read by NO UI or API: D-3). This repository holds only what Sign's privacy
// paths need from it, counts and deletes, never a row's contents:
//
//   countForSubject       the privacy data inventory (counts only)
//   unenvelopedObjectKeys account deletion: the Sign-bucket keys of the tenant's never-sent
//                         legacy renders (D-2), deleted by the caller BEFORE the rows
//   envelopeObjectKeys    retention purge (A4-3a, v1.1): the Sign-bucket keys of the copied
//                         files of the envelope's legacy documents, deleted by SignPurgeService
//                         with the envelope's other objects BEFORE its database transaction
//   eraseUnenveloped      account deletion: every never-sent (no envelope) archive row of the
//                         tenant. Only for an admission of decideLegacyRenderErasure (an EXECUTING
//                         Aramo Sign DELETION request of a PERSONAL tenant, read from org-service):
//                         it takes the tenant's account-deletion lock in the DELETE's transaction, the
//                         only thing the table's guard admits path 2 on (D-7(b), migration
//                         20261215150000_sign_legacy_render_guard_lock)
//
// The other two erasure paths delete inline, inside their own transactions, where the guard
// recognises them: the retention purge (SignPurgeRepository.execute, metadata levels, path 1) and
// the talent-erasure contract (SignTalentErasureRepository.erase, under its tenant lock, path 3).

export const LEGACY_RENDER_RECORD_TABLE = 'sign."LegacyRenderRecord"';
/** The archived legacy tables the talent-erasure contract erases (replay caches and outbox events). */
export const LEGACY_RENDER_ERASABLE_TABLES = ['IdempotencyKey', 'OutboxEvent'] as const;

type Count = Array<{ n: bigint | number }>;

@Injectable()
export class SignLegacyRenderArchiveRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The subject's archive rows: every row of a legacy document the subject created, plus any row
   * that itself names the subject as its author. Counts only.
   */
  async countForSubject(subject: { tenant_id: string; user_id: string }): Promise<number> {
    const rows = await this.prisma.$queryRaw<Count>`
      SELECT count(*) AS n FROM "sign"."LegacyRenderRecord" r
       WHERE r.tenant_id = ${subject.tenant_id}::uuid
         AND (r."row" ->> 'created_by' = ${subject.user_id}
              OR r.legacy_document_id IN (
                SELECT d.legacy_document_id FROM "sign"."LegacyRenderRecord" d
                 WHERE d.tenant_id = ${subject.tenant_id}::uuid AND d.legacy_table = 'Document'
                   AND d."row" ->> 'created_by' = ${subject.user_id}))`;
    return Number(rows[0]?.n ?? 0);
  }

  /** The Sign-bucket keys of the tenant's never-sent legacy renders (D-2). */
  async unenvelopedObjectKeys(tenant_id: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ k: string }>>`
      SELECT sign_object_key AS k FROM "sign"."LegacyRenderRecord"
       WHERE tenant_id = ${tenant_id}::uuid AND envelope_document_id IS NULL AND sign_object_key IS NOT NULL
       ORDER BY sign_object_key`;
    return rows.map((r) => r.k);
  }

  /**
   * Documents Amendment A4-3a (v1.1) — the Sign-bucket keys of the copied files of every legacy
   * document linked to one of the envelope's documents (the copies its retention purge removes).
   */
  async envelopeObjectKeys(tenant_id: string, envelope_id: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ k: string }>>`
      SELECT r.sign_object_key AS k FROM "sign"."LegacyRenderRecord" r
        JOIN "sign"."EnvelopeDocument" d ON d.id = r.envelope_document_id AND d.tenant_id = r.tenant_id
       WHERE r.tenant_id = ${tenant_id}::uuid AND d.envelope_id = ${envelope_id}::uuid AND r.sign_object_key IS NOT NULL
       ORDER BY r.sign_object_key`;
    return rows.map((r) => r.k);
  }

  /**
   * Deletes every never-sent archive row of the admitted tenant, in one transaction that first takes the
   * tenant's account-deletion lock (the guard admits the DELETE only while it is held). Idempotent; count only.
   */
  async eraseUnenveloped(admission: LegacyRenderErasureAdmission): Promise<number> {
    const { tenant_id } = admission;
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(LEGACY_RENDER_ERASURE_LOCK_SQL, tenant_id);
      return tx.$executeRawUnsafe(
        `DELETE FROM "sign"."LegacyRenderRecord" WHERE tenant_id = $1::uuid AND envelope_document_id IS NULL`,
        tenant_id,
      );
    });
  }
}
