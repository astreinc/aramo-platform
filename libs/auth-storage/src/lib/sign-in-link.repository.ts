import { createHash, randomBytes } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';

import { PrismaService } from './prisma/prisma.service.js';

// Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED §2 / R-2 / R-5 (S4b part 2) — auth-service's
// sign-in link data in auth_storage: ExternalIdentity (a federated subject linked to an Aramo user),
// ExternalIdentityIdp (the provider that authenticated a link, AUTH-SIGNIN-1 R2) and PendingIdentityLink (a
// denied sign-in waiting for proof of an existing account, Apple Go-Live A1 L-2). Moved here from the identity
// schema (migration 20261215140000_d7b_sign_in_links_to_auth_storage); the statements are the ones
// @aramo/identity ran before the move (IdentityRepository, IdentityProviderPolicyService, IdentityLinkService),
// minus every read of an organization table: whatever a link decision needs about the user or the tenant
// (active, account email, provider policy) is org-service's and arrives from the caller (auth-service asks
// org-service's sign-in contracts). `user_id` is a plain UUID reference — no foreign key leaves auth_storage.
//
// Providers are the normalized values ('google' | 'microsoft' | 'apple'); the caller normalizes.

export const PENDING_LINK_TTL_MS = 10 * 60 * 1000;
export const PENDING_LINK_RETENTION_MS = 24 * 60 * 60 * 1000;
const HANDLE_BYTES = 32;
/** The providers whose recorded link proves an email (W2 rule 1, M-A15 §3.2; Apple Go-Live R-6). */
export const EMAIL_PROVING_IDPS = ['google', 'microsoft', 'apple'] as const;

export type PendingLinkReason = 'user_not_provisioned' | 'idp_identity_conflict';

export interface PendingIdentityRow {
  id: string;
  provider: string;
  provider_subject: string;
  idp: string;
  email_snapshot: string | null;
  matched_user_id: string | null;
  expires_at: Date;
  consumed_at: Date | null;
  code_hash: string | null;
  code_expires_at: Date | null;
  code_attempts: number;
  code_target_user_id: string | null;
  code_last_sent_at: Date | null;
  code_send_count: number;
}

export interface ConsumedPendingIdentity {
  provider: string;
  provider_subject: string;
  idp: string;
  email_snapshot: string | null;
}

/** What org-service decided about the user and the provider before the attach (auth-service asks it). */
export type AttachPolicy = 'allowed' | 'user_inactive' | 'idp_not_permitted_for_tenant';

export type AttachWriteOutcome =
  | { ok: true; link_id: string }
  | { ok: false; reason: 'user_inactive' | 'identity_already_linked' | 'idp_already_linked' | 'idp_not_permitted_for_tenant' };

export type RemoveMethodWriteOutcome =
  | { ok: true; removed: Array<{ id: string; provider: string; provider_subject: string }> }
  | { ok: false; reason: 'last_sign_in_method' | 'sign_in_method_not_found' };

/** The stored form of a pending-link handle (the handle itself is never stored). */
export function hashLinkHandle(handle: string): string {
  return createHash('sha256').update(handle, 'utf8').digest('base64url');
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

const lockKey = (user_id: string): string => `identity_link:${user_id}`;

@Injectable()
export class SignInLinkRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ── sign-in resolution (the principal directory) ──

  /** The user a federated (provider, subject) is linked to, or null. */
  async userIdBySubject(args: { provider: string; provider_subject: string }): Promise<string | null> {
    const row = await this.prisma.externalIdentity.findUnique({
      where: { provider_provider_subject: { provider: args.provider, provider_subject: args.provider_subject } },
      select: { user_id: true },
    });
    return row?.user_id ?? null;
  }

  /**
   * Link a federated subject to a user. Idempotent upsert on (provider, provider_subject): an existing link is
   * NEVER re-pointed (account-takeover guard); the existing row comes back unchanged, with its own user_id.
   */
  async link(args: { user_id: string; provider: string; provider_subject: string; email_snapshot: string | null }): Promise<{ id: string; user_id: string; created: boolean }> {
    const id = uuidv7();
    const row = await this.prisma.externalIdentity.upsert({
      where: { provider_provider_subject: { provider: args.provider, provider_subject: args.provider_subject } },
      update: {},
      create: { id, provider: args.provider, provider_subject: args.provider_subject, user_id: args.user_id, email_snapshot: args.email_snapshot },
      select: { id: true, user_id: true },
    });
    return { id: row.id, user_id: row.user_id, created: row.id === id };
  }

  /** Record which provider authenticated a newly created link (idempotent). */
  async recordLinkIdp(external_identity_id: string, idp: string): Promise<void> {
    await this.prisma.externalIdentityIdp.createMany({ data: [{ external_identity_id, idp }], skipDuplicates: true });
  }

  /** W2 C1 — record a returning link's provider when it has none (pre-R2 legacy). True when a row was written. */
  async recordReturningLinkIdp(args: { user_id: string; provider: string; provider_subject: string; idp: string }): Promise<boolean> {
    const n = await this.prisma.$executeRaw`
      INSERT INTO "auth_storage"."ExternalIdentityIdp" ("external_identity_id", "idp")
      SELECT e."id", ${args.idp} FROM "auth_storage"."ExternalIdentity" e
      WHERE e."provider" = ${args.provider} AND e."provider_subject" = ${args.provider_subject}
        AND e."user_id" = ${args.user_id}::uuid
        AND NOT EXISTS (SELECT 1 FROM "auth_storage"."ExternalIdentityIdp" p WHERE p."external_identity_id" = e."id")`;
    return n > 0;
  }

  /** Providers recorded for a user's links (legacy links have none). */
  async recordedIdps(user_id: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ idp: string }[]>`
      SELECT DISTINCT p.idp FROM "auth_storage"."ExternalIdentityIdp" p
      JOIN "auth_storage"."ExternalIdentity" e ON e.id = p.external_identity_id
      WHERE e.user_id = ${user_id}::uuid`;
    return rows.map((r) => r.idp);
  }

  /** True when the user holds a link with no recorded provider (created before R2). */
  async hasUnrecordedLink(user_id: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM "auth_storage"."ExternalIdentity" e
      WHERE e.user_id = ${user_id}::uuid
        AND NOT EXISTS (SELECT 1 FROM "auth_storage"."ExternalIdentityIdp" p WHERE p.external_identity_id = e.id)`;
    return (rows[0]?.n ?? 0n) > 0n;
  }

  // ── account retirement (PO ruling H1, org-service orchestrates) ──

  /**
   * Every sign-in link of a user, removed in one transaction: the provider records of its links, the links,
   * and the pending links naming the user (matched or code target). Idempotent: a repeat answers zeros.
   */
  async removeAllForUser(user_id: string): Promise<{ external_identities: number; external_identity_idps: number; pending_links: number }> {
    return this.prisma.$transaction(async (tx) => {
      const links = await tx.externalIdentity.findMany({ where: { user_id }, select: { id: true } });
      const ids = links.map((l) => l.id);
      const idps = ids.length === 0 ? { count: 0 } : await tx.externalIdentityIdp.deleteMany({ where: { external_identity_id: { in: ids } } });
      const external = await tx.externalIdentity.deleteMany({ where: { user_id } });
      const pending = await tx.pendingIdentityLink.deleteMany({ where: { OR: [{ matched_user_id: user_id }, { code_target_user_id: user_id }] } });
      return { external_identities: external.count, external_identity_idps: idps.count, pending_links: pending.count };
    });
  }

  /**
   * M-A8 §3.2 (c) — the sign-in part of the account-retirement dependency check: the user's Cognito subject;
   * other users sharing one of the user's (provider, subject) pairs; other users holding a provider-recorded
   * link whose email snapshot is one of `emails` or one of the user's own link snapshots.
   */
  async retirementFacts(user_id: string, emails: readonly string[]): Promise<{ cognito_sub: string | null; links: number; shared_identity_users: number }> {
    const links = await this.prisma.externalIdentity.findMany({ where: { user_id }, select: { provider: true, provider_subject: true, email_snapshot: true }, orderBy: { created_at: 'asc' } });
    const cognito_sub = links.find((l) => l.provider === 'cognito')?.provider_subject ?? null;
    const sameSubject =
      links.length === 0
        ? 0
        : await this.prisma.externalIdentity.count({ where: { user_id: { not: user_id }, OR: links.map((l) => ({ provider: l.provider, provider_subject: l.provider_subject })) } });
    const all = [...new Set([...emails.map((e) => e.trim().toLowerCase()), ...links.map((l) => (l.email_snapshot ?? '').trim().toLowerCase())].filter((e) => e !== ''))];
    const rows =
      all.length === 0
        ? [{ n: 0 }]
        : await this.prisma.$queryRaw<Array<{ n: bigint | number }>>`
            SELECT count(DISTINCT e.user_id) AS n FROM "auth_storage"."ExternalIdentity" e
              JOIN "auth_storage"."ExternalIdentityIdp" p ON p.external_identity_id = e.id
             WHERE e.user_id <> ${user_id}::uuid AND lower(e.email_snapshot) = ANY(${all}::text[])`;
    return { cognito_sub, links: links.length, shared_identity_users: sameSubject + Number(rows[0]?.n ?? 0) };
  }

  // ── verified-email evidence (Sign W2 rule 1 and M-A15 §3.2, through auth-service's signed routes) ──

  /**
   * W2 rule 1 — the created_at of the user's EARLIEST federated link (a recorded provider in
   * EMAIL_PROVING_IDPS) whose email snapshot equals `email` (both lower(btrim)), or null. The caller passes the
   * account's CURRENT email (org-service's), so the answer is "this link proves the current account email".
   */
  async emailProvenAt(user_id: string, email: string): Promise<Date | null> {
    const normalized = email.trim().toLowerCase();
    if (normalized.length === 0) return null;
    const rows = await this.prisma.$queryRaw<Array<{ proven_at: Date | null }>>`
      SELECT min(e.created_at) AS proven_at
        FROM "auth_storage"."ExternalIdentity" e
        JOIN "auth_storage"."ExternalIdentityIdp" p ON p.external_identity_id = e.id
       WHERE e.user_id = ${user_id}::uuid
         AND p.idp IN ('google', 'microsoft', 'apple')
         AND e.email_snapshot IS NOT NULL
         AND lower(btrim(e.email_snapshot)) = ${normalized}`;
    return rows[0]?.proven_at ?? null;
  }

  /** M-A15 §3.2 (a) — which of `user_ids` hold such a federated link for `email` (sorted, distinct). */
  async usersWithFederatedEmailLink(user_ids: readonly string[], email: string): Promise<string[]> {
    const normalized = email.trim().toLowerCase();
    const ids = [...new Set(user_ids)];
    if (normalized.length === 0 || ids.length === 0) return [];
    const rows = await this.prisma.$queryRaw<Array<{ user_id: string }>>`
      SELECT DISTINCT e.user_id::text AS user_id
        FROM "auth_storage"."ExternalIdentity" e
        JOIN "auth_storage"."ExternalIdentityIdp" p ON p.external_identity_id = e.id
       WHERE e.user_id = ANY(${ids}::uuid[])
         AND p.idp IN ('google', 'microsoft', 'apple')
         AND e.email_snapshot IS NOT NULL
         AND lower(btrim(e.email_snapshot)) = ${normalized}
       ORDER BY 1`;
    return rows.map((r) => r.user_id);
  }

  // ── proven account linking (Apple Go-Live A1) ──

  /** L-2 — record a denied sign-in's identity; returns the one-time handle. L-8: expired rows are cleaned up. */
  async createPendingLink(
    input: { provider: string; provider_subject: string; idp: string; email_snapshot: string | null; reason: PendingLinkReason; matched_user_id: string | null },
    now: Date = new Date(),
  ): Promise<{ handle: string; expires_at: Date }> {
    await this.prisma.pendingIdentityLink.deleteMany({ where: { expires_at: { lt: new Date(now.getTime() - PENDING_LINK_RETENTION_MS) } } });
    const handle = randomBytes(HANDLE_BYTES).toString('base64url');
    const expires_at = new Date(now.getTime() + PENDING_LINK_TTL_MS);
    await this.prisma.pendingIdentityLink.create({
      data: {
        id: uuidv7(),
        handle_hash: hashLinkHandle(handle),
        provider: input.provider,
        provider_subject: input.provider_subject,
        idp: input.idp,
        email_snapshot: input.email_snapshot,
        reason: input.reason,
        matched_user_id: input.reason === 'idp_identity_conflict' ? input.matched_user_id : null,
        expires_at,
      },
    });
    return { handle, expires_at };
  }

  async findPendingByHandle(handle: string): Promise<PendingIdentityRow | null> {
    return this.prisma.pendingIdentityLink.findUnique({
      where: { handle_hash: hashLinkHandle(handle) },
      select: {
        id: true, provider: true, provider_subject: true, idp: true, email_snapshot: true, matched_user_id: true, expires_at: true, consumed_at: true,
        code_hash: true, code_expires_at: true, code_attempts: true, code_target_user_id: true, code_last_sent_at: true, code_send_count: true,
      },
    });
  }

  /** Codes sent to an account across its pending links since `since` (the per-account daily budget). */
  async codeSendsToAccountSince(user_id: string, since: Date): Promise<number> {
    const agg = await this.prisma.pendingIdentityLink.aggregate({ _sum: { code_send_count: true }, where: { code_target_user_id: user_id, code_last_sent_at: { gt: since } } });
    return agg._sum.code_send_count ?? 0;
  }

  /**
   * Store a newly issued code, conditional on the send count read before (a concurrent start cannot issue two
   * codes on one count). True when written.
   */
  async recordPendingCode(args: { id: string; read_send_count: number; code_hash: string; code_expires_at: Date; target_user_id: string; now: Date }): Promise<boolean> {
    const n = await this.prisma.pendingIdentityLink.updateMany({
      where: { id: args.id, consumed_at: null, code_send_count: args.read_send_count },
      data: {
        code_hash: args.code_hash,
        code_expires_at: args.code_expires_at,
        code_attempts: 0,
        code_target_user_id: args.target_user_id,
        code_last_sent_at: args.now,
        code_send_count: { increment: 1 },
      },
    });
    return n.count === 1;
  }

  /** A wrong code: one more attempt; returns the attempts now on record. */
  async incrementPendingAttempts(id: string): Promise<number> {
    const r = await this.prisma.pendingIdentityLink.update({ where: { id }, data: { code_attempts: { increment: 1 } }, select: { code_attempts: true } });
    return r.code_attempts;
  }

  /** Single use: the first caller to set consumed_at wins; null for an unknown, used or expired handle. */
  async consumePending(handle: string, now: Date): Promise<ConsumedPendingIdentity | null> {
    const rows = await this.prisma.$queryRaw<ConsumedPendingIdentity[]>`
      UPDATE "auth_storage"."PendingIdentityLink" SET "consumed_at" = ${now}
      WHERE "handle_hash" = ${hashLinkHandle(handle)} AND "consumed_at" IS NULL AND "expires_at" > ${now}
      RETURNING "provider", "provider_subject", "idp", "email_snapshot"`;
    return rows[0] ?? null;
  }

  /**
   * L-5 — the attach write. One attach at a time per user (advisory lock), so two concurrent attaches of the
   * same provider cannot both pass the idp_already_linked check. The refusal order is the one IdentityLinkService
   * used: user_inactive, identity_already_linked, idp_already_linked, idp_not_permitted_for_tenant — the
   * org-service facts (`policy`) are read by the caller before the transaction.
   */
  async attach(input: { user_id: string; provider: string; provider_subject: string; idp: string; email_snapshot: string | null; policy: AttachPolicy }): Promise<AttachWriteOutcome> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(input.user_id)}))`;
        if (input.policy === 'user_inactive') return { ok: false, reason: 'user_inactive' } as const;
        const taken = await tx.externalIdentity.findUnique({
          where: { provider_provider_subject: { provider: input.provider, provider_subject: input.provider_subject } },
          select: { id: true },
        });
        if (taken !== null) return { ok: false, reason: 'identity_already_linked' } as const;
        const held = await tx.$queryRaw<{ idp: string }[]>`
          SELECT p.idp FROM "auth_storage"."ExternalIdentityIdp" p
          JOIN "auth_storage"."ExternalIdentity" e ON e.id = p.external_identity_id
          WHERE e.user_id = ${input.user_id}::uuid AND p.idp = ${input.idp}`;
        if (held.length > 0) return { ok: false, reason: 'idp_already_linked' } as const;
        if (input.policy === 'idp_not_permitted_for_tenant') return { ok: false, reason: 'idp_not_permitted_for_tenant' } as const;
        const link = await tx.externalIdentity.create({
          data: { id: uuidv7(), provider: input.provider, provider_subject: input.provider_subject, user_id: input.user_id, email_snapshot: input.email_snapshot },
          select: { id: true },
        });
        await tx.externalIdentityIdp.create({ data: { external_identity_id: link.id, idp: input.idp } });
        return { ok: true, link_id: link.id } as const;
      });
    } catch (err) {
      if (isUniqueViolation(err)) return { ok: false, reason: 'identity_already_linked' };
      throw err;
    }
  }

  /** L-4 — the user's links with a recorded provider, oldest first. */
  async listSignInMethods(user_id: string): Promise<Array<{ idp: string; email_snapshot: string | null; linked_at: Date }>> {
    return this.prisma.$queryRaw<{ idp: string; email_snapshot: string | null; linked_at: Date }[]>`
      SELECT p.idp, e.email_snapshot, e.created_at AS linked_at
      FROM "auth_storage"."ExternalIdentity" e
      JOIN "auth_storage"."ExternalIdentityIdp" p ON p.external_identity_id = e.id
      WHERE e.user_id = ${user_id}::uuid
      ORDER BY e.created_at ASC, e.id ASC`;
  }

  /**
   * L-4 / L-5 — remove the user's links recorded for `idp`. The last remaining method (counting a legacy link
   * without a recorded provider) is never removed. Same lock as attach.
   */
  async removeSignInMethod(user_id: string, idp: string): Promise<RemoveMethodWriteOutcome> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey(user_id)}))`;
      const links = await tx.externalIdentity.findMany({ where: { user_id }, select: { id: true, provider: true, provider_subject: true } });
      const recorded = await tx.externalIdentityIdp.findMany({ where: { external_identity_id: { in: links.map((l) => l.id) } }, select: { external_identity_id: true, idp: true } });
      const matchIds = new Set(recorded.filter((r) => r.idp === idp).map((r) => r.external_identity_id));
      const matching = links.filter((l) => matchIds.has(l.id));
      if (matching.length === 0) return { ok: false, reason: 'sign_in_method_not_found' } as const;
      if (links.length - matching.length < 1) return { ok: false, reason: 'last_sign_in_method' } as const;
      await tx.externalIdentity.deleteMany({ where: { id: { in: matching.map((l) => l.id) } } });
      return { ok: true, removed: matching } as const;
    });
  }
}
