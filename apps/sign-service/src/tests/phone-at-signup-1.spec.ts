import type { Request } from 'express';
import { AramoError } from '@aramo/common';
import { signEsignServiceRequest, signTemplateBodyDigest } from '@aramo/documents-contracts';
import { SIGNUP_SMS_PATH } from '@aramo/identity-contracts';
import { phoneHash } from '@aramo/sign';
import { VERIFICATION_CODE_SMS_TEXT, verificationCodeSmsText } from '@aramo/sign-client';
import { describe, expect, it, vi } from 'vitest';

import { AwsEndUserMessagingSmsAdapter, RoutingOutboundMessaging, awsSmsConfigFromEnv, smsText } from '../app/messaging/messaging-adapters.js';
import { SignupSmsController, SignupSmsService } from '../app/messaging/signup-sms.controller.js';

// PHONE-AT-SIGNUP-1 (LOCKED 31706c5d) — sign-service side.
//   B2  the AWS sender texts only SIGN_SMS_AWS_COUNTRIES (default US; a Canadian or Caribbean +1
//       is not US; never +91).
//   A6  the account verification code text is the one shared text (the 10DLC campaign sample).
//   B1  the internal signup-SMS route: signed (aramo-sign-s2s-v1, SIGN_SIGNUP_SMS_SECRET) with the
//       body bound by body_sha256; one country rule, the one opt-out list, the code never stored.

const US = '+12025550101';
const CA = '+14165550123';
const JM = '+18765550123';
const GB = '+442079460958';
const IN = '+919876543210';
const SECRET = 'test-signup-sms-secret';
const NOW_SEC = 1_765_000_000;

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
    expect(text).toBe('Your Aramo Sign verification code is 482913. It expires in 10 minutes. Do not share it.');
    expect(text).toBe(verificationCodeSmsText('482913', 10));
    expect(VERIFICATION_CODE_SMS_TEXT).toContain('{code}');
  });
});

function sms(over: { canSend?: (to: string) => boolean; outcome?: 'sent' | 'opted_out' | 'failed' } = {}) {
  return {
    channels: new Set(['SMS']),
    canSend: vi.fn((_c: string, to: string) => (over.canSend ?? ((n: string) => n.startsWith('+1202')))(to)),
    send: vi.fn(async () =>
      over.outcome === 'failed'
        ? { outcome: 'failed', provider: 'aws', error_code: 'x' }
        : over.outcome === 'opted_out'
          ? { outcome: 'opted_out', provider: 'aws' }
          : { outcome: 'sent', provider: 'aws', provider_message_id: 'm-1' },
    ),
  };
}

function service(over: { optedOut?: boolean; port?: ReturnType<typeof sms> | null } = {}) {
  const repo = { isOptedOut: vi.fn(async () => over.optedOut === true) };
  const port = over.port === null ? undefined : (over.port ?? sms());
  return { svc: new SignupSmsService(repo as never, port as never), repo, port };
}

/** A request as platform-admin's client signs it (SignServiceSignupSmsSender). */
function signed(op: 'reach' | 'send', body: object, opts: { secret?: string; tamper?: object; nowSec?: number } = {}): { req: Request; body: object } {
  const url = `http://sign-service:3003${SIGNUP_SMS_PATH}/${op}?body_sha256=${signTemplateBodyDigest(body)}`;
  const headers = signEsignServiceRequest({ method: 'POST', url, secret: opts.secret ?? SECRET, nowSec: opts.nowSec ?? NOW_SEC });
  const u = new URL(url);
  return { req: { method: 'POST', originalUrl: `${u.pathname}${u.search}`, url: `${u.pathname}${u.search}`, headers } as unknown as Request, body: opts.tamper ?? body };
}

const ENV = { SIGN_SIGNUP_SMS_SECRET: SECRET };

async function statusOf(fn: () => unknown): Promise<number | 'ok'> {
  try {
    await fn();
    return 'ok';
  } catch (err) {
    if (err instanceof AramoError) return err.statusCode;
    throw err;
  }
}

describe('PHONE-AT-SIGNUP-1 B1 — the internal signup-SMS route', () => {
  it('authenticates platform-admin’s signed request with the exact body it signed', async () => {
    const { svc } = service();
    const ok = signed('reach', { to_e164: US });
    expect(await statusOf(() => svc.authenticate(ok.req, ok.body, 'r', ENV, NOW_SEC))).toBe('ok');
    const tampered = signed('send', { to_e164: US, code: '111111', ttl_minutes: 10, reference: 'signup:a' }, { tamper: { to_e164: GB, code: '111111', ttl_minutes: 10, reference: 'signup:a' } });
    expect(await statusOf(() => svc.authenticate(tampered.req, tampered.body, 'r', ENV, NOW_SEC))).toBe(401);
    const wrongKey = signed('reach', { to_e164: US }, { secret: 'another-secret' });
    expect(await statusOf(() => svc.authenticate(wrongKey.req, wrongKey.body, 'r', ENV, NOW_SEC))).toBe(401);
    const stale = signed('reach', { to_e164: US }, { nowSec: NOW_SEC - 3600 });
    expect(await statusOf(() => svc.authenticate(stale.req, stale.body, 'r', ENV, NOW_SEC))).toBe(401);
    const unsigned = { req: { method: 'POST', originalUrl: `${SIGNUP_SMS_PATH}/reach`, url: `${SIGNUP_SMS_PATH}/reach`, headers: {} } as unknown as Request, body: { to_e164: US } };
    expect(await statusOf(() => svc.authenticate(unsigned.req, unsigned.body, 'r', ENV, NOW_SEC))).toBe(401);
    // No secret configured: 503 always (never served unauthenticated).
    expect(await statusOf(() => svc.authenticate(ok.req, ok.body, 'r', {}, NOW_SEC))).toBe(503);
  });

  it('reach: the configured providers’ answer (no SMS provider = not reachable)', () => {
    expect(service().svc.reachable(US)).toBe(true);
    expect(service().svc.reachable(CA)).toBe(false);
    expect(service({ port: null }).svc.reachable(US)).toBe(false);
  });

  it('send: the code goes out as an OTP (the shared text); the opt-out list and unreachable numbers are never texted', async () => {
    const ok = service();
    expect(await ok.svc.send({ to_e164: US, code: '482913', ttl_minutes: 10, reference: 'signup:a' })).toBe('sent');
    expect(ok.port?.send).toHaveBeenCalledWith({ channel: 'SMS', purpose: 'OTP', to_e164: US, variables: { code: '482913', ttl_minutes: 10 }, reference: 'signup:a' });

    const stopped = service({ optedOut: true });
    expect(await stopped.svc.send({ to_e164: US, code: '482913', ttl_minutes: 10, reference: 'signup:a' })).toBe('opted_out');
    expect(stopped.repo.isOptedOut).toHaveBeenCalledWith(phoneHash(US), 'SMS');
    expect(stopped.port?.send).not.toHaveBeenCalled();

    const far = service();
    expect(await far.svc.send({ to_e164: CA, code: '482913', ttl_minutes: 10, reference: 'signup:a' })).toBe('unreachable');
    expect(far.port?.send).not.toHaveBeenCalled();

    expect(await service({ port: sms({ outcome: 'opted_out' }) }).svc.send({ to_e164: US, code: '1', ttl_minutes: 10, reference: 'r' })).toBe('opted_out');
    expect(await service({ port: sms({ outcome: 'failed' }) }).svc.send({ to_e164: US, code: '1', ttl_minutes: 10, reference: 'r' })).toBe('failed');
  });

  it('the controller validates the body after authenticating (E.164 exactly, 6-digit code, ttl, reference)', async () => {
    const prev = process.env['SIGN_SIGNUP_SMS_SECRET'];
    process.env['SIGN_SIGNUP_SMS_SECRET'] = SECRET;
    vi.useFakeTimers();
    vi.setSystemTime(NOW_SEC * 1000);
    try {
      const c = new SignupSmsController(service().svc);
      const reach = signed('reach', { to_e164: US });
      expect(c.reach(reach.req, 'r', reach.body)).toEqual({ reachable: true });
      const loose = signed('reach', { to_e164: '202 555 0101' });
      expect(await statusOf(() => c.reach(loose.req, 'r', loose.body))).toBe(400);
      const good = { to_e164: US, code: '482913', ttl_minutes: 10, reference: 'signup:a' };
      const send = signed('send', good);
      expect(await c.send(send.req, 'r', send.body)).toEqual({ outcome: 'sent' });
      for (const bad of [{ ...good, code: '12' }, { ...good, ttl_minutes: 0 }, { ...good, reference: '' }]) {
        const s = signed('send', bad);
        expect(await statusOf(() => c.send(s.req, 'r', s.body))).toBe(400);
      }
    } finally {
      vi.useRealTimers();
      if (prev === undefined) delete process.env['SIGN_SIGNUP_SMS_SECRET'];
      else process.env['SIGN_SIGNUP_SMS_SECRET'] = prev;
    }
  });
});
