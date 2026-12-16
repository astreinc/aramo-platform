import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';

import type { FormPauseReason, FormPresetRole, FormStatus } from './form-rules.js';

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED (b4154667) R-1 — the Forms tables (sign schema only). Every
// read and write is filtered by tenant (and by form for responses / codes). No respondent PII is
// stored: emails are kept only as hashes bound to the form.

export interface SignFormRow {
  id: string;
  tenant_id: string;
  owner_user_id: string;
  name: string;
  template_ref: string;
  template_version_ref: string;
  respondent_role_key: string;
  preset_recipients: FormPresetRole[];
  preset_cc: FormPresetRole[];
  preset_values: Record<string, string>;
  routing_mode: 'PARALLEL' | 'SEQUENTIAL';
  max_responses: number;
  responses_used: number;
  valid_until: Date | null;
  duplicate_window_days: number;
  status: FormStatus;
  pause_reason: FormPauseReason | null;
  paused_notice_at: Date | null;
  link_nonce: string;
  created_at: Date;
  updated_at: Date;
}

export interface SignFormCreate {
  id?: string;
  tenant_id: string;
  owner_user_id: string;
  name: string;
  template_ref: string;
  template_version_ref: string;
  respondent_role_key: string;
  preset_recipients: readonly FormPresetRole[];
  preset_cc: readonly FormPresetRole[];
  preset_values: Readonly<Record<string, string>>;
  routing_mode: 'PARALLEL' | 'SEQUENTIAL';
  max_responses: number;
  valid_until: Date | null;
  duplicate_window_days: number;
  link_nonce: string;
  link_token_hash: string;
}

export interface SignFormSettings {
  name?: string;
  max_responses?: number;
  valid_until?: Date | null;
  duplicate_window_days?: number;
  preset_recipients?: readonly FormPresetRole[];
  preset_cc?: readonly FormPresetRole[];
  preset_values?: Readonly<Record<string, string>>;
  routing_mode?: 'PARALLEL' | 'SEQUENTIAL';
}

export interface SignFormResponseRow {
  id: string;
  envelope_id: string | null;
  state: 'VERIFYING' | 'SIGNING' | 'DONE' | 'ABANDONED';
  created_at: Date;
  envelope_status: string | null;
}

export interface SignFormChallengeRow {
  id: string;
  code_hash: string;
  status: string;
  attempts: number;
  expires_at: Date;
  created_at: Date;
}

function presets(v: unknown): FormPresetRole[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    return typeof o['role_key'] === 'string' && typeof o['name'] === 'string' && typeof o['email'] === 'string'
      ? [{ role_key: o['role_key'], name: o['name'], email: o['email'] }]
      : [];
  });
}

function values(v: unknown): Record<string, string> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (typeof x === 'string') out[k] = x;
  return out;
}

type RawForm = Omit<SignFormRow, 'preset_recipients' | 'preset_cc' | 'preset_values' | 'routing_mode' | 'status' | 'pause_reason'> & {
  preset_recipients: unknown;
  preset_cc: unknown;
  preset_values: unknown;
  routing_mode: string;
  status: string;
  pause_reason: string | null;
};

function toRow(r: RawForm): SignFormRow {
  return {
    ...r,
    preset_recipients: presets(r.preset_recipients),
    preset_cc: presets(r.preset_cc),
    preset_values: values(r.preset_values),
    routing_mode: r.routing_mode === 'PARALLEL' ? 'PARALLEL' : 'SEQUENTIAL',
    status: r.status as FormStatus,
    pause_reason: r.pause_reason as FormPauseReason | null,
  };
}

const FORM_SELECT = {
  id: true,
  tenant_id: true,
  owner_user_id: true,
  name: true,
  template_ref: true,
  template_version_ref: true,
  respondent_role_key: true,
  preset_recipients: true,
  preset_cc: true,
  preset_values: true,
  routing_mode: true,
  max_responses: true,
  responses_used: true,
  valid_until: true,
  duplicate_window_days: true,
  status: true,
  pause_reason: true,
  paused_notice_at: true,
  link_nonce: true,
  created_at: true,
  updated_at: true,
} as const;

@Injectable()
export class SignFormRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ── Forms ──────────────────────────────────────────────────────────────────

  async create(input: SignFormCreate): Promise<SignFormRow> {
    const row = await this.prisma.signForm.create({
      data: {
        id: input.id ?? randomUUID(),
        tenant_id: input.tenant_id,
        owner_user_id: input.owner_user_id,
        name: input.name,
        template_ref: input.template_ref,
        template_version_ref: input.template_version_ref,
        respondent_role_key: input.respondent_role_key,
        preset_recipients: [...input.preset_recipients] as unknown as object,
        preset_cc: [...input.preset_cc] as unknown as object,
        preset_values: { ...input.preset_values },
        routing_mode: input.routing_mode,
        max_responses: input.max_responses,
        valid_until: input.valid_until,
        duplicate_window_days: input.duplicate_window_days,
        link_nonce: input.link_nonce,
        link_token_hash: input.link_token_hash,
      },
      select: FORM_SELECT,
    });
    return toRow(row as RawForm);
  }

  /** The tenant's forms (owner = only that user's; undefined = all, for ENVELOPE_MANAGE_ALL). */
  async list(tenant_id: string, owner_user_id: string | undefined): Promise<SignFormRow[]> {
    const rows = await this.prisma.signForm.findMany({
      where: { tenant_id, ...(owner_user_id !== undefined ? { owner_user_id } : {}) },
      orderBy: { created_at: 'desc' },
      select: FORM_SELECT,
      take: 500,
    });
    return rows.map((r) => toRow(r as RawForm));
  }

  async get(tenant_id: string, id: string): Promise<SignFormRow | null> {
    const row = await this.prisma.signForm.findFirst({ where: { tenant_id, id }, select: FORM_SELECT });
    return row === null ? null : toRow(row as RawForm);
  }

  async findByLinkHash(link_token_hash: string): Promise<SignFormRow | null> {
    const row = await this.prisma.signForm.findUnique({ where: { link_token_hash }, select: FORM_SELECT });
    return row === null ? null : toRow(row as RawForm);
  }

  async updateSettings(tenant_id: string, id: string, s: SignFormSettings): Promise<SignFormRow> {
    await this.prisma.signForm.updateMany({
      where: { tenant_id, id },
      data: {
        ...(s.name !== undefined ? { name: s.name } : {}),
        ...(s.max_responses !== undefined ? { max_responses: s.max_responses } : {}),
        ...(s.valid_until !== undefined ? { valid_until: s.valid_until } : {}),
        ...(s.duplicate_window_days !== undefined ? { duplicate_window_days: s.duplicate_window_days } : {}),
        ...(s.preset_recipients !== undefined ? { preset_recipients: [...s.preset_recipients] as unknown as object } : {}),
        ...(s.preset_cc !== undefined ? { preset_cc: [...s.preset_cc] as unknown as object } : {}),
        ...(s.preset_values !== undefined ? { preset_values: { ...s.preset_values } } : {}),
        ...(s.routing_mode !== undefined ? { routing_mode: s.routing_mode } : {}),
        updated_at: new Date(),
      },
    });
    return (await this.get(tenant_id, id)) as SignFormRow;
  }

  /** ACTIVE, PAUSED (with its reason) or CLOSED. A CLOSED form is final (the caller refuses reopening). */
  async setStatus(tenant_id: string, id: string, status: FormStatus, pause_reason: FormPauseReason | null): Promise<void> {
    await this.prisma.signForm.updateMany({
      where: { tenant_id, id, NOT: { status: 'CLOSED' } },
      data: { status, pause_reason: status === 'PAUSED' ? pause_reason : null, ...(status === 'ACTIVE' ? { paused_notice_at: null } : {}), updated_at: new Date() },
    });
  }

  /**
   * R-4 / R-5 / R-6 — the form pauses itself. Returns true when the publisher should be told now
   * (at most once a day per form).
   */
  async autoPause(tenant_id: string, id: string, reason: Exclude<FormPauseReason, 'manual'>, now: Date): Promise<boolean> {
    await this.prisma.signForm.updateMany({ where: { tenant_id, id, status: 'ACTIVE' }, data: { status: 'PAUSED', pause_reason: reason, updated_at: now } });
    const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const told = await this.prisma.signForm.updateMany({
      where: { tenant_id, id, OR: [{ paused_notice_at: null }, { paused_notice_at: { lt: cutoff } }] },
      data: { paused_notice_at: now },
    });
    return told.count > 0;
  }

  async replaceLink(tenant_id: string, id: string, link_nonce: string, link_token_hash: string): Promise<void> {
    await this.prisma.signForm.updateMany({ where: { tenant_id, id }, data: { link_nonce, link_token_hash, updated_at: new Date() } });
  }

  async repin(tenant_id: string, id: string, template_version_ref: string): Promise<void> {
    await this.prisma.signForm.updateMany({ where: { tenant_id, id }, data: { template_version_ref, updated_at: new Date() } });
  }

  /**
   * R-6 / R-7 — take one response slot under the row's own condition (ACTIVE, under the limit, not
   * expired). false = no slot (the caller refuses). Released by {@link releaseSlot} on failure.
   */
  async takeSlot(tenant_id: string, id: string, now: Date): Promise<boolean> {
    const n = await this.prisma.$executeRawUnsafe(
      `UPDATE "sign"."SignForm" SET responses_used = responses_used + 1, updated_at = $3
        WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'ACTIVE'
          AND responses_used < max_responses AND (valid_until IS NULL OR valid_until > $3)`,
      tenant_id,
      id,
      now,
    );
    return n > 0;
  }

  async releaseSlot(tenant_id: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE "sign"."SignForm" SET responses_used = GREATEST(responses_used - 1, 0) WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenant_id,
      id,
    );
  }

  // ── Responses ──────────────────────────────────────────────────────────────

  /** The latest response from this email that reached signing (the duplicate window). */
  async lastResponseAt(form_id: string, email_hash: string): Promise<Date | null> {
    const r = await this.prisma.signFormResponse.findFirst({
      where: { form_id, email_hash, state: { in: ['SIGNING', 'DONE'] } },
      orderBy: { created_at: 'desc' },
      select: { created_at: true },
    });
    return r?.created_at ?? null;
  }

  async createResponse(input: { tenant_id: string; form_id: string; email_hash: string; envelope_id: string }): Promise<string> {
    const id = randomUUID();
    await this.prisma.signFormResponse.create({ data: { id, tenant_id: input.tenant_id, form_id: input.form_id, email_hash: input.email_hash, envelope_id: input.envelope_id, state: 'SIGNING' } });
    return id;
  }

  async responses(tenant_id: string, form_id: string, limit = 200): Promise<SignFormResponseRow[]> {
    const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string; envelope_id: string | null; state: string; created_at: Date; envelope_status: string | null }>>(
      `SELECT r.id::text AS id, r.envelope_id::text AS envelope_id, r.state, r.created_at, e.status AS envelope_status
         FROM "sign"."SignFormResponse" r
         LEFT JOIN "sign"."SignatureEnvelope" e ON e.id = r.envelope_id AND e.tenant_id = r.tenant_id
        WHERE r.tenant_id = $1::uuid AND r.form_id = $2::uuid
        ORDER BY r.created_at DESC
        LIMIT $3`,
      tenant_id,
      form_id,
      limit,
    );
    return rows.map((r) => ({ ...r, state: r.state as SignFormResponseRow['state'] }));
  }

  /** R-4 — "via form": the form each of these envelopes came from (absent = not from a form). */
  async formsOfEnvelopes(tenant_id: string, envelope_ids: readonly string[]): Promise<Map<string, { form_id: string; name: string }>> {
    if (envelope_ids.length === 0) return new Map();
    const rows = await this.prisma.$queryRawUnsafe<Array<{ envelope_id: string; form_id: string; name: string }>>(
      `SELECT r.envelope_id::text AS envelope_id, f.id::text AS form_id, f.name
         FROM "sign"."SignFormResponse" r JOIN "sign"."SignForm" f ON f.id = r.form_id
        WHERE r.tenant_id = $1::uuid AND r.envelope_id = ANY($2::uuid[])`,
      tenant_id,
      [...envelope_ids],
    );
    return new Map(rows.map((r) => [r.envelope_id, { form_id: r.form_id, name: r.name }]));
  }

  /**
   * R-7 — housekeeping: a response whose envelope finished is DONE; a response whose envelope
   * ended without completing is ABANDONED. Returns the number of rows changed.
   */
  async settleResponses(now: Date): Promise<number> {
    const done = await this.prisma.$executeRawUnsafe(
      `UPDATE "sign"."SignFormResponse" r SET state = 'DONE', updated_at = $1
         FROM "sign"."SignatureEnvelope" e
        WHERE e.id = r.envelope_id AND e.tenant_id = r.tenant_id AND r.state = 'SIGNING' AND e.status = 'COMPLETED'`,
      now,
    );
    const ended = await this.prisma.$executeRawUnsafe(
      `UPDATE "sign"."SignFormResponse" r SET state = 'ABANDONED', updated_at = $1
         FROM "sign"."SignatureEnvelope" e
        WHERE e.id = r.envelope_id AND e.tenant_id = r.tenant_id AND r.state = 'SIGNING'
          AND e.status IN ('DECLINED', 'VOIDED', 'EXPIRED')`,
      now,
    );
    return done + ended;
  }

  /** R-7 — a response row with no envelope (none is ever written today) or a stale code row goes. */
  async deleteStaleChallenges(before: Date): Promise<number> {
    const c = await this.prisma.signFormEmailChallenge.deleteMany({ where: { created_at: { lt: before } } });
    const r = await this.prisma.signFormResponse.deleteMany({ where: { envelope_id: null, created_at: { lt: before } } });
    return c.count + r.count;
  }

  // ── Email codes (before any envelope exists) ───────────────────────────────

  async codesSentForFormSince(form_id: string, since: Date): Promise<number> {
    return this.prisma.signFormEmailChallenge.count({ where: { form_id, created_at: { gte: since }, NOT: { status: 'WITHDRAWN' } } });
  }

  /** Newest first: this email's codes for this form since `since` (the per-email send rules). */
  async codeHistory(form_id: string, email_hash: string, since: Date): Promise<Array<{ created_at: Date }>> {
    return this.prisma.signFormEmailChallenge.findMany({
      where: { form_id, email_hash, created_at: { gte: since }, NOT: { status: 'WITHDRAWN' } },
      orderBy: { created_at: 'desc' },
      select: { created_at: true },
    });
  }

  async createChallenge(input: { id: string; tenant_id: string; form_id: string; email_hash: string; code_hash: string; expires_at: Date; now: Date }): Promise<void> {
    // A new code replaces any still-active one for this email (only the newest can be entered).
    await this.prisma.$transaction([
      this.prisma.signFormEmailChallenge.updateMany({ where: { form_id: input.form_id, email_hash: input.email_hash, status: 'ACTIVE' }, data: { status: 'EXPIRED' } }),
      this.prisma.signFormEmailChallenge.create({
        data: { id: input.id, tenant_id: input.tenant_id, form_id: input.form_id, email_hash: input.email_hash, code_hash: input.code_hash, expires_at: input.expires_at, created_at: input.now },
      }),
    ]);
  }

  async withdrawChallenge(id: string): Promise<void> {
    await this.prisma.signFormEmailChallenge.updateMany({ where: { id, status: 'ACTIVE' }, data: { status: 'WITHDRAWN' } });
  }

  async activeChallenge(form_id: string, email_hash: string): Promise<SignFormChallengeRow | null> {
    return this.prisma.signFormEmailChallenge.findFirst({
      where: { form_id, email_hash, status: 'ACTIVE' },
      orderBy: { created_at: 'desc' },
      select: { id: true, code_hash: true, status: true, attempts: true, expires_at: true, created_at: true },
    });
  }

  /**
   * One attempt at a code, compare-and-set on the attempts the caller read (a concurrent attempt
   * loses: false). VERIFIED / LOCKED / EXPIRED end the challenge; MISMATCH counts the attempt.
   */
  async recordAttempt(input: { id: string; expected_attempts: number; outcome: 'VERIFIED' | 'MISMATCH' | 'LOCKED' | 'EXPIRED'; now: Date }): Promise<boolean> {
    const data =
      input.outcome === 'VERIFIED'
        ? { status: 'VERIFIED', verified_at: input.now, attempts: input.expected_attempts + 1 }
        : input.outcome === 'EXPIRED'
          ? { status: 'EXPIRED' }
          : input.outcome === 'LOCKED'
            ? { status: 'LOCKED', attempts: input.expected_attempts + 1 }
            : { attempts: input.expected_attempts + 1 };
    const r = await this.prisma.signFormEmailChallenge.updateMany({ where: { id: input.id, status: 'ACTIVE', attempts: input.expected_attempts }, data });
    return r.count > 0;
  }
}
