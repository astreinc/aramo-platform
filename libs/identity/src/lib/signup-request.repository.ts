import { Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';

import {
  PERSONAL_OTP_MAX_ATTEMPTS,
  PERSONAL_OTP_MAX_SENDS_PER_DAY,
  PERSONAL_OTP_TTL_MS,
  checkPersonalOtp,
  generatePersonalOtp,
  hashPersonalOtp,
  mayResendPersonalOtp,
} from './personal/personal-otp.js';
import { PrismaService } from './prisma/prisma.service.js';

// Aramo Sign launch — the self-service signup request store (provisioning
// integrity). Rows hold only the sha256 of the emailed token. The status machine:
//   PENDING ─claim→ PROVISIONING ─→ PROVISIONED
//                       └──────────→ FAILED ─claim→ PROVISIONING (retry, until expiry)
//   PENDING | FAILED ─(newer request for the same email)→ SUPERSEDED
// A claim is a compare-and-set, so two concurrent completions never provision
// twice; a PROVISIONING row whose holder died is reclaimable after STALE_MS.

export const SIGNUP_PROVISIONING_STALE_MS = 10 * 60 * 1000;

export interface SignupRequestRow {
  id: string;
  email: string;
  organization_name: string;
  display_name: string | null;
  product: string;
  expires_at: Date;
  status: string;
  tenant_id: string | null;
  owner_user_id: string | null;
  failure_code: string | null;
  attempts: number;
  terms_ref: string | null;
  // PHONE-AT-SIGNUP-1 (LOCKED) A3 — the owner's mobile number and its code (SHA-256 only).
  owner_phone_e164: string | null;
  phone_verified_at: Date | null;
  phone_otp_hash: string | null;
  phone_otp_expires_at: Date | null;
  phone_otp_attempts: number;
  phone_otp_last_sent_at: Date | null;
  phone_otp_window_start: Date | null;
  phone_otp_sends: number;
  created_at: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The code is bound to the request AND the number it was sent to. */
function ownerPhoneCodeSubject(id: string, phone_e164: string): string {
  return `signup:${id}:${phone_e164}`;
}

export type OwnerPhoneCodeStart = { ok: true; code: string } | { ok: false; reason: 'rate_limited' | 'not_open' };
export type OwnerPhoneCodeCheck =
  | { outcome: 'ok' }
  | { outcome: 'mismatch'; attempts_remaining: number }
  | { outcome: 'expired' | 'exhausted' | 'none' };

@Injectable()
export class SignupRequestRepository {
  constructor(private readonly prisma: PrismaService) {}

  async countSince(email: string, since: Date): Promise<number> {
    return this.prisma.signupRequest.count({ where: { email, created_at: { gte: since } } });
  }

  async latestForEmail(email: string): Promise<SignupRequestRow | null> {
    return this.prisma.signupRequest.findFirst({ where: { email }, orderBy: { created_at: 'desc' } });
  }

  /** A new request supersedes the email's open (PENDING / FAILED) ones. */
  async create(input: {
    email: string;
    organization_name: string;
    display_name: string | null;
    token_hash: string;
    expires_at: Date;
    terms_ref: string | null;
    now: Date;
  }): Promise<SignupRequestRow> {
    return this.prisma.$transaction(async (tx) => {
      await tx.signupRequest.updateMany({
        where: { email: input.email, status: { in: ['PENDING', 'FAILED'] } },
        data: { status: 'SUPERSEDED', updated_at: input.now },
      });
      return tx.signupRequest.create({
        data: {
          id: uuidv7(),
          email: input.email,
          organization_name: input.organization_name,
          display_name: input.display_name,
          token_hash: input.token_hash,
          expires_at: input.expires_at,
          terms_ref: input.terms_ref,
          created_at: input.now,
          updated_at: input.now,
        },
      });
    });
  }

  async findByTokenHash(token_hash: string): Promise<SignupRequestRow | null> {
    return this.prisma.signupRequest.findUnique({ where: { token_hash } });
  }

  /** CAS: take the request for provisioning. False when someone else holds it or it is done/expired. */
  async claim(id: string, now: Date): Promise<boolean> {
    const stale = new Date(now.getTime() - SIGNUP_PROVISIONING_STALE_MS);
    const n = await this.prisma.signupRequest.updateMany({
      where: {
        id,
        expires_at: { gt: now },
        OR: [{ status: { in: ['PENDING', 'FAILED'] } }, { status: 'PROVISIONING', updated_at: { lt: stale } }],
      },
      data: { status: 'PROVISIONING', attempts: { increment: 1 }, failure_code: null, updated_at: now },
    });
    if (n.count === 1) {
      await this.prisma.signupRequest.updateMany({ where: { id, verified_at: null }, data: { verified_at: now } });
    }
    return n.count === 1;
  }

  async markProvisioned(id: string, tenant_id: string, owner_user_id: string, now: Date): Promise<void> {
    await this.prisma.signupRequest.update({
      where: { id },
      data: { status: 'PROVISIONED', tenant_id, owner_user_id, failure_code: null, updated_at: now },
    });
  }

  // ── PHONE-AT-SIGNUP-1 (LOCKED) A3 — the owner's mobile number ──────────────────

  /**
   * Record the owner's number on an open request (PENDING / FAILED). A different number
   * than the one on file drops any earlier verification and code. False when the request
   * is no longer open.
   */
  async setOwnerPhone(id: string, phone_e164: string, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const cur = await tx.signupRequest.findUnique({ where: { id } });
      if (cur === null || !['PENDING', 'FAILED'].includes(cur.status)) return false;
      if (cur.owner_phone_e164 === phone_e164) return true;
      await tx.signupRequest.update({
        where: { id },
        data: {
          owner_phone_e164: phone_e164,
          phone_verified_at: null,
          phone_otp_hash: null,
          phone_otp_expires_at: null,
          phone_otp_attempts: 0,
          updated_at: now,
        },
      });
      return true;
    });
  }

  /**
   * Issue a code for the number on file (the caller texts it and never stores it). Limits as
   * Personal (personal-otp.ts): 60 s between codes, at most 5 a day for the request, and at
   * most 5 a day to the number across Business requests.
   */
  async startOwnerPhoneCode(id: string, now: Date): Promise<OwnerPhoneCodeStart> {
    return this.prisma.$transaction(async (tx) => {
      const cur = await tx.signupRequest.findUnique({ where: { id } });
      if (cur === null || !['PENDING', 'FAILED'].includes(cur.status) || cur.owner_phone_e164 === null) return { ok: false, reason: 'not_open' };
      const windowOpen = cur.phone_otp_window_start !== null && now.getTime() - cur.phone_otp_window_start.getTime() < DAY_MS;
      const sends = windowOpen ? cur.phone_otp_sends : 0;
      const others = await tx.signupRequest.aggregate({
        _sum: { phone_otp_sends: true },
        where: { owner_phone_e164: cur.owner_phone_e164, id: { not: id }, phone_otp_window_start: { gt: new Date(now.getTime() - DAY_MS) } },
      });
      const toNumber = sends + (others._sum.phone_otp_sends ?? 0);
      if (toNumber >= PERSONAL_OTP_MAX_SENDS_PER_DAY || !mayResendPersonalOtp({ last_sent_at: cur.phone_otp_last_sent_at, sends_last_24h: sends, now })) {
        return { ok: false, reason: 'rate_limited' };
      }
      const code = generatePersonalOtp();
      await tx.signupRequest.update({
        where: { id },
        data: {
          phone_otp_hash: hashPersonalOtp(ownerPhoneCodeSubject(id, cur.owner_phone_e164), 'phone', code),
          phone_otp_expires_at: new Date(now.getTime() + PERSONAL_OTP_TTL_MS),
          phone_otp_attempts: 0,
          phone_otp_last_sent_at: now,
          phone_otp_window_start: windowOpen ? cur.phone_otp_window_start : now,
          phone_otp_sends: sends + 1,
          updated_at: now,
        },
      });
      return { ok: true, code };
    });
  }

  /** Check the owner's code. A correct code records phone_verified_at (the ONLY path that sets it). */
  async verifyOwnerPhoneCode(id: string, code: unknown, now: Date): Promise<OwnerPhoneCodeCheck> {
    return this.prisma.$transaction(async (tx) => {
      const cur = await tx.signupRequest.findUnique({ where: { id } });
      if (cur === null || !['PENDING', 'FAILED'].includes(cur.status) || cur.owner_phone_e164 === null) return { outcome: 'none' };
      const outcome = checkPersonalOtp(
        { hash: cur.phone_otp_hash, expires_at: cur.phone_otp_expires_at, attempts: cur.phone_otp_attempts },
        ownerPhoneCodeSubject(id, cur.owner_phone_e164),
        'phone',
        code,
        now,
      );
      if (outcome === 'mismatch') {
        await tx.signupRequest.update({ where: { id }, data: { phone_otp_attempts: { increment: 1 } } });
        return { outcome, attempts_remaining: Math.max(0, PERSONAL_OTP_MAX_ATTEMPTS - cur.phone_otp_attempts - 1) };
      }
      if (outcome !== 'ok') return { outcome };
      await tx.signupRequest.update({
        where: { id },
        data: { phone_verified_at: now, phone_otp_hash: null, phone_otp_expires_at: null, phone_otp_attempts: 0, updated_at: now },
      });
      return { outcome: 'ok' };
    });
  }

  async markFailed(id: string, failure_code: string, now: Date): Promise<void> {
    await this.prisma.signupRequest.updateMany({
      where: { id, status: 'PROVISIONING' },
      data: { status: 'FAILED', failure_code: failure_code.slice(0, 100), updated_at: now },
    });
  }
}
