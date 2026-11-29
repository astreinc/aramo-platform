import { createHash, randomBytes } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { PrismaService } from './prisma/prisma.service.js';

// AUTH-SIGNIN-1 Amendment A1 (LOCKED) A1-3.4 — the single-use sign-in hand-back.
// The central relay issues a random 256-bit code (only its SHA-256 is stored) for a
// resolved principal; the organization host redeems it ONCE within 60 seconds, bound
// to its own host, the tenant, the consumer and the browser-binding nonce. The
// consumption is one conditional UPDATE (the PortalLoginToken pattern), so two
// concurrent redemptions cannot both succeed.

export const HANDBACK_TTL_MS = 60 * 1000;

export interface HandbackIssue {
  readonly nonce_hash: string;
  readonly target_host: string;
  readonly context_id: string;
  readonly consumer_type: string;
  readonly principal_id: string;
  readonly return_to: string | null;
}

export interface HandbackRedeemed {
  readonly principal_id: string;
  readonly context_id: string;
  readonly consumer_type: string;
  readonly return_to: string | null;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

@Injectable()
export class HandbackCodeService {
  constructor(private readonly prisma: PrismaService) {}

  /** Store a hand-back and return the plaintext code (shown once, in the redirect only). */
  async issue(input: HandbackIssue, now: Date = new Date()): Promise<string> {
    const code = randomBytes(32).toString('base64url');
    // Expired rows are pruned on the way (no sweeper needed for a 60 s ledger).
    await this.prisma.authHandbackCode.deleteMany({ where: { expires_at: { lt: new Date(now.getTime() - HANDBACK_TTL_MS) } } });
    await this.prisma.authHandbackCode.create({
      data: {
        code_hash: sha256Hex(code),
        nonce_hash: input.nonce_hash,
        target_host: input.target_host,
        context_id: input.context_id,
        consumer_type: input.consumer_type,
        principal_id: input.principal_id,
        return_to: input.return_to,
        expires_at: new Date(now.getTime() + HANDBACK_TTL_MS),
      },
    });
    return code;
  }

  /**
   * Consume a code exactly once. null unless EVERY binding matches: the code, the
   * browser nonce, the host and tenant it was issued for, the consumer, unexpired
   * and unused.
   */
  async redeem(
    input: { code: string; nonce: string; target_host: string; context_id: string; consumer_type: string },
    now: Date = new Date(),
  ): Promise<HandbackRedeemed | null> {
    if (input.code.length < 20 || input.code.length > 200 || input.nonce.length < 20 || input.nonce.length > 200) return null;
    const code_hash = sha256Hex(input.code);
    const where = {
      code_hash,
      nonce_hash: sha256Hex(input.nonce),
      target_host: input.target_host,
      context_id: input.context_id,
      consumer_type: input.consumer_type,
      consumed_at: null,
      expires_at: { gt: now },
    };
    const res = await this.prisma.authHandbackCode.updateMany({ where, data: { consumed_at: now } });
    if (res.count !== 1) return null;
    const row = await this.prisma.authHandbackCode.findUnique({ where: { code_hash } });
    if (row === null) return null;
    return { principal_id: row.principal_id, context_id: row.context_id, consumer_type: row.consumer_type, return_to: row.return_to };
  }
}
