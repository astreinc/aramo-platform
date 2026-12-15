import { Body, Controller, HttpCode, HttpStatus, Injectable, Logger, Optional, Inject, Post, Req, UseFilters } from '@nestjs/common';
import type { Request } from 'express';
import { AramoError, AramoExceptionFilter, RequestId } from '@aramo/common';
import {
  ESIGN_S2S_SIGNATURE_HEADER,
  ESIGN_S2S_TIMESTAMP_HEADER,
  SIGN_TEMPLATE_BODY_DIGEST_PARAM,
  signTemplateBodyDigest,
  verifyEsignServiceRequest,
} from '@aramo/documents-contracts';
import { normalizeE164 } from '@aramo/identity-contracts';
import {
  OUTBOUND_MESSAGING_PORT,
  SIGNUP_SMS_SECRET_ENV,
  SignMessagingRepository,
  maskPhone,
  phoneHash,
  type OutboundMessagingPort,
  type SignupSmsSendOutcome,
} from '@aramo/sign';

// PHONE-AT-SIGNUP-1 (LOCKED 31706c5d) B1 / ruling P-1 option 1 — the ONE sender for signup codes.
// platform-admin (where accounts are created) asks sign-service to check and text a number, so
// signup uses the same SMS providers, the same country rule (SIGN_SMS_AWS_COUNTRIES, B2), the
// same opt-out list (STOP) and the same AWS settings as the send-time phone step and signer
// texts. platform-admin generates, hashes and checks the code; this route only delivers it and
// never stores or logs it.
//
//   POST /v1/sign/s2s/signup-sms/reach?body_sha256=  { to_e164 }                → { reachable }
//   POST /v1/sign/s2s/signup-sms/send?body_sha256=   { to_e164, code, ttl_minutes, reference }
//                                                    → { outcome: sent | opted_out | unreachable | failed }
//
// Internal only: nginx routes no /v1/sign/s2s path. The caller signs the request with the
// aramo-sign-s2s-v1 scheme (method, exact path, query, timestamp; HMAC-SHA256, ±300 s) keyed by
// SIGN_SIGNUP_SMS_SECRET, and binds the body through the signed `body_sha256` query parameter
// (sha256 of the key-sorted JSON body), as the Documents template routes do. No secret: 503,
// always (never served unauthenticated). Logs carry the masked number only.

type SignupSmsOutcome = SignupSmsSendOutcome;

function firstHeader(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

@Injectable()
export class SignupSmsService {
  private readonly log = new Logger('SignupSms');

  constructor(
    private readonly repo: SignMessagingRepository,
    @Optional() @Inject(OUTBOUND_MESSAGING_PORT) private readonly sms?: OutboundMessagingPort,
  ) {}

  /** Authenticate the caller (platform-admin) and the exact body it signed. */
  authenticate(req: Request, body: unknown, requestId: string, env: NodeJS.ProcessEnv = process.env, nowSec = Math.floor(Date.now() / 1000)): void {
    const secret = env[SIGNUP_SMS_SECRET_ENV];
    if (secret === undefined || secret.length === 0) {
      throw new AramoError('ESIGN_SERVICE_AUTH_UNAVAILABLE', 'signup SMS authentication is not configured', 503, { requestId });
    }
    const raw = req.originalUrl ?? req.url;
    const q = raw.indexOf('?');
    const path = q === -1 ? raw : raw.slice(0, q);
    const rawQuery = q === -1 ? '' : raw.slice(q + 1);
    const verdict = verifyEsignServiceRequest({
      method: req.method,
      path,
      rawQuery,
      timestampHeader: firstHeader(req.headers[ESIGN_S2S_TIMESTAMP_HEADER]),
      signatureHeader: firstHeader(req.headers[ESIGN_S2S_SIGNATURE_HEADER]),
      secret,
      nowSec,
    });
    const digest = new URLSearchParams(rawQuery).get(SIGN_TEMPLATE_BODY_DIGEST_PARAM);
    if (!verdict.ok || digest === null || digest !== signTemplateBodyDigest(body ?? {})) {
      this.log.warn(`refused signup SMS request ${req.method} ${path}: ${verdict.ok ? 'BODY_DIGEST' : verdict.reason}`);
      throw new AramoError('AUTH_REQUIRED', 'signup SMS request signature required', 401, { requestId });
    }
  }

  /** B2 — can a configured provider text this number now (country rule + provider)? */
  reachable(to_e164: string): boolean {
    return this.sms !== undefined && this.sms.channels.has('SMS') && this.sms.canSend('SMS', to_e164);
  }

  async send(input: { to_e164: string; code: string; ttl_minutes: number; reference: string }): Promise<SignupSmsOutcome> {
    if (!this.reachable(input.to_e164) || this.sms === undefined) return 'unreachable';
    // The one opt-out list: a number that replied STOP to Aramo is never texted.
    if (await this.repo.isOptedOut(phoneHash(input.to_e164), 'SMS')) return 'opted_out';
    const res = await this.sms
      .send({
        channel: 'SMS',
        purpose: 'OTP',
        to_e164: input.to_e164,
        variables: { code: input.code, ttl_minutes: input.ttl_minutes },
        reference: input.reference,
      })
      .catch((err: unknown) => {
        this.log.warn(`signup code delivery failed: ${(err as Error).message}`);
        return { outcome: 'failed' as const, provider: 'unknown', error_code: 'exception' };
      });
    if (res.outcome === 'sent') return 'sent';
    if (res.outcome === 'opted_out') return 'opted_out';
    this.log.warn(`signup code not sent to ${maskPhone(input.to_e164)} (${res.provider}: ${'error_code' in res ? res.error_code : 'unknown'})`);
    return 'failed';
  }
}

function phoneOf(v: unknown, requestId: string): string {
  const phone = typeof v === 'string' && v.length <= 32 ? normalizeE164(v) : null;
  if (phone === null || phone !== v) throw new AramoError('VALIDATION_ERROR', 'to_e164 must be an E.164 number', 400, { requestId, details: { field: 'to_e164' } });
  return phone;
}

@Controller('v1/sign/s2s/signup-sms')
@UseFilters(AramoExceptionFilter)
export class SignupSmsController {
  constructor(private readonly svc: SignupSmsService) {}

  @Post('reach')
  @HttpCode(HttpStatus.OK)
  reach(@Req() req: Request, @RequestId() requestId: string, @Body() body: { to_e164?: unknown }): { reachable: boolean } {
    this.svc.authenticate(req, body, requestId);
    return { reachable: this.svc.reachable(phoneOf(body?.to_e164, requestId)) };
  }

  @Post('send')
  @HttpCode(HttpStatus.OK)
  async send(
    @Req() req: Request,
    @RequestId() requestId: string,
    @Body() body: { to_e164?: unknown; code?: unknown; ttl_minutes?: unknown; reference?: unknown },
  ): Promise<{ outcome: SignupSmsOutcome }> {
    this.svc.authenticate(req, body, requestId);
    const to_e164 = phoneOf(body?.to_e164, requestId);
    const code = body?.code;
    const ttl = body?.ttl_minutes;
    const reference = body?.reference;
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new AramoError('VALIDATION_ERROR', 'code must be 6 digits', 400, { requestId, details: { field: 'code' } });
    if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1 || ttl > 60) {
      throw new AramoError('VALIDATION_ERROR', 'ttl_minutes must be 1–60', 400, { requestId, details: { field: 'ttl_minutes' } });
    }
    if (typeof reference !== 'string' || reference.length === 0 || reference.length > 100) {
      throw new AramoError('VALIDATION_ERROR', 'reference is required', 400, { requestId, details: { field: 'reference' } });
    }
    return { outcome: await this.svc.send({ to_e164, code, ttl_minutes: ttl, reference }) };
  }
}
