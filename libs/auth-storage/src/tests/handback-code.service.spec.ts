import { describe, expect, it, vi } from 'vitest';

import { HANDBACK_TTL_MS, HandbackCodeService, sha256Hex } from '../lib/handback-code.service.js';
import type { PrismaService } from '../lib/prisma/prisma.service.js';

// AUTH-SIGNIN-1 Amendment A1 (LOCKED) A1-3.4 — the single-use hand-back ledger: only
// hashes are stored; redemption is ONE conditional update binding every field.

const ISSUE = { nonce_hash: sha256Hex('N'.repeat(43)), target_host: 'manjal.aramo.ai', context_id: 'ctx', consumer_type: 'org', principal_id: 'user', return_to: '/org/roles' };

function prisma(count = 1) {
  const row = { principal_id: 'user', context_id: 'ctx', consumer_type: 'org', return_to: '/org/roles' };
  return {
    authHandbackCode: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      create: vi.fn(async () => undefined),
      updateMany: vi.fn(async () => ({ count })),
      findUnique: vi.fn(async () => row),
    },
  };
}

describe('HandbackCodeService', () => {
  it('issues a 256-bit code and stores only its hash, expiring in 60 s', async () => {
    const p = prisma();
    const now = new Date('2026-11-29T10:00:00Z');
    const code = await new HandbackCodeService(p as unknown as PrismaService).issue(ISSUE, now);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const data = (p.authHandbackCode.create.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data['code_hash']).toBe(sha256Hex(code));
    expect(JSON.stringify(data)).not.toContain(code);
    expect(data['expires_at']).toEqual(new Date(now.getTime() + HANDBACK_TTL_MS));
  });

  it('redeems once, binding the code, nonce, host, tenant, consumer, unused and unexpired', async () => {
    const p = prisma();
    const now = new Date();
    const out = await new HandbackCodeService(p as unknown as PrismaService).redeem({ code: 'C'.repeat(43), nonce: 'N'.repeat(43), target_host: 'manjal.aramo.ai', context_id: 'ctx', consumer_type: 'org' }, now);
    expect(out).toEqual({ principal_id: 'user', context_id: 'ctx', consumer_type: 'org', return_to: '/org/roles' });
    expect(p.authHandbackCode.updateMany).toHaveBeenCalledWith({
      where: { code_hash: sha256Hex('C'.repeat(43)), nonce_hash: sha256Hex('N'.repeat(43)), target_host: 'manjal.aramo.ai', context_id: 'ctx', consumer_type: 'org', consumed_at: null, expires_at: { gt: now } },
      data: { consumed_at: now },
    });
  });

  it('a second (or mismatched) redemption gets nothing', async () => {
    const svc = new HandbackCodeService(prisma(0) as unknown as PrismaService);
    expect(await svc.redeem({ code: 'C'.repeat(43), nonce: 'N'.repeat(43), target_host: 'x', context_id: 'ctx', consumer_type: 'org' })).toBeNull();
    expect(await svc.redeem({ code: 'short', nonce: 'N'.repeat(43), target_host: 'x', context_id: 'ctx', consumer_type: 'org' })).toBeNull();
  });
});
