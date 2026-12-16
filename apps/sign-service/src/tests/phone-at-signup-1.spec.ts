import { VERIFICATION_CODE_SMS_TEXT, verificationCodeSmsText } from '@aramo/identity-contracts';
import { describe, expect, it, vi } from 'vitest';

import { AwsEndUserMessagingSmsAdapter, RoutingOutboundMessaging, awsSmsConfigFromEnv, smsText } from '../app/messaging/messaging-adapters.js';

// PHONE-AT-SIGNUP-1 (LOCKED 31706c5d) — sign-service side.
//   B2  the AWS sender texts only SIGN_SMS_AWS_COUNTRIES (default US; a Canadian or Caribbean +1
//       is not US; never +91).
//   A6  the account verification code text is the one shared text (the 10DLC campaign sample).
//   (B1's internal signup-SMS route is retired by SIGNUP-SMS-ORG-1 R-5: org-service texts signup codes itself.)

const US = '+12025550101';
const CA = '+14165550123';
const JM = '+18765550123';
const GB = '+442079460958';
const IN = '+919876543210';

const aws = (countries?: readonly string[]) =>
  new AwsEndUserMessagingSmsAdapter({ region: 'us-east-1', origination_identity: 'pool-1', ...(countries === undefined ? {} : { countries }) }, { send: vi.fn() } as never);

describe('PHONE-AT-SIGNUP-1 B2 — the AWS sender texts the registered countries only', () => {
  it('default US: a US number yes; Canadian / Caribbean +1, UK and India no', () => {
    const a = aws();
    expect(a.canSend(US)).toBe(true);
    for (const n of [CA, JM, GB, IN]) expect(a.canSend(n)).toBe(false);
  });

  it('SIGN_SMS_AWS_COUNTRIES: read from the environment; empty / malformed = US; IN never served by AWS', () => {
    const cfg = (v: string | undefined) => awsSmsConfigFromEnv({ SIGN_SMS_AWS_ORIGINATION_IDENTITY: 'pool-1', SIGN_SMS_AWS_REGION: 'us-east-1', ...(v === undefined ? {} : { SIGN_SMS_AWS_COUNTRIES: v }) })?.countries;
    expect(cfg(undefined)).toEqual(['US']);
    expect(cfg('')).toEqual(['US']);
    expect(cfg('usa, 1, ')).toEqual(['US']);
    expect(cfg('us,ca')).toEqual(['US', 'CA']);
    expect(cfg('IN')).toEqual(['US']);
    expect(aws(['US', 'CA']).canSend(CA)).toBe(true);
    expect(aws(['US', 'CA']).canSend(JM)).toBe(false);
  });

  it('the routing port follows the country rule (every SMS caller asks this one check)', () => {
    const p = new RoutingOutboundMessaging({ SMS: [aws()] });
    expect(p.canSend('SMS', US)).toBe(true);
    expect(p.canSend('SMS', CA)).toBe(false);
  });
});

describe('PHONE-AT-SIGNUP-1 A6 — the one verification code text', () => {
  it('the OTP text is the shared text (the campaign sample): no link, no STOP line', () => {
    const text = smsText({ channel: 'SMS', purpose: 'OTP', to_e164: US, reference: 'r', variables: { code: '482913', ttl_minutes: 10 } });
    expect(text).toBe('Your Aramo verification code is 482913. It expires in 10 minutes. Do not share it.');
    expect(text).toBe(verificationCodeSmsText('482913', 10));
    expect(VERIFICATION_CODE_SMS_TEXT).toContain('{code}');
  });
});
