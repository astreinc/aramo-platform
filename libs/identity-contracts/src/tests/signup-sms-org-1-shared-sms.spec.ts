import { SendTextMessageCommand } from '@aws-sdk/client-pinpoint-sms-voice-v2';
import { describe, expect, it, vi } from 'vitest';

import { AWS_SMS_OPTED_OUT_REASON, VERIFICATION_CODE_SMS_TEXT, sendAwsSms, verificationCodeSmsText, type AwsSmsSendClient } from '../index.js';

// SIGNUP-SMS-ORG-1 (LOCKED c7ec0497) R-4 + Amendment A1 (LOCKED 67b9c83b) — the shared pieces both senders use.

// The 10DLC campaign field values v2 (documents/Aramo-SMS-10DLC-Campaign-Field-Values-v2-SIGNUP-SMS-ORG-1-20261215.md),
// `messageSample1`, verbatim.
const CAMPAIGN_MESSAGE_SAMPLE_1 = 'Your Aramo verification code is 482913. It expires in 10 minutes. Do not share it.';

describe('A1-2 / AC-6 — the verification code text is the campaign sample', () => {
  it('equals messageSample1 with the code and ttl filled in', () => {
    expect(verificationCodeSmsText('482913', 10)).toBe(CAMPAIGN_MESSAGE_SAMPLE_1);
  });
  it('says Aramo, not Aramo Sign, and carries no link and no STOP line', () => {
    expect(VERIFICATION_CODE_SMS_TEXT).not.toContain('Aramo Sign');
    expect(VERIFICATION_CODE_SMS_TEXT).not.toMatch(/https?:|STOP/);
  });
});

const CONFIG = { region: 'us-east-1', origination_identity: 'pool-aramo', configuration_set: 'aramo-sms' };

function client(impl: (cmd: SendTextMessageCommand) => Promise<{ MessageId?: string }>): AwsSmsSendClient & { send: ReturnType<typeof vi.fn> } {
  return { send: vi.fn(impl) };
}

describe('R-4 — the one AWS send', () => {
  it('builds one TRANSACTIONAL SendTextMessage from the origination identity', async () => {
    const c = client(async () => ({ MessageId: 'm-1' }));
    const r = await sendAwsSms(c, CONFIG, { to_e164: '+12025550101', body: 'hello', reference: 'ref-1' });
    expect(r).toEqual({ outcome: 'sent', message_id: 'm-1' });
    const cmd = c.send.mock.calls[0]?.[0] as SendTextMessageCommand;
    expect(cmd.input).toEqual({
      DestinationPhoneNumber: '+12025550101',
      OriginationIdentity: 'pool-aramo',
      MessageBody: 'hello',
      MessageType: 'TRANSACTIONAL',
      ConfigurationSetName: 'aramo-sms',
      Context: { aramo_ref: 'ref-1' },
    });
  });
  it('leaves out the configuration set when none is configured', async () => {
    const c = client(async () => ({}));
    const r = await sendAwsSms(c, { region: 'us-east-1', origination_identity: 'pool-aramo' }, { to_e164: '+12025550101', body: 'x', reference: 'r' });
    expect(r).toEqual({ outcome: 'sent', message_id: null });
    expect((c.send.mock.calls[0]?.[0] as SendTextMessageCommand).input).not.toHaveProperty('ConfigurationSetName');
  });
  it("maps AWS's account opt-out refusal to opted_out (D-1 (a))", async () => {
    const c = client(async () => {
      throw Object.assign(new Error('opted out'), { name: 'ValidationException', Reason: AWS_SMS_OPTED_OUT_REASON });
    });
    expect(await sendAwsSms(c, CONFIG, { to_e164: '+12025550101', body: 'x', reference: 'r' })).toEqual({ outcome: 'opted_out' });
  });
  it('maps any other refusal to failed with a bounded error code, never the body', async () => {
    const c = client(async () => {
      throw Object.assign(new Error('Your Aramo verification code is 123456'), { name: 'ThrottlingException' });
    });
    const r = await sendAwsSms(c, CONFIG, { to_e164: '+12025550101', body: 'Your Aramo verification code is 123456', reference: 'r' });
    expect(r).toEqual({ outcome: 'failed', error_code: 'ThrottlingException' });
    expect(JSON.stringify(r)).not.toContain('123456');
  });
});
