import { Logger } from '@nestjs/common';
import { signEsignServiceRequest, signTemplateBodyDigest, SIGN_TEMPLATE_BODY_DIGEST_PARAM } from '@aramo/documents-contracts';
import {
  signupPhoneVerifyEnabled,
  type SignupSmsOutcome,
  type SignupSmsSender,
} from '@aramo/identity-contracts';
import {
  SIGNUP_SMS_OUTCOMES,
  SIGNUP_SMS_PATH,
  SIGNUP_SMS_SECRET_ENV,
  type SignupSmsReachResponse,
  type SignupSmsSendResponse,
} from '@aramo/sign';

// PHONE-AT-SIGNUP-1 (LOCKED 31706c5d) B1 / P-1 option 1 — signup's binding of the one-sender
// port: sign-service's internal route (compose-internal SIGN_SERVICE_URL), signed with the
// aramo-sign-s2s-v1 scheme keyed by SIGN_SIGNUP_SMS_SECRET, the body bound by `body_sha256`.
// The code itself is generated, hashed and checked here (identity); sign-service only texts it.
// Fail closed: no secret / sign-service down ⇒ `reachable` throws (the caller answers "try
// again", never skips the step) and `sendCode` answers 'failed'. The code is never logged.

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const TIMEOUT_MS = 5_000;

export class SignServiceSignupSmsSender implements SignupSmsSender {
  private readonly log = new Logger('SignupSms');

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private readonly nowSec: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  private async post<T>(op: 'reach' | 'send', body: object): Promise<T> {
    const secret = this.env[SIGNUP_SMS_SECRET_ENV];
    if (secret === undefined || secret === '') throw new Error(`signup SMS not attempted: ${SIGNUP_SMS_SECRET_ENV} is not configured`);
    const base = (this.env['SIGN_SERVICE_URL'] ?? 'http://localhost:3003').replace(/\/+$/, '');
    const url = `${base}${SIGNUP_SMS_PATH}/${op}?${SIGN_TEMPLATE_BODY_DIGEST_PARAM}=${signTemplateBodyDigest(body)}`;
    const headers = signEsignServiceRequest({ method: 'POST', url, secret, nowSec: this.nowSec() });
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`signup SMS ${op} refused: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async reachable(to_e164: string): Promise<boolean> {
    const r = await this.post<SignupSmsReachResponse>('reach', { to_e164 });
    return r.reachable === true;
  }

  async sendCode(input: { to_e164: string; code: string; ttl_minutes: number; reference: string }): Promise<SignupSmsOutcome> {
    try {
      const r = await this.post<SignupSmsSendResponse>('send', input);
      return (SIGNUP_SMS_OUTCOMES as readonly string[]).includes(r.outcome) ? r.outcome : 'failed';
    } catch (err) {
      this.log.warn(`signup code not sent: ${(err as Error).message}`);
      return 'failed';
    }
  }
}

/**
 * The SIGNUP_SMS_SENDER binding: the sign-service route while the switch is on (A8), else null
 * (signup behaves exactly as before). A switch without its secret is logged at start-up; every
 * check then fails closed ("try again"), never skipping the step.
 */
export function signupSmsSenderFromEnv(env: NodeJS.ProcessEnv = process.env): SignupSmsSender | null {
  if (!signupPhoneVerifyEnabled(env)) return null;
  if ((env[SIGNUP_SMS_SECRET_ENV] ?? '') === '') {
    new Logger('SignupSms').error(`SIGN_SIGNUP_PHONE_VERIFY=1 but ${SIGNUP_SMS_SECRET_ENV} is not set: signup phone checks will fail until it is`);
  }
  return new SignServiceSignupSmsSender(env);
}
