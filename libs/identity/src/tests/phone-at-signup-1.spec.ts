import { describe, expect, it } from 'vitest';
import {
  awsSmsServes,
  signupPhoneStep,
  signupPhoneVerifyEnabled,
  smsAwsCountries,
} from '@aramo/identity-contracts';

import { SignupRequestRepository } from '../lib/signup-request.repository.js';

// PHONE-AT-SIGNUP-1 (LOCKED 31706c5d) — identity's part: the rule (A1), the switch (A8), the
// AWS SMS countries (B2), the Business owner's phone code store (A3) and the send-time waiver
// that never sends an account to review (B3). In-memory Prisma fakes; a fixed clock.

const NOW = new Date('2026-12-10T12:00:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

describe('A1 / A8 / B2 — the rule, the switch and the countries', () => {
  it('the switch is on only when exactly 1', () => {
    expect(signupPhoneVerifyEnabled({})).toBe(false);
    expect(signupPhoneVerifyEnabled({ SIGN_SIGNUP_PHONE_VERIFY: 'true' })).toBe(false);
    expect(signupPhoneVerifyEnabled({ SIGN_SIGNUP_PHONE_VERIFY: ' 1 ' })).toBe(true);
  });

  it('the step for one number: off / verify / verified / unverified', () => {
    expect(signupPhoneStep({ enabled: false, reachable: true, verified: false })).toBe('off');
    expect(signupPhoneStep({ enabled: true, reachable: true, verified: false })).toBe('verify');
    expect(signupPhoneStep({ enabled: true, reachable: true, verified: true })).toBe('verified');
    expect(signupPhoneStep({ enabled: true, reachable: false, verified: false })).toBe('unverified');
  });

  it('the AWS countries: default US, never "all", never IN; the region decides (a Canadian +1 is not US)', () => {
    expect(smsAwsCountries({})).toEqual(['US']);
    expect(smsAwsCountries({ SIGN_SMS_AWS_COUNTRIES: ' , x, 123' })).toEqual(['US']);
    expect(smsAwsCountries({ SIGN_SMS_AWS_COUNTRIES: 'us, CA, us, IN' })).toEqual(['US', 'CA']);
    expect(awsSmsServes('+12025550101', ['US'])).toBe(true);
    expect(awsSmsServes('+14165550123', ['US'])).toBe(false);
    expect(awsSmsServes('+18765550123', ['US'])).toBe(false);
    expect(awsSmsServes('+919876543210', ['US', 'IN'])).toBe(false);
    expect(awsSmsServes('not-a-number', ['US'])).toBe(false);
  });
});

// ── A3 — the Business owner's phone code (SignupRequestRepository) ────────────────

type Req = Record<string, unknown> & { id: string };

function signupPrisma(rows: Req[]) {
  const apply = (r: Req, data: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(data)) {
      if (v !== null && typeof v === 'object' && !(v instanceof Date) && 'increment' in (v as object)) r[k] = (r[k] as number) + (v as { increment: number }).increment;
      else r[k] = v;
    }
  };
  const signupRequest = {
    findUnique: async ({ where }: { where: { id: string } }) => {
      const r = rows.find((x) => x.id === where.id);
      return r === undefined ? null : { ...r };
    },
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const r = rows.find((x) => x.id === where.id) as Req;
      apply(r, data);
      return { ...r };
    },
    aggregate: async ({ where }: { where: { owner_phone_e164: string; id: { not: string }; phone_otp_window_start: { gt: Date } } }) => ({
      _sum: {
        phone_otp_sends: rows
          .filter((r) => r.owner_phone_e164 === where.owner_phone_e164 && r.id !== where.id.not && r.phone_otp_window_start instanceof Date && r.phone_otp_window_start > where.phone_otp_window_start.gt)
          .reduce((n, r) => n + (r.phone_otp_sends as number), 0),
      },
    }),
  };
  const tx = { signupRequest };
  return { ...tx, $transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx) };
}

const req = (over: Partial<Req> = {}): Req => ({
  id: 'req-1',
  status: 'PENDING',
  owner_phone_e164: null,
  phone_verified_at: null,
  phone_otp_hash: null,
  phone_otp_expires_at: null,
  phone_otp_attempts: 0,
  phone_otp_last_sent_at: null,
  phone_otp_window_start: null,
  phone_otp_sends: 0,
  ...over,
});

describe('A3 — the Business owner’s phone code', () => {
  it('records the number; a different number drops an earlier verification; a closed request is refused', async () => {
    const rows = [req({ owner_phone_e164: '+12025550101', phone_verified_at: NOW, phone_otp_hash: 'h' })];
    const repo = new SignupRequestRepository(signupPrisma(rows) as never);
    expect(await repo.setOwnerPhone('req-1', '+12025550101', NOW)).toBe(true);
    expect(rows[0]!.phone_verified_at).toEqual(NOW);
    expect(await repo.setOwnerPhone('req-1', '+12125551234', NOW)).toBe(true);
    expect(rows[0]).toMatchObject({ owner_phone_e164: '+12125551234', phone_verified_at: null, phone_otp_hash: null });
    rows[0]!.status = 'PROVISIONED';
    expect(await repo.setOwnerPhone('req-1', '+12025550101', NOW)).toBe(false);
  });

  it('issues a code (hash only), enforces the 60 s gap and 5 a day to the number across requests, and a correct code verifies', async () => {
    const rows = [req({ owner_phone_e164: '+12025550101' }), req({ id: 'req-0', owner_phone_e164: '+12025550101', phone_otp_window_start: at(-3_600_000), phone_otp_sends: 4 })];
    const repo = new SignupRequestRepository(signupPrisma(rows) as never);
    const first = await repo.startOwnerPhoneCode('req-1', NOW);
    expect(first.ok).toBe(true);
    const code = first.ok ? first.code : '';
    expect(code).toMatch(/^\d{6}$/);
    expect(rows[0]!.phone_otp_hash).not.toContain(code);
    // 4 earlier codes to this number on another request + 1 here = 5 a day: no more.
    expect(await repo.startOwnerPhoneCode('req-1', at(61_000))).toEqual({ ok: false, reason: 'rate_limited' });
    const wrong = code === '000000' ? '111111' : '000000';
    expect(await repo.verifyOwnerPhoneCode('req-1', wrong, at(1_000))).toEqual({ outcome: 'mismatch', attempts_remaining: 4 });
    expect(await repo.verifyOwnerPhoneCode('req-1', code, at(2_000))).toEqual({ outcome: 'ok' });
    expect(rows[0]!.phone_verified_at).toEqual(at(2_000));
  });

  it('the 60 s gap applies to a single request; no number on file is not open', async () => {
    const rows = [req({ owner_phone_e164: '+12025550101' })];
    const repo = new SignupRequestRepository(signupPrisma(rows) as never);
    expect((await repo.startOwnerPhoneCode('req-1', NOW)).ok).toBe(true);
    expect(await repo.startOwnerPhoneCode('req-1', at(30_000))).toEqual({ ok: false, reason: 'rate_limited' });
    expect((await repo.startOwnerPhoneCode('req-1', at(61_000))).ok).toBe(true);
    const none = new SignupRequestRepository(signupPrisma([req()]) as never);
    expect(await none.startOwnerPhoneCode('req-1', NOW)).toEqual({ ok: false, reason: 'not_open' });
  });
});

// ── B3 (the send-time phone step) moved with PersonalRiskService to libs/sign (D-7(b) S4b):
//    libs/sign/src/tests/phone-at-signup-1-b3.spec.ts
