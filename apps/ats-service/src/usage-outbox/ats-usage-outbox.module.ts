import { Logger, Module } from '@nestjs/common';
import { COMMERCE_USAGE, type CommerceUsage } from '@aramo/commerce-contracts';
import { PrismaService as SelectionPrismaService } from '@aramo/selection';
import { ATS_USAGE_OUTBOX_TABLE, UsageOutboxRelay, UsageOutboxRelayWorker, type UsageOutboxSql } from '@aramo/usage-outbox';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 (S5) — ats-service's usage relay: drains ats_usage."UsageOutbox" (written by
// the 13 ATS metering sites in their domain transactions) into commerce POST /internal/commerce/usage-events as the
// `ats` caller (COMMERCE_USAGE from CommerceSubscriptionsModule, 10 s). The relay's raw SQL runs on its own client of
// the shared database (the selection lib's PrismaService class — any ATS client reaches ats_usage on the ATS login).
// ON unless USAGE_OUTBOX_RELAY_ENABLED=0; interval USAGE_OUTBOX_RELAY_INTERVAL_MS (default 10 s).

export const ATS_USAGE_OUTBOX_DB = Symbol.for('aramo.ats.UsageOutboxDb');
export const ATS_USAGE_OUTBOX_RELAY = Symbol.for('aramo.ats.UsageOutboxRelay');

@Module({
  providers: [
    { provide: ATS_USAGE_OUTBOX_DB, useClass: SelectionPrismaService },
    {
      provide: ATS_USAGE_OUTBOX_RELAY,
      useFactory: (db: SelectionPrismaService, usage: CommerceUsage) =>
        // The lib PrismaService is a PrismaClient at runtime; its dist typing does not surface the raw-SQL methods.
        new UsageOutboxRelayWorker(new UsageOutboxRelay(db as unknown as UsageOutboxSql, ATS_USAGE_OUTBOX_TABLE, usage, new Logger('UsageOutboxRelay:ats')), 'ats'),
      inject: [ATS_USAGE_OUTBOX_DB, COMMERCE_USAGE],
    },
  ],
  exports: [ATS_USAGE_OUTBOX_RELAY],
})
export class AtsUsageOutboxModule {}
