import { describe, expect, it, vi } from 'vitest';
import { type PrismaService, SIGN_ID_VERIFICATION_ATTEMPT_METER, SIGN_KBA_ATTEMPT_METER, SIGN_USAGE_UNITS, type SignUsageRecord } from '@aramo/sign';
import { METERED_UNIT_KEYS } from '@aramo/commerce-contracts';

import { SignMeteringUsageRecorder, usageSourceRef } from '../app/billing/sign-metering-usage-recorder.js';

// Sign usage metering (Amendment A3) — the ONE Sign usage port (SIGN_USAGE_RECORDER_PORT) bound to
// the commerce ledger via sign."UsageOutbox" (COMMERCE-OWNER-1 S5): dark while SIGN_USAGE_BILLING_ENABLED is unset, a pass-through with an
// opaque source reference when on, a refusal never thrown into the caller's flow.

const T = '0190dddd-0000-7000-8000-0000000000a1';
const AT = new Date('2026-11-10T12:00:00.000Z');
const SMS: SignUsageRecord = { tenant_id: T, unit: 'sign.sms_message', quantity: 1, idempotency_key: 'sign-message:d1', occurred_at: AT, envelope_id: 'env-1', provider: 'aws_sms' };

// A fake sign PrismaService: captures each outbox $executeRaw (template text + bound values).
function outbox(fail?: Error) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const prisma = {
    $executeRaw: vi.fn(async (t: TemplateStringsArray, ...values: unknown[]) => {
      if (fail !== undefined) throw fail;
      calls.push({ sql: t.join('?').replace(/\s+/g, ' ').trim(), values });
      return 1;
    }),
  };
  return { prisma: prisma as unknown as PrismaService, calls };
}

describe('SignMeteringUsageRecorder', () => {
  it('USG-1 the Sign usage units equal the metering registry (one port, one unit set); the ID / KBA meters are registry units', () => {
    expect([...SIGN_USAGE_UNITS]).toEqual([...METERED_UNIT_KEYS]);
    expect(SIGN_ID_VERIFICATION_ATTEMPT_METER).toBe('sign.id_verification');
    expect(SIGN_KBA_ATTEMPT_METER).toBe('sign.kba');
  });

  it('USG-2 dark: with the flag unset (or not exactly 1) nothing reaches the outbox', async () => {
    for (const env of [{}, { SIGN_USAGE_BILLING_ENABLED: '0' }, { SIGN_USAGE_BILLING_ENABLED: 'true' }]) {
      const { prisma, calls } = outbox();
      await new SignMeteringUsageRecorder(prisma, env).record(SMS);
      expect(calls).toEqual([]);
    }
  });

  it('USG-3 on: one sign."UsageOutbox" ledger row per usage record (COMMERCE-OWNER-1 F-3), keyed by the caller idempotency key, with an opaque source reference and no price', async () => {
    const { prisma, calls } = outbox();
    await new SignMeteringUsageRecorder(prisma, { SIGN_USAGE_BILLING_ENABLED: '1' }).record(SMS);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain('INSERT INTO sign."UsageOutbox"');
    expect(calls[0]?.sql).toContain("'ledger'");
    // event_id (fresh uuid v7), tenant, unit, quantity, occurred_at, idempotency key, source ref.
    expect(calls[0]?.values.slice(1)).toEqual([T, 'sign.sms_message', 1, AT, 'sign-message:d1', 'sign:envelope:env-1']);
    expect(usageSourceRef({ unit: 'sign.sms_otp' })).toBe('sign:unit:sign.sms_otp');
  });

  it('USG-4 a failed outbox write is logged, never thrown into the caller flow (ledger refusals are logged by the relay)', async () => {
    const { prisma } = outbox(new Error('db down'));
    await expect(new SignMeteringUsageRecorder(prisma, { SIGN_USAGE_BILLING_ENABLED: '1' }).record({ ...SMS, unit: 'sign.id_verification' })).resolves.toBeUndefined();
  });
});
