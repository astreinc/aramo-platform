import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { PLATFORM_TENANT_SENTINEL_ID } from '@aramo/auth';
// NOT `import type`: NestJS constructor injection needs the class as a runtime DI token.
import { CommercialChangeRequestService } from '@aramo/subscription';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) D-3 + ruling RQ-1 step 4 (S4d) — the role-sync retry worker, commerce's 8th
// worker. An APPLIED governed ROLE_GRANT / ROLE_REVOKE whose identity side could not be confirmed when it was applied
// (org-service unreachable, a timeout) stays PENDING; each tick retries the PENDING rows whose backoff has elapsed
// (CommercialChangeRequestService.retryPendingRoleSyncs: 60 s after an attempt, doubling, capped at 1 hour; at most
// 20 a tick). org-service's change is idempotent on the change request id, so a retry after a lost answer is safe,
// and the request path and this worker never both record one outcome (conditional update of a PENDING row).
//
// ON by default — unlike the other CCP workers, the governed role change depends on it (a PENDING sync is never
// completed otherwise); CCP_ROLE_SYNC_ENABLED=0 turns it off. Interval CCP_ROLE_SYNC_INTERVAL_MS (default 60 s,
// minimum 10 s). One JSON log line per tick that attempted something (ccp_role_sync).
export const CCP_ROLE_SYNC_DEFAULT_INTERVAL_MS = 60_000;
export const CCP_ROLE_SYNC_MIN_INTERVAL_MS = 10_000;

export function roleSyncEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['CCP_ROLE_SYNC_ENABLED'] !== '0';
}

export function roleSyncIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env['CCP_ROLE_SYNC_INTERVAL_MS'] ?? CCP_ROLE_SYNC_DEFAULT_INTERVAL_MS);
  return Number.isFinite(n) && n >= CCP_ROLE_SYNC_MIN_INTERVAL_MS ? n : CCP_ROLE_SYNC_DEFAULT_INTERVAL_MS;
}

@Injectable()
export class RoleSyncWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('RoleSyncWorker');
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  constructor(private readonly changeRequests: CommercialChangeRequestService) {}

  /** True once the interval is armed (unless CCP_ROLE_SYNC_ENABLED=0). */
  get scheduled(): boolean {
    return this.timer !== undefined;
  }

  onApplicationBootstrap(): void {
    if (!roleSyncEnabled()) return;
    this.timer = setInterval(() => void this.tick(), roleSyncIntervalMs());
    this.timer.unref?.();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** One pass (public so tests can drive it). Never throws. */
  async tick(now: Date = new Date()): Promise<'RAN' | 'SKIPPED' | 'FAILED'> {
    if (this.running || this.stopped) return 'SKIPPED';
    this.running = true;
    try {
      const r = await this.changeRequests.retryPendingRoleSyncs(now, { platform_tenant_id: PLATFORM_TENANT_SENTINEL_ID, correlation_id: `ccp-role-sync:${now.toISOString()}` });
      if (r.attempted > 0) this.logger.log(JSON.stringify({ event: 'ccp_role_sync', ...r, at: now.toISOString() }));
      if (r.refused > 0) this.logger.warn(JSON.stringify({ event: 'ccp_role_sync_refused', refused: r.refused, at: now.toISOString() }));
      return 'RAN';
    } catch (err) {
      this.logger.warn(JSON.stringify({ event: 'ccp_role_sync', failed: true, error: (err as Error).message }));
      return 'FAILED';
    } finally {
      this.running = false;
    }
  }
}
