import { Injectable, Logger } from '@nestjs/common';
import { SignUserGrantRepository } from '@aramo/sign';

import { SignApiRateLimiter } from './rate-limit.js';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-2 / R-5 — at most every ten minutes, on
// the delivery worker's tick: old rate windows, and expired authorization codes and refresh
// tokens (digests only), are deleted.
const EVERY_MS = 10 * 60_000;

@Injectable()
export class SignApiHousekeeping {
  private readonly log = new Logger(SignApiHousekeeping.name);
  private last = 0;

  constructor(
    private readonly limiter: SignApiRateLimiter,
    private readonly grants: SignUserGrantRepository,
  ) {}

  async maybeRun(now: Date = new Date()): Promise<void> {
    if (now.getTime() - this.last < EVERY_MS) return;
    this.last = now.getTime();
    try {
      const windows = await this.limiter.sweep(now);
      const expired = await this.grants.deleteExpired(now);
      if (windows + expired > 0) this.log.log(`public API housekeeping windows=${windows} expired_codes_and_refresh_tokens=${expired}`);
    } catch (e) {
      this.log.warn(`public API housekeeping failed: ${(e as Error).message}`);
    }
  }
}
