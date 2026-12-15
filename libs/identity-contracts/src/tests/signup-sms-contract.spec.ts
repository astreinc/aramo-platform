import { describe, expect, it } from 'vitest';

import { SIGNUP_SMS_OUTCOMES, SIGNUP_SMS_PATH, SIGNUP_SMS_SECRET_ENV, maskPhone } from '../index.js';

// D-7(b) (LOCKED) D-5 — the signup-SMS wire contract and maskPhone moved here from libs/sign so org-service
// (which hosts signup) imports no Sign-owned lib. Same values, same masking as before the move.

describe('signup SMS contract (moved from libs/sign)', () => {
  it('keeps the route, the secret name and the outcomes', () => {
    expect(SIGNUP_SMS_PATH).toBe('/v1/sign/s2s/signup-sms');
    expect(SIGNUP_SMS_SECRET_ENV).toBe('SIGN_SIGNUP_SMS_SECRET');
    expect([...SIGNUP_SMS_OUTCOMES]).toEqual(['sent', 'opted_out', 'unreachable', 'failed']);
  });

  it('masks all but the first country digit and the last two digits', () => {
    expect(maskPhone('+14155550123')).toBe(`+1${'•'.repeat(8)}23`);
    expect(maskPhone('+14155550123')).not.toContain('555');
    expect(maskPhone('+123')).toBe('+••');
  });
});
