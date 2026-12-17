import { Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import {
  type CommercialPolicy,
  type CommercialPolicyContent,
  CommercialPolicyUnavailableError,
  commercialPolicyChecksum,
  parseActiveCommercialPolicy,
  parseCommercialPolicyContent,
  CommercialPolicyVersionRow,
  CommercialPolicyActor,
} from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';

// One lock key for every policy write (hashtext of a fixed name).
const POLICY_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('subscription.commercial_policy'))`;

@Injectable()
export class CommercialPolicyRepository {
  constructor(private readonly prisma: PrismaService) {}

  async getActiveRow(): Promise<CommercialPolicyVersionRow | null> {
    const row = await this.prisma.commercialPolicyVersion.findFirst({ where: { status: 'ACTIVE' } });
    return row as CommercialPolicyVersionRow | null;
  }

  /**
   * The ACTIVE policy, parsed strictly. Throws CommercialPolicyUnavailableError when no
   * version is ACTIVE, the content is malformed, or the checksum does not match: no
   * commercial decision proceeds on a missing or broken policy (fail closed).
   */
  async getActivePolicy(): Promise<CommercialPolicy> {
    return parseActiveCommercialPolicy(await this.getActiveRow());
  }

  /**
   * CCP-A3 (NC-5) — a request's OWN snapshotted policy version, whatever its status now
   * (ACTIVE or RETIRED; never DRAFT), parsed strictly with its checksum re-verified. Used
   * to evaluate an in-flight request under the version fixed for it, never a newer one.
   */
  async getVersionPolicy(id: string, client: Pick<PrismaService, 'commercialPolicyVersion'> = this.prisma): Promise<CommercialPolicy> {
    const row = await client.commercialPolicyVersion.findUnique({ where: { id } });
    if (row === null) throw new CommercialPolicyUnavailableError('MISSING', [`version ${id}`]);
    if (row.status === 'DRAFT') throw new CommercialPolicyUnavailableError('NOT_ACTIVE', [`status ${row.status}`]);
    return parseActiveCommercialPolicy({ ...row, status: 'ACTIVE' });
  }

  // Newest first.
  async listVersions(): Promise<CommercialPolicyVersionRow[]> {
    const rows = await this.prisma.commercialPolicyVersion.findMany({ orderBy: { version_number: 'desc' } });
    return rows as CommercialPolicyVersionRow[];
  }

  /**
   * Appends a DRAFT with the next version number (taken under the advisory lock). The
   * content must pass the strict parser; the checksum is computed here. Never changes
   * the ACTIVE version. Not exposed over HTTP in A2.
   */
  async createDraftVersion(input: {
    content: CommercialPolicyContent;
    note?: string | null;
    actor?: CommercialPolicyActor;
  }): Promise<CommercialPolicyVersionRow> {
    const content = parseCommercialPolicyContent(input.content);
    const checksum = commercialPolicyChecksum(content);
    const actorId = input.actor?.id ?? null;
    const actorType = input.actor?.type ?? 'system';
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(POLICY_LOCK_SQL);
      const latest = await tx.commercialPolicyVersion.aggregate({ _max: { version_number: true } });
      const versionNumber = (latest._max.version_number ?? 0) + 1;
      const id = uuidv7();
      const row = await tx.commercialPolicyVersion.create({
        data: {
          id,
          version_number: versionNumber,
          status: 'DRAFT',
          content: content as object,
          content_checksum: checksum,
          note: input.note ?? null,
          created_by: actorId,
        },
      });
      await tx.commercialPolicyAuditEvent.create({
        data: {
          id: uuidv7(),
          actor_id: actorId,
          actor_type: actorType,
          event_type: 'COMMERCIAL_POLICY_VERSION_CREATED',
          subject_id: id,
          event_payload: { version_number: versionNumber, content_checksum: checksum, content: content as object, note: input.note ?? null },
        },
      });
      return row as CommercialPolicyVersionRow;
    });
  }
}
