import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';

// SIGN-FREE-PARITY-1 S6 (FP-R7) — connected cloud storage accounts and pending OAuth connects.
// Owned by exactly one (tenant, user): every read, write and delete is filtered by BOTH (a
// connection never crosses users, even inside one tenant). Token columns hold ciphertext
// only: sign-service encrypts before writing and decrypts after reading
// (SIGN_CLOUD_TOKEN_KEY); this repository never sees a plaintext token.

export interface CloudOwner {
  readonly tenant_id: string;
  readonly user_id: string;
}

export interface CloudConnectionRow {
  id: string;
  tenant_id: string;
  user_id: string;
  provider: string;
  account_label: string | null;
  access_token_ciphertext: string;
  refresh_token_ciphertext: string | null;
  access_token_expires_at: Date | null;
  scopes: string;
  created_at: Date;
  updated_at: Date;
  last_used_at: Date | null;
}

export interface CloudOAuthStateRow {
  id: string;
  tenant_id: string;
  user_id: string;
  provider: string;
  state_sha256: string;
  code_verifier_ciphertext: string;
  client: string;
  return_path: string | null;
  created_at: Date;
  expires_at: Date;
  consumed_at: Date | null;
}

// SIGN-FREE-PARITY-1 A6 — provenance, auto-save jobs and saved copies (convenience data).

export type CloudAutoSaveStatus = 'PENDING' | 'DONE' | 'SKIPPED' | 'FAILED';
export type CloudSavedBy = 'AUTO' | 'MANUAL';

export interface CloudAutoSaveRow {
  id: string;
  tenant_id: string;
  envelope_id: string;
  user_id: string;
  provider: string;
  status: string;
  attempts: number;
  next_attempt_at: Date;
  leased_until: Date | null;
  reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CloudSavedCopyRow {
  id: string;
  tenant_id: string;
  envelope_id: string;
  user_id: string;
  provider: string;
  document_id: string;
  file_id: string;
  folder_id: string;
  name: string;
  web_url: string | null;
  saved_by: string;
  saved_at: Date;
}

export interface CloudSavedCopyWrite {
  document_id: string;
  file_id: string;
  folder_id: string;
  name: string;
  web_url: string | null;
  saved_by: CloudSavedBy;
}

export interface CloudTokenWrite {
  access_token_ciphertext: string;
  /** Undefined keeps the stored refresh token (the provider sent none). */
  refresh_token_ciphertext?: string | null;
  access_token_expires_at: Date | null;
}

@Injectable()
export class SignCloudStorageRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ── pending connects ──

  /** Record a pending connect; the owner's finished or expired ones are cleared first. */
  async createState(row: Omit<CloudOAuthStateRow, 'id' | 'created_at' | 'consumed_at'>, now: Date): Promise<void> {
    await this.prisma.signCloudOAuthState.deleteMany({
      where: { tenant_id: row.tenant_id, user_id: row.user_id, OR: [{ consumed_at: { not: null } }, { expires_at: { lte: now } }] },
    });
    await this.prisma.signCloudOAuthState.create({ data: { id: randomUUID(), ...row, created_at: now } });
  }

  /**
   * Single use: marks the state consumed in one conditional update (unconsumed, unexpired,
   * this provider) and returns it; null when it is unknown, used, expired or for another
   * provider. Two concurrent callbacks cannot both succeed.
   */
  async consumeState(state_sha256: string, provider: string, now: Date): Promise<CloudOAuthStateRow | null> {
    const r = await this.prisma.signCloudOAuthState.updateMany({
      where: { state_sha256, provider, consumed_at: null, expires_at: { gt: now } },
      data: { consumed_at: now },
    });
    if (r.count !== 1) return null;
    return this.prisma.signCloudOAuthState.findUnique({ where: { state_sha256 } });
  }

  // ── connections ──

  async listConnections(owner: CloudOwner): Promise<CloudConnectionRow[]> {
    return this.prisma.signCloudConnection.findMany({ where: { tenant_id: owner.tenant_id, user_id: owner.user_id }, orderBy: { created_at: 'asc' } });
  }

  async getConnection(owner: CloudOwner, provider: string): Promise<CloudConnectionRow | null> {
    return this.prisma.signCloudConnection.findFirst({ where: { tenant_id: owner.tenant_id, user_id: owner.user_id, provider } });
  }

  /** Connect (or reconnect, replacing the tokens) one provider for the owner. */
  async upsertConnection(
    owner: CloudOwner,
    provider: string,
    data: { account_label: string | null; access_token_ciphertext: string; refresh_token_ciphertext: string | null; access_token_expires_at: Date | null; scopes: string },
    now: Date,
  ): Promise<CloudConnectionRow> {
    return this.prisma.signCloudConnection.upsert({
      where: { tenant_id_user_id_provider: { tenant_id: owner.tenant_id, user_id: owner.user_id, provider } },
      create: { id: randomUUID(), tenant_id: owner.tenant_id, user_id: owner.user_id, provider, ...data, created_at: now, updated_at: now },
      update: { ...data, updated_at: now },
    });
  }

  async updateTokens(owner: CloudOwner, provider: string, tokens: CloudTokenWrite, now: Date): Promise<void> {
    await this.prisma.signCloudConnection.updateMany({
      where: { tenant_id: owner.tenant_id, user_id: owner.user_id, provider },
      data: {
        access_token_ciphertext: tokens.access_token_ciphertext,
        access_token_expires_at: tokens.access_token_expires_at,
        ...(tokens.refresh_token_ciphertext !== undefined ? { refresh_token_ciphertext: tokens.refresh_token_ciphertext } : {}),
        updated_at: now,
      },
    });
  }

  async touch(owner: CloudOwner, provider: string, now: Date): Promise<void> {
    await this.prisma.signCloudConnection.updateMany({ where: { tenant_id: owner.tenant_id, user_id: owner.user_id, provider }, data: { last_used_at: now } });
  }

  /** Delete one connection (disconnect). Returns how many rows went (0 or 1). */
  async deleteConnection(owner: CloudOwner, provider: string): Promise<number> {
    const r = await this.prisma.signCloudConnection.deleteMany({ where: { tenant_id: owner.tenant_id, user_id: owner.user_id, provider } });
    await this.prisma.signCloudOAuthState.deleteMany({ where: { tenant_id: owner.tenant_id, user_id: owner.user_id, provider } });
    return r.count;
  }

  // ── A6 R-1 provenance ──

  /** A document was added from this provider by the owner (once per document). */
  async recordOrigin(owner: CloudOwner, envelope_id: string, document_id: string, provider: string, now: Date): Promise<void> {
    await this.prisma.signCloudDocumentOrigin.upsert({
      where: { document_id },
      create: { document_id, tenant_id: owner.tenant_id, envelope_id, user_id: owner.user_id, provider, created_at: now },
      update: {},
    });
  }

  // ── A6 R-2 auto-save jobs ──

  /**
   * Create a PENDING job per (envelope, provider) for COMPLETED envelopes that still hold a
   * document from that provider and have no job yet. Returns how many were created.
   */
  async discoverAutoSaves(limit: number, now: Date): Promise<number> {
    const rows = await this.prisma.$queryRaw<Array<{ tenant_id: string; envelope_id: string; provider: string; user_id: string }>>`
      SELECT DISTINCT ON (o.tenant_id, o.envelope_id, o.provider) o.tenant_id, o.envelope_id, o.provider, o.user_id
      FROM "sign"."SignCloudDocumentOrigin" o
      JOIN "sign"."EnvelopeDocument" d ON d.id = o.document_id AND d.envelope_id = o.envelope_id
      JOIN "sign"."SignatureEnvelope" e ON e.id = o.envelope_id AND e.tenant_id = o.tenant_id
      LEFT JOIN "sign"."SignCloudAutoSave" j ON j.tenant_id = o.tenant_id AND j.envelope_id = o.envelope_id AND j.provider = o.provider
      WHERE e.status = 'COMPLETED' AND j.id IS NULL
      ORDER BY o.tenant_id, o.envelope_id, o.provider, o.created_at
      LIMIT ${limit}`;
    if (rows.length === 0) return 0;
    const r = await this.prisma.signCloudAutoSave.createMany({
      data: rows.map((x) => ({ id: randomUUID(), ...x, status: 'PENDING', attempts: 0, next_attempt_at: now, created_at: now, updated_at: now })),
      skipDuplicates: true,
    });
    return r.count;
  }

  /** Lease up to `limit` due PENDING jobs; each is claimed by one conditional update. */
  async claimAutoSaves(limit: number, leaseMs: number, now: Date): Promise<CloudAutoSaveRow[]> {
    const due = await this.prisma.signCloudAutoSave.findMany({
      where: { status: 'PENDING', next_attempt_at: { lte: now }, OR: [{ leased_until: null }, { leased_until: { lt: now } }] },
      orderBy: { next_attempt_at: 'asc' },
      take: limit,
    });
    const claimed: CloudAutoSaveRow[] = [];
    const until = new Date(now.getTime() + leaseMs);
    for (const j of due) {
      const r = await this.prisma.signCloudAutoSave.updateMany({
        where: { id: j.id, status: 'PENDING', OR: [{ leased_until: null }, { leased_until: { lt: now } }] },
        data: { leased_until: until, updated_at: now },
      });
      if (r.count === 1) claimed.push({ ...j, leased_until: until });
    }
    return claimed;
  }

  async finishAutoSave(id: string, data: { status: CloudAutoSaveStatus; attempts: number; next_attempt_at: Date; reason: string | null }, now: Date): Promise<void> {
    await this.prisma.signCloudAutoSave.updateMany({ where: { id }, data: { ...data, leased_until: null, updated_at: now } });
  }

  async autoSavesFor(owner: CloudOwner, envelope_id: string): Promise<CloudAutoSaveRow[]> {
    return this.prisma.signCloudAutoSave.findMany({ where: { tenant_id: owner.tenant_id, envelope_id, user_id: owner.user_id }, orderBy: { created_at: 'asc' } });
  }

  /** R-3 — the owner's switch (default on). */
  async saveBackEnabled(owner: CloudOwner): Promise<boolean> {
    const r = await this.prisma.signUserSettings.findUnique({
      where: { tenant_id_user_id: { tenant_id: owner.tenant_id, user_id: owner.user_id } },
      select: { cloud_save_back: true },
    });
    return r?.cloud_save_back ?? true;
  }

  // ── A6 R-4 saved copies ──

  async savedCopies(owner: CloudOwner, envelope_id: string, provider?: string): Promise<CloudSavedCopyRow[]> {
    return this.prisma.signCloudSavedCopy.findMany({
      where: { tenant_id: owner.tenant_id, user_id: owner.user_id, envelope_id, ...(provider !== undefined ? { provider } : {}) },
      orderBy: { saved_at: 'asc' },
    });
  }

  async putSavedCopy(owner: CloudOwner, envelope_id: string, provider: string, w: CloudSavedCopyWrite, now: Date): Promise<void> {
    const data = { file_id: w.file_id, folder_id: w.folder_id, name: w.name, web_url: w.web_url, saved_by: w.saved_by, saved_at: now };
    await this.prisma.signCloudSavedCopy.upsert({
      where: { tenant_id_envelope_id_user_id_provider_document_id: { tenant_id: owner.tenant_id, envelope_id, user_id: owner.user_id, provider, document_id: w.document_id } },
      create: { id: randomUUID(), tenant_id: owner.tenant_id, envelope_id, user_id: owner.user_id, provider, document_id: w.document_id, ...data },
      update: data,
    });
  }

  /** R-6 — disconnecting a provider forgets the copies saved there. */
  async deleteSavedCopies(owner: CloudOwner, provider: string): Promise<number> {
    const r = await this.prisma.signCloudSavedCopy.deleteMany({ where: { tenant_id: owner.tenant_id, user_id: owner.user_id, provider } });
    return r.count;
  }
}
