import { signTemplateBodyDigest, verifyEsignServiceRequest } from '@aramo/documents-contracts';
import { SIGNUP_SMS_PATH } from '@aramo/identity-contracts';
import { describe, expect, it, vi } from 'vitest';

import { SignServiceSignupSmsSender, signupSmsSenderFromEnv } from '../app/signup/sign-service-signup-sms.js';

// PHONE-AT-SIGNUP-1 (LOCKED 31706c5d) B1 / P-1 option 1 — signup's (org-service since D-7(b) D-5) client of sign-service's
// internal signup-SMS route: signed (aramo-sign-s2s-v1, SIGN_SIGNUP_SMS_SECRET), the body bound by
// body_sha256, fail closed. Bound only while SIGN_SIGNUP_PHONE_VERIFY=1 (A8).

const SECRET = 'test-signup-sms-secret';
const NOW_SEC = 1_765_000_000;
const ENV = { SIGN_SIGNUP_SMS_SECRET: SECRET, SIGN_SERVICE_URL: 'http://sign-service:3003/' };

function recorder(answer: { ok?: boolean; status?: number; body?: unknown } = {}) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetchImpl = vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
    calls.push({ url, headers: init.headers, body: init.body });
    return { ok: answer.ok ?? true, status: answer.status ?? 200, json: async () => answer.body ?? {} };
  });
  return { calls, fetchImpl };
}

describe('PHONE-AT-SIGNUP-1 B1 — the signup SMS client', () => {
  it('signs each request so sign-service’s verifier accepts it, with the body bound by body_sha256', async () => {
    const r = recorder({ body: { reachable: true } });
    const sender = new SignServiceSignupSmsSender(ENV, r.fetchImpl as never, () => NOW_SEC);
    expect(await sender.reachable('+12025550101')).toBe(true);
    const call = r.calls[0]!;
    const u = new URL(call.url);
    expect(`${u.origin}${u.pathname}`).toBe(`http://sign-service:3003${SIGNUP_SMS_PATH}/reach`);
    expect(u.searchParams.get('body_sha256')).toBe(signTemplateBodyDigest(JSON.parse(call.body)));
    expect(
      verifyEsignServiceRequest({
        method: 'POST',
        path: u.pathname,
        rawQuery: u.search.slice(1),
        timestampHeader: call.headers['x-aramo-sign-s2s-timestamp'],
        signatureHeader: call.headers['x-aramo-sign-s2s-signature'],
        secret: SECRET,
        nowSec: NOW_SEC,
      }),
    ).toEqual({ ok: true });
  });

  it('sendCode: passes the code through and maps the outcome; any failure is ‘failed’ (never throws)', async () => {
    const ok = recorder({ body: { outcome: 'sent' } });
    const input = { to_e164: '+12025550101', code: '482913', ttl_minutes: 10, reference: 'signup:a' };
    expect(await new SignServiceSignupSmsSender(ENV, ok.fetchImpl as never, () => NOW_SEC).sendCode(input)).toBe('sent');
    expect(JSON.parse(ok.calls[0]!.body)).toEqual(input);
    expect(await new SignServiceSignupSmsSender(ENV, recorder({ body: { outcome: 'opted_out' } }).fetchImpl as never).sendCode(input)).toBe('opted_out');
    expect(await new SignServiceSignupSmsSender(ENV, recorder({ body: { outcome: 'weird' } }).fetchImpl as never).sendCode(input)).toBe('failed');
    expect(await new SignServiceSignupSmsSender(ENV, recorder({ ok: false, status: 401 }).fetchImpl as never).sendCode(input)).toBe('failed');
    expect(await new SignServiceSignupSmsSender({}, recorder().fetchImpl as never).sendCode(input)).toBe('failed');
  });

  it('reachable fails closed: no secret or a refused request throws (the caller answers “try again”)', async () => {
    const none = recorder();
    await expect(new SignServiceSignupSmsSender({}, none.fetchImpl as never).reachable('+12025550101')).rejects.toThrow(/SIGN_SIGNUP_SMS_SECRET/);
    expect(none.fetchImpl).not.toHaveBeenCalled();
    await expect(new SignServiceSignupSmsSender(ENV, recorder({ ok: false, status: 503 }).fetchImpl as never).reachable('+12025550101')).rejects.toThrow(/HTTP 503/);
  });

  it('A8: bound only while SIGN_SIGNUP_PHONE_VERIFY=1', () => {
    expect(signupSmsSenderFromEnv({})).toBeNull();
    expect(signupSmsSenderFromEnv({ SIGN_SIGNUP_PHONE_VERIFY: '0', ...ENV })).toBeNull();
    expect(signupSmsSenderFromEnv({ SIGN_SIGNUP_PHONE_VERIFY: '1', ...ENV })).toBeInstanceOf(SignServiceSignupSmsSender);
  });
});
