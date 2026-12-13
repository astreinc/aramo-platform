import { Injectable, Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { SignApiRateRepository } from '@aramo/sign';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-5 (closes the LOCKED S-4 "per-installation
// rate limits" drift) — fixed one-minute windows counted in Postgres, so the count survives
// restarts and is shared by every sign-service process:
//   - the Sign API: 600 requests per minute per installation;
//   - the token endpoint: 60 requests per minute per client.
// Over the limit → 429 ESIGN_RATE_LIMITED with Retry-After. Every answer carries RateLimit-*
// headers. If the counter cannot be written the request is served (the edge limit in nginx
// still applies) and the failure is logged — the limiter never takes the API down.

export const SIGN_API_LIMIT_PER_MINUTE = 600;
export const SIGN_TOKEN_LIMIT_PER_MINUTE = 60;
const WINDOW_MS = 60_000;

export interface RateHeaders {
  setHeader(name: string, value: string): unknown;
}

@Injectable()
export class SignApiRateLimiter {
  private readonly log = new Logger(SignApiRateLimiter.name);

  constructor(private readonly repo: SignApiRateRepository) {}

  async consume(bucket: string, limit: number, requestId: string, res?: RateHeaders, now: Date = new Date()): Promise<void> {
    const start = Math.floor(now.getTime() / WINDOW_MS) * WINDOW_MS;
    const resetSeconds = Math.max(1, Math.ceil((start + WINDOW_MS - now.getTime()) / 1000));
    let count: number;
    try {
      count = await this.repo.hit(bucket, new Date(start));
    } catch (e) {
      this.log.warn(`rate counter unavailable bucket=${bucket} request=${requestId} error=${(e as Error).message}`);
      return;
    }
    res?.setHeader('RateLimit-Limit', String(limit));
    res?.setHeader('RateLimit-Remaining', String(Math.max(0, limit - count)));
    res?.setHeader('RateLimit-Reset', String(resetSeconds));
    if (count > limit) {
      res?.setHeader('Retry-After', String(resetSeconds));
      throw new AramoError('ESIGN_RATE_LIMITED', 'Too many requests. Try again shortly.', 429, { requestId, details: { reason: 'rate_limited', retry_after_seconds: resetSeconds } });
    }
  }

  /** Housekeeping: windows older than an hour are deleted. */
  async sweep(now: Date = new Date()): Promise<number> {
    return this.repo.deleteBefore(new Date(now.getTime() - 3_600_000));
  }
}
