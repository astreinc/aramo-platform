import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 — SharePoint filing for an
// organization: the ONE filing library a Sign admin chose, a filing job per completed envelope and
// what was filed. Organization level: every row is keyed by tenant, never by user (S-6: SharePoint
// is not a fifth per-user provider, so none of the A6 tables are reused). Every read and write is
// filtered by tenant_id.

export type SharePointFilingStatus = 'PENDING' | 'DONE' | 'SKIPPED' | 'FAILED';

/** R-7 — attempts before a filing job is given up (the A6 auto-save budget). */
export const MAX_SHAREPOINT_FILING_ATTEMPTS = 8;

export interface SharePointFilingRow {
  tenant_id: string;
  enabled: boolean;
  site_id: string;
  site_name: string;
  drive_id: string;
  drive_name: string;
  folder_path: string;
  configured_by: string;
  configured_at: Date;
  updated_at: Date;
}

export interface SharePointFilingWrite {
  site_id: string;
  site_name: string;
  drive_id: string;
  drive_name: string;
  folder_path: string;
  configured_by: string;
}

export interface SharePointFilingJobRow {
  id: string;
  tenant_id: string;
  envelope_id: string;
  status: string;
  attempts: number;
  next_attempt_at: Date;
  leased_until: Date | null;
  reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface SharePointFiledCopyRow {
  id: string;
  tenant_id: string;
  envelope_id: string;
  document_id: string;
  site_id: string;
  drive_id: string;
  item_id: string;
  folder_id: string;
  name: string;
  web_url: string | null;
  filed_at: Date;
}

export interface SharePointFiledCopyWrite {
  document_id: string;
  site_id: string;
  drive_id: string;
  item_id: string;
  folder_id: string;
  name: string;
  web_url: string | null;
}

@Injectable()
export class SignSharePointRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ── the filing library (one per tenant) ──

  async filing(tenant_id: string): Promise<SharePointFilingRow | null> {
    return this.prisma.signSharePointFiling.findUnique({ where: { tenant_id } });
  }

  /**
   * Choose (or change) the filing library; turns filing on. A changed library starts a new
   * period: configured_at moves, so only agreements completed from now on are filed there.
   */
  async putFiling(tenant_id: string, w: SharePointFilingWrite, now: Date): Promise<SharePointFilingRow> {
    return this.prisma.signSharePointFiling.upsert({
      where: { tenant_id },
      create: { tenant_id, enabled: true, ...w, configured_at: now, updated_at: now },
      update: { enabled: true, ...w, configured_at: now, updated_at: now },
    });
  }

  /** Turn filing off (the choice is kept so it can be turned on again). Returns rows changed. */
  async disableFiling(tenant_id: string, now: Date): Promise<number> {
    const r = await this.prisma.signSharePointFiling.updateMany({ where: { tenant_id, enabled: true }, data: { enabled: false, updated_at: now } });
    return r.count;
  }

  // ── jobs ──

  /**
   * Create a PENDING job for each COMPLETED envelope of a tenant whose filing is on, completed at
   * or after the library was chosen, with no job yet. Not retroactive. Returns how many were made.
   */
  async discoverFilingJobs(limit: number, now: Date): Promise<number> {
    const rows = await this.prisma.$queryRaw<Array<{ tenant_id: string; envelope_id: string }>>`
      SELECT e.tenant_id, e.id AS envelope_id
      FROM "sign"."SignatureEnvelope" e
      JOIN "sign"."SignSharePointFiling" f ON f.tenant_id = e.tenant_id AND f.enabled = true
      LEFT JOIN "sign"."SignSharePointFilingJob" j ON j.tenant_id = e.tenant_id AND j.envelope_id = e.id
      WHERE e.status = 'COMPLETED' AND e.completed_at IS NOT NULL AND e.completed_at >= f.configured_at AND j.id IS NULL
      ORDER BY e.completed_at ASC
      LIMIT ${limit}`;
    if (rows.length === 0) return 0;
    const r = await this.prisma.signSharePointFilingJob.createMany({
      data: rows.map((x) => ({ id: randomUUID(), tenant_id: x.tenant_id, envelope_id: x.envelope_id, status: 'PENDING', attempts: 0, next_attempt_at: now, created_at: now, updated_at: now })),
      skipDuplicates: true,
    });
    return r.count;
  }

  /**
   * Lease up to `limit` due PENDING jobs in ONE statement (FOR UPDATE SKIP LOCKED, the webhook
   * delivery precedent), so two workers never hold the same job.
   */
  async claimFilingJobs(limit: number, leaseMs: number, now: Date): Promise<SharePointFilingJobRow[]> {
    const until = new Date(now.getTime() + leaseMs);
    const claimed = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE "sign"."SignSharePointFilingJob" j SET "leased_until" = ${until}, "updated_at" = ${now}
      WHERE j."id" IN (
        SELECT "id" FROM "sign"."SignSharePointFilingJob"
        WHERE "status" = 'PENDING' AND "next_attempt_at" <= ${now} AND ("leased_until" IS NULL OR "leased_until" < ${now})
        ORDER BY "next_attempt_at" ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING j."id"`;
    if (claimed.length === 0) return [];
    return this.prisma.signSharePointFilingJob.findMany({ where: { id: { in: claimed.map((c) => c.id) } }, orderBy: { next_attempt_at: 'asc' } });
  }

  async finishFilingJob(id: string, data: { status: SharePointFilingStatus; attempts: number; next_attempt_at: Date; reason: string | null }, now: Date): Promise<void> {
    await this.prisma.signSharePointFilingJob.updateMany({ where: { id }, data: { ...data, leased_until: null, updated_at: now } });
  }

  /** When the envelope completed (the <year>/<month> folder), or null. */
  async completedAt(tenant_id: string, envelope_id: string): Promise<Date | null> {
    const e = await this.prisma.signatureEnvelope.findFirst({ where: { id: envelope_id, tenant_id }, select: { completed_at: true } });
    return e?.completed_at ?? null;
  }

  async filingJobFor(tenant_id: string, envelope_id: string): Promise<SharePointFilingJobRow | null> {
    return this.prisma.signSharePointFilingJob.findFirst({ where: { tenant_id, envelope_id } });
  }

  // ── filed copies ──

  async filedCopies(tenant_id: string, envelope_id: string): Promise<SharePointFiledCopyRow[]> {
    return this.prisma.signSharePointFiledCopy.findMany({ where: { tenant_id, envelope_id }, orderBy: { filed_at: 'asc' } });
  }

  /** Record (or move the record to) the item a filing made for one envelope document. */
  async putFiledCopy(tenant_id: string, envelope_id: string, w: SharePointFiledCopyWrite, now: Date): Promise<void> {
    const data = { site_id: w.site_id, drive_id: w.drive_id, item_id: w.item_id, folder_id: w.folder_id, name: w.name, web_url: w.web_url, filed_at: now };
    await this.prisma.signSharePointFiledCopy.upsert({
      where: { tenant_id_envelope_id_document_id: { tenant_id, envelope_id, document_id: w.document_id } },
      create: { id: randomUUID(), tenant_id, envelope_id, document_id: w.document_id, ...data },
      update: data,
    });
  }
}
