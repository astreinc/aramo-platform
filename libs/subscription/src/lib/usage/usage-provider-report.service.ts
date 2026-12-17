import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  BillingProviderUnavailableError,
  METERED_USAGE_OPTIONS,
  type MeteredUsageOptions,
  USAGE_MAX_AGE_MS,
  isMeteredUnitKey,
  meterEventNameOf,
  usageBillingEnabled,
  USAGE_REPORT_BATCH,
  USAGE_REPORT_LEASE_MS,
  USAGE_REPORT_MAX_ATTEMPTS,
  UsageReportHold,
  UsageReportTick,
  usageReportBackoffMs,
} from '@aramo/commerce-contracts';

import { liveStripeBillingHeld } from '../billing/live-billing-switch.js';
import { USAGE_METER_REPORT_PORT, type UsageMeterReportPort } from '../billing/usage-meter.port.js';
import { PrismaService } from '../prisma/prisma.service.js';


@Injectable()
export class UsageProviderReportService {
  private readonly log = new Logger(UsageProviderReportService.name);
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(USAGE_METER_REPORT_PORT) private readonly port: UsageMeterReportPort,
    @Optional() @Inject(METERED_USAGE_OPTIONS) opts?: MeteredUsageOptions,
  ) {
    this.env = opts?.env ?? process.env;
  }

  private hold(): UsageReportHold | null {
    if (!usageBillingEnabled(this.env)) return 'DISABLED';
    if (!this.port.meterReportingConfigured()) return 'NOT_CONFIGURED';
    // Stripe API Upgrade directive v1.0 §4 Q2 — a live-mode key reports only with the live switch on.
    if (liveStripeBillingHeld(this.port.mode(), this.env)) return 'LIVE_MODE';
    return null;
  }

  async dispatchDue(at: Date = new Date(), limit: number = USAGE_REPORT_BATCH): Promise<UsageReportTick> {
    const held = this.hold();
    const out = { held, claimed: 0, reported: 0, skipped: 0, failed: 0, deferred: 0 };
    if (held !== null) {
      if (held === 'LIVE_MODE') this.log.warn('usage reports not sent: the provider key is live-mode and live Stripe billing is not enabled (SIGN_STRIPE_LIVE_BILLING_ENABLED)');
      return out;
    }
    const due = await this.prisma.usageProviderReport.findMany({
      where: { state: 'PENDING', next_attempt_at: { lte: at } },
      orderBy: [{ next_attempt_at: 'asc' }, { ledger_entry_id: 'asc' }],
      take: limit,
      select: { ledger_entry_id: true, next_attempt_at: true },
    });
    for (const row of due) {
      // Claim: only the tick whose conditional update wins sends this row.
      const claim = await this.prisma.usageProviderReport.updateMany({
        where: { ledger_entry_id: row.ledger_entry_id, state: 'PENDING', next_attempt_at: row.next_attempt_at },
        data: { next_attempt_at: new Date(at.getTime() + USAGE_REPORT_LEASE_MS), updated_at: at },
      });
      if (claim.count !== 1) continue;
      out.claimed += 1;
      const outcome = await this.deliver(row.ledger_entry_id, at);
      out[outcome] += 1;
    }
    return out;
  }

  /** The production probe's alert line for a usage report that will never reach the provider (§3 B9). */
  private failedLine(ledger_entry_id: string, reason: string): void {
    this.log.warn(`usage_report.failed ledger_entry=${ledger_entry_id} reason=${reason}`);
  }

  private async deliver(ledger_entry_id: string, at: Date): Promise<'reported' | 'skipped' | 'failed' | 'deferred'> {
    const entry = await this.prisma.usageLedgerEntry.findUniqueOrThrow({ where: { id: ledger_entry_id } });
    const report = await this.prisma.usageProviderReport.findUniqueOrThrow({ where: { ledger_entry_id } });
    const sub = await this.prisma.tenantSubscription.findUnique({
      where: { id: entry.subscription_id },
      select: { billing_provider: true, billing_account_ref: true },
    });
    const finish = async (data: { state: 'REPORTED' | 'SKIPPED' | 'FAILED' | 'PENDING'; reason?: string | null; attempts?: number; next_attempt_at?: Date; provider?: string; provider_event_ref?: string; reported_at?: Date }) => {
      await this.prisma.usageProviderReport.update({ where: { ledger_entry_id }, data: { ...data, updated_at: at, next_attempt_at: data.next_attempt_at ?? at } });
    };
    if (sub === null || sub.billing_provider !== 'STRIPE' || sub.billing_account_ref === null) {
      await finish({ state: 'SKIPPED', reason: 'NOT_PROVIDER_BILLED' });
      return 'skipped';
    }
    if (entry.occurred_at.getTime() < at.getTime() - USAGE_MAX_AGE_MS) {
      await finish({ state: 'FAILED', reason: 'OUTSIDE_PROVIDER_WINDOW' });
      this.failedLine(ledger_entry_id, 'OUTSIDE_PROVIDER_WINDOW');
      return 'failed';
    }
    if (!isMeteredUnitKey(entry.unit_key)) {
      await finish({ state: 'FAILED', reason: 'UNKNOWN_UNIT' });
      this.failedLine(ledger_entry_id, 'UNKNOWN_UNIT');
      return 'failed';
    }
    try {
      const r = await this.port.reportMeterEvent({
        event_name: meterEventNameOf(entry.unit_key),
        account_ref: sub.billing_account_ref,
        value: entry.quantity,
        identifier: entry.id,
        occurred_at: entry.occurred_at,
      });
      await finish({ state: 'REPORTED', reason: null, attempts: report.attempts + 1, provider: 'STRIPE', provider_event_ref: r.provider_event_ref, reported_at: at });
      return 'reported';
    } catch (e) {
      const attempts = report.attempts + 1;
      const retryable = e instanceof BillingProviderUnavailableError ? e.retryable : true;
      if (!retryable) {
        this.log.warn(`usage report ${ledger_entry_id} refused by the provider: ${(e as Error).message}`);
        await finish({ state: 'FAILED', reason: 'PROVIDER_REFUSED', attempts });
        this.failedLine(ledger_entry_id, 'PROVIDER_REFUSED');
        return 'failed';
      }
      if (attempts >= USAGE_REPORT_MAX_ATTEMPTS) {
        await finish({ state: 'FAILED', reason: 'PROVIDER_RETRIES_EXHAUSTED', attempts });
        this.failedLine(ledger_entry_id, 'PROVIDER_RETRIES_EXHAUSTED');
        return 'failed';
      }
      await finish({ state: 'PENDING', reason: 'PROVIDER_UNAVAILABLE', attempts, next_attempt_at: new Date(at.getTime() + usageReportBackoffMs(attempts)) });
      return 'deferred';
    }
  }
}
