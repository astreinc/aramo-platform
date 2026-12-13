import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { SignSharePointRepository } from '@aramo/sign';

import { SignSharePointService } from './sharepoint.service.js';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 — file the signed copies of an
// organization's completed agreements in its SharePoint filing library. The same plain interval
// pattern as the A6 save-back worker (SignCloudSaveBackWorker): each tick creates a job for every
// newly COMPLETED envelope of a tenant whose filing is on (completed after the library was chosen:
// never retroactive), then runs the due jobs. A `busy` latch stops a slow tick from overlapping
// itself; across processes the job lease (FOR UPDATE SKIP LOCKED) keeps each job single-claimed.
// SIGN_SHAREPOINT_FILING_ENABLED=1 turns it on (off when unset); SIGN_SHAREPOINT_FILING_INTERVAL_MS
// sets the tick (default 30000).
export const SHAREPOINT_DISCOVER_BATCH = 50;
export const SHAREPOINT_RUN_BATCH = 5;
export const SHAREPOINT_LEASE_MS = 5 * 60 * 1000;
export const SHAREPOINT_FILING_ENABLED_ENV = 'SIGN_SHAREPOINT_FILING_ENABLED';

export interface SharePointFilingTickResult {
  discovered: number;
  claimed: number;
  done: number;
  skipped: number;
  failed: number;
  retrying: number;
}

@Injectable()
export class SignSharePointFilingWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('SignSharePointFilingWorker');
  private timer?: NodeJS.Timeout;
  private busy = false;
  private stopped = false;

  constructor(
    private readonly repo: SignSharePointRepository,
    private readonly sharepoint: SignSharePointService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env[SHAREPOINT_FILING_ENABLED_ENV] !== '1') return;
    const raw = Number(process.env['SIGN_SHAREPOINT_FILING_INTERVAL_MS'] ?? '30000');
    const intervalMs = Number.isFinite(raw) && raw >= 1000 ? raw : 30000;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref?.();
    this.logger.log(`sharepoint filing on (every ${intervalMs} ms)`);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  // One tick. Public so tests drive it deterministically.
  async tick(now: Date = new Date()): Promise<SharePointFilingTickResult | null> {
    if (this.busy || this.stopped) return null;
    this.busy = true;
    const r: SharePointFilingTickResult = { discovered: 0, claimed: 0, done: 0, skipped: 0, failed: 0, retrying: 0 };
    try {
      r.discovered = await this.repo.discoverFilingJobs(SHAREPOINT_DISCOVER_BATCH, now);
      const jobs = await this.repo.claimFilingJobs(SHAREPOINT_RUN_BATCH, SHAREPOINT_LEASE_MS, now);
      r.claimed = jobs.length;
      for (const job of jobs) {
        if (this.stopped) break;
        const out = await this.sharepoint.runFilingJob(job, now);
        await this.repo.finishFilingJob(job.id, out, now);
        if (out.status === 'DONE') r.done += 1;
        else if (out.status === 'SKIPPED') r.skipped += 1;
        else if (out.status === 'FAILED') r.failed += 1;
        else r.retrying += 1;
      }
      if (r.claimed > 0) this.logger.log(`sharepoint filing: ${r.done} filed, ${r.skipped} skipped, ${r.failed} failed, ${r.retrying} to retry`);
      return r;
    } catch (e) {
      this.logger.warn(`sharepoint filing tick failed: ${(e as Error).name}`);
      return r;
    } finally {
      this.busy = false;
    }
  }
}
