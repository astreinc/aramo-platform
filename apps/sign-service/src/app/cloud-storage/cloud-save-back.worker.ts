import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { SignCloudStorageRepository } from '@aramo/sign';

import { CloudStorageService } from './cloud-storage.service.js';

// SIGN-FREE-PARITY-1 A6 R-2 — save signed copies back to the cloud a document came from. The
// same plain interval pattern as the other sign-service workers (NotificationPushWorker): each
// tick creates a job per (envelope, provider) for newly COMPLETED envelopes holding a document
// imported from that provider, then runs the due jobs. A `busy` latch stops a slow tick from
// overlapping itself; across processes the job lease keeps each job single-claimed.
// SIGN_CLOUD_SAVE_BACK_ENABLED=1 turns it on (off when unset); SIGN_CLOUD_SAVE_BACK_INTERVAL_MS
// sets the tick (default 30000).
export const SAVE_BACK_DISCOVER_BATCH = 50;
export const SAVE_BACK_RUN_BATCH = 5;
export const SAVE_BACK_LEASE_MS = 5 * 60 * 1000;

export interface SaveBackTickResult {
  discovered: number;
  claimed: number;
  done: number;
  skipped: number;
  failed: number;
  retrying: number;
}

@Injectable()
export class SignCloudSaveBackWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('SignCloudSaveBackWorker');
  private timer?: NodeJS.Timeout;
  private busy = false;
  private stopped = false;

  constructor(
    private readonly repo: SignCloudStorageRepository,
    private readonly cloud: CloudStorageService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env['SIGN_CLOUD_SAVE_BACK_ENABLED'] !== '1') return;
    const raw = Number(process.env['SIGN_CLOUD_SAVE_BACK_INTERVAL_MS'] ?? '30000');
    const intervalMs = Number.isFinite(raw) && raw >= 1000 ? raw : 30000;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
    this.logger.log(`cloud save-back on (every ${intervalMs} ms)`);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  // One tick. Public so tests drive it deterministically.
  async tick(now: Date = new Date()): Promise<SaveBackTickResult | null> {
    if (this.busy || this.stopped) return null;
    this.busy = true;
    const r: SaveBackTickResult = { discovered: 0, claimed: 0, done: 0, skipped: 0, failed: 0, retrying: 0 };
    try {
      r.discovered = await this.repo.discoverAutoSaves(SAVE_BACK_DISCOVER_BATCH, now);
      const jobs = await this.repo.claimAutoSaves(SAVE_BACK_RUN_BATCH, SAVE_BACK_LEASE_MS, now);
      r.claimed = jobs.length;
      for (const job of jobs) {
        if (this.stopped) break;
        const out = await this.cloud.runAutoSave(job, now);
        await this.repo.finishAutoSave(job.id, out, now);
        if (out.status === 'DONE') r.done += 1;
        else if (out.status === 'SKIPPED') r.skipped += 1;
        else if (out.status === 'FAILED') r.failed += 1;
        else r.retrying += 1;
      }
      if (r.claimed > 0) this.logger.log(`save-back: ${r.done} saved, ${r.skipped} skipped, ${r.failed} failed, ${r.retrying} to retry`);
      return r;
    } catch (e) {
      this.logger.warn(`save-back tick failed: ${(e as Error).name}`);
      return r;
    } finally {
      this.busy = false;
    }
  }
}
