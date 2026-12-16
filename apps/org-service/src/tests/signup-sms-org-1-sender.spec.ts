import { Logger } from '@nestjs/common';
import type { SendTextMessageCommand } from '@aws-sdk/client-pinpoint-sms-voice-v2';
import { AWS_SMS_OPTED_OUT_REASON, maskPhone, verificationCodeSmsText } from '@aramo/identity-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgSignupSmsSender, orgSmsConfigFromEnv, signupSmsSenderFromEnv } from '../app/signup/org-signup-sms-sender.js';

// SIGNUP-SMS-ORG-1 (LOCKED c7ec0497) S2 — org-service's own signup SMS sender (R-1): AWS End User Messaging
// with its own principal, the shared text and send (R-4), the AWS opt-out list (D-1 (a)), the country rule
// (B2 / D-4), fail closed when unconfigured (R-6 / AC-4), and the code never logged.

const US = '+12025550101';
const CA = '+14165550123';
const IN = '+919876543210';
const CODE = '482913';
const INPUT = { to_e164: US, code: CODE, ttl_minutes: 10, reference: 'signup:req-1' };
const ENV = { ORG_SMS_AWS_ORIGINATION_IDENTITY: 'pool-aramo', ORG_SMS_AWS_REGION: 'us-east-1' };

function client(impl: () => Promise<{ MessageId?: string }>) {
  return { send: vi.fn(async (_cmd: SendTextMessageCommand) => impl()) };
}
const configured = (c: ReturnType<typeof client>, env: NodeJS.ProcessEnv = ENV) => new OrgSignupSmsSender(orgSmsConfigFromEnv(env), c);

let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
  }
});
afterEach(() => vi.restoreAllMocks());

describe('SIGNUP-SMS-ORG-1 S2 — sendCode', () => {
  it('sent: texts the shared Aramo code text from the origination identity, with its own client', async () => {
    const c = client(async () => ({ MessageId: 'm-1' }));
    expect(await configured(c).sendCode(INPUT)).toBe('sent');
    const cmd = c.send.mock.calls[0]![0];
    expect(cmd.input.MessageBody).toBe(verificationCodeSmsText(CODE, 10));
    expect(cmd.input.MessageBody).toBe('Your Aramo verification code is 482913. It expires in 10 minutes. Do not share it.');
    expect(cmd.input.OriginationIdentity).toBe('pool-aramo');
    expect(cmd.input.DestinationPhoneNumber).toBe(US);
    expect(cmd.input.MessageType).toBe('TRANSACTIONAL');
  });
  it('carries the configuration set when one is set', async () => {
    const c = client(async () => ({}));
    await configured(c, { ...ENV, ORG_SMS_AWS_CONFIGURATION_SET: 'aramo-sms' }).sendCode(INPUT);
    expect(c.send.mock.calls[0]![0].input.ConfigurationSetName).toBe('aramo-sms');
  });
  it("opted_out: AWS's account opt-out refusal (D-1 (a))", async () => {
    const c = client(async () => {
      throw Object.assign(new Error('opted out'), { Reason: AWS_SMS_OPTED_OUT_REASON });
    });
    expect(await configured(c).sendCode(INPUT)).toBe('opted_out');
  });
  it('failed: any other AWS refusal', async () => {
    const c = client(async () => {
      throw Object.assign(new Error('nope'), { name: 'ThrottlingException' });
    });
    expect(await configured(c).sendCode(INPUT)).toBe('failed');
  });
  it('unreachable: a country this sender does not serve (default US; a Canadian +1 and +91 are not)', async () => {
    const c = client(async () => ({}));
    expect(await configured(c).sendCode({ ...INPUT, to_e164: CA })).toBe('unreachable');
    expect(await configured(c).sendCode({ ...INPUT, to_e164: IN })).toBe('unreachable');
    expect(await configured(c, { ...ENV, SIGN_SMS_AWS_COUNTRIES: 'US,CA,IN' }).sendCode({ ...INPUT, to_e164: IN })).toBe('unreachable');
    expect(c.send).not.toHaveBeenCalled();
  });
  it('not configured: failed (never unreachable, which would skip the step)', async () => {
    expect(await new OrgSignupSmsSender(null).sendCode(INPUT)).toBe('failed');
    expect(await new OrgSignupSmsSender(orgSmsConfigFromEnv({ ORG_SMS_AWS_REGION: 'us-east-1' })).sendCode(INPUT)).toBe('failed');
  });
});

describe('SIGNUP-SMS-ORG-1 S2 — reachable', () => {
  it('is the country rule when configured', async () => {
    const s = configured(client(async () => ({})));
    expect(await s.reachable(US)).toBe(true);
    expect(await s.reachable(CA)).toBe(false);
    expect(await s.reachable(IN)).toBe(false);
  });
  it('fails closed when not configured: throws, so the caller answers "try again" (R-6 / AC-4)', async () => {
    await expect(new OrgSignupSmsSender(null).reachable(US)).rejects.toThrow(/ORG_SMS_AWS_ORIGINATION_IDENTITY/);
  });
  it('the region falls back to AWS_REGION', () => {
    expect(orgSmsConfigFromEnv({ ORG_SMS_AWS_ORIGINATION_IDENTITY: 'pool-aramo', AWS_REGION: 'us-east-1' })?.region).toBe('us-east-1');
    expect(orgSmsConfigFromEnv({ ORG_SMS_AWS_ORIGINATION_IDENTITY: 'pool-aramo' })).toBeNull();
  });
});

describe('SIGNUP-SMS-ORG-1 S2 — the switch (A8 / R-6)', () => {
  it('off: no sender (signup behaves exactly as before)', () => {
    expect(signupSmsSenderFromEnv({ ...ENV })).toBeNull();
    expect(signupSmsSenderFromEnv({ ...ENV, SIGN_SIGNUP_PHONE_VERIFY: 'true' })).toBeNull();
  });
  it('on without settings: a sender that fails closed, and a start-up error naming the settings', async () => {
    const s = signupSmsSenderFromEnv({ SIGN_SIGNUP_PHONE_VERIFY: '1' });
    expect(s).not.toBeNull();
    await expect(s!.reachable(US)).rejects.toThrow();
    expect(logged.some((l) => l.includes('ORG_SMS_AWS_ORIGINATION_IDENTITY'))).toBe(true);
  });
  it('on with settings: a configured sender', async () => {
    const s = signupSmsSenderFromEnv({ ...ENV, SIGN_SIGNUP_PHONE_VERIFY: '1' });
    expect(await s!.reachable(US)).toBe(true);
  });
});

describe('SIGNUP-SMS-ORG-1 S2 — the code is never logged', () => {
  it('in any outcome, logs carry the masked number only', async () => {
    const failing = client(async () => {
      throw Object.assign(new Error(`bad ${CODE}`), { name: 'ValidationException' });
    });
    await configured(failing).sendCode(INPUT);
    await configured(client(async () => ({ MessageId: 'm' }))).sendCode(INPUT);
    await new OrgSignupSmsSender(null).sendCode(INPUT);
    signupSmsSenderFromEnv({ ...ENV, SIGN_SIGNUP_PHONE_VERIFY: '1' });
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain(CODE);
      expect(line).not.toContain(US);
    }
    expect(logged.some((l) => l.includes(maskPhone(US)))).toBe(true);
  });
});
