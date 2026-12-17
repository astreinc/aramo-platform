import { Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';

import { usageOutboxRelayEnabled, usageOutboxRelayIntervalMs, type UsageOutboxRelay } from './usage-outbox-relay.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 (S5) — the interval worker around one UsageOutboxRelay (ats-service:
// ats_usage."UsageOutbox"; sign-service: the Sign schema's UsageOutbox). Each app provides it by factory with its own Prisma
// client and its commerce caller. ON unless USAGE_OUTBOX_RELAY_ENABLED=0; interval USAGE_OUTBOX_RELAY_INTERVAL_MS
// (default 10 s, floor 1 s). A pass that found rows drains again at once (until a pass claims nothing
// or keeps a row); one JSON log line per pass that moved something. Never throws.

export class UsageOutboxRelayWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger: Logger;
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  constructor(
    private readonly relay: UsageOutboxRelay,
    private readonly name: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.logger = new Logger(`UsageOutboxRelay:${name}`);
  }

  get scheduled(): boolean {
    return this.timer !== undefined;
  }

  onApplicationBootstrap(): void {
    if (!usageOutboxRelayEnabled(this.env)) {
      this.logger.warn('usage outbox relay is OFF (USAGE_OUTBOX_RELAY_ENABLED=0): usage waits in the outbox');
      return;
    }
    this.timer = setInterval(() => void this.tick(), usageOutboxRelayIntervalMs(this.env));
    this.timer.unref?.();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Drain until the outbox is empty of due rows (bounded: 50 passes). Public so tests can drive it. */
  async tick(): Promise<'RAN' | 'SKIPPED' | 'FAILED'> {
    if (this.running || this.stopped) return 'SKIPPED';
    this.running = true;
    try {
      for (let pass = 0; pass < 50 && !this.stopped; pass += 1) {
        const r = await this.relay.drainOnce();
        if (r.claimed > 0) this.logger.log(JSON.stringify({ event: 'usage_outbox_relay', outbox: this.name, ...r }));
        if (r.claimed === 0 || r.kept > 0) break;
      }
      return 'RAN';
    } catch (err) {
      this.logger.warn(JSON.stringify({ event: 'usage_outbox_relay', outbox: this.name, failed: true, error: (err as Error).message }));
      return 'FAILED';
    } finally {
      this.running = false;
    }
  }
}
