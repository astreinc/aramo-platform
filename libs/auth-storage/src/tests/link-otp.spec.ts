import { describe, expect, it } from 'vitest';

import {
  LINK_OTP_MAX_ATTEMPTS,
  checkLinkOtp,
  generateLinkOtp,
  hashLinkOtp,
  mayResendLinkOtp,
} from '../lib/link-otp.js';
import { hashLinkHandle } from '../lib/sign-in-link.repository.js';

// Apple Go-Live Amendment A1 (LOCKED) L-4 — pure units. Moved from libs/identity (apple-go-live-idp.spec.ts)
// with the sign-in link tables (Aramo-D7b-Identity-Behind-Org-Contracts-Directive-v1_0-LOCKED R-5, S4b part 2).

describe('A1 L-4 (b) — link email code', () => {
  const now = new Date('2026-11-08T12:00:00Z');
  const later = new Date(now.getTime() + 60_000);
  it('6 digits; hash bound to the link', () => {
    const code = generateLinkOtp();
    expect(code).toMatch(/^\d{6}$/);
    expect(hashLinkOtp('link-a', code)).not.toBe(hashLinkOtp('link-b', code));
  });
  it('ok / mismatch / expired / exhausted / none', () => {
    const state = { hash: hashLinkOtp('l', '123456'), expires_at: later, attempts: 0 };
    expect(checkLinkOtp(state, 'l', '123456', now)).toBe('ok');
    expect(checkLinkOtp(state, 'l', ' 123456 ', now)).toBe('ok');
    expect(checkLinkOtp(state, 'l', '654321', now)).toBe('mismatch');
    expect(checkLinkOtp(state, 'other', '123456', now)).toBe('mismatch');
    expect(checkLinkOtp(state, 'l', 'abc', now)).toBe('mismatch');
    expect(checkLinkOtp({ ...state, expires_at: now }, 'l', '123456', now)).toBe('expired');
    expect(checkLinkOtp({ ...state, attempts: LINK_OTP_MAX_ATTEMPTS }, 'l', '123456', now)).toBe('exhausted');
    // No code issued (unknown email at start) is counted, then exhausted like any other.
    expect(checkLinkOtp({ hash: null, expires_at: null, attempts: 0 }, 'l', '123456', now)).toBe('none');
    expect(checkLinkOtp({ hash: null, expires_at: null, attempts: 5 }, 'l', '123456', now)).toBe('exhausted');
  });
  it('resend: 60 s gap and at most 5 sends', () => {
    expect(mayResendLinkOtp({ last_sent_at: null, sends: 0, now })).toBe(true);
    expect(mayResendLinkOtp({ last_sent_at: new Date(now.getTime() - 59_000), sends: 1, now })).toBe(false);
    expect(mayResendLinkOtp({ last_sent_at: new Date(now.getTime() - 60_000), sends: 1, now })).toBe(true);
    expect(mayResendLinkOtp({ last_sent_at: null, sends: 5, now })).toBe(false);
  });
  it('the handle is stored only as its SHA-256 (base64url)', () => {
    const h = hashLinkHandle('Q'.repeat(43));
    expect(h).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h).not.toContain('QQQQ');
  });
});
