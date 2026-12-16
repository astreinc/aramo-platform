import { Inject, Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import type { UsageIngestEventV1, UsageIngestOutcome, UsageSummaryV1 } from '@aramo/commerce-contracts';

import { PrismaService } from '../prisma/prisma.service.js';

import { USAGE_RECORDER, type UsageRecorder } from './usage-recorder.port.js';

// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 (S5) — commerce's side of the product usage outboxes (served by
// commerce-service POST /internal/commerce/usage-events and GET /internal/commerce/usage/summary).
//
//   metering (caller ats only) → INSERT metering."UsageEvent" with source = 'ats', source_event_id = the outbox
//       event_id, occurred_at = the product's write time; ON CONFLICT (source, source_event_id) DO NOTHING →
//       recorded | duplicate. Exactly the row the ATS site wrote in-process before S5, plus its provenance.
//   ledger   (caller sign only) → the metered-usage ledger (USAGE_RECORDER = MeteredUsageService.record), exactly
//       as sign-service called it in-process before S5: idempotent on (tenant_id, idempotency_key) (replayed →
//       duplicate), priced at occurred_at; a refusal (UNIT_NOT_SOLD, PERIOD_CLOSED, IDEMPOTENCY_CONFLICT, …) is
//       answered `refused` with its stable reason — permanent, the relay logs it and does not retry.
//   a kind the caller may not send → refused `kind_not_allowed_for_caller`.
// Events are recorded one by one; a database error aborts the request (5xx) and the relay retries the whole batch
// — safe, every event is idempotent.

export type UsageIngestSource = 'ats' | 'sign';

const KIND_OF_SOURCE: Readonly<Record<UsageIngestSource, UsageIngestEventV1['kind']>> = { ats: 'metering', sign: 'ledger' };

@Injectable()
export class UsageIngestService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(USAGE_RECORDER) private readonly ledger: UsageRecorder,
  ) {}

  async ingest(source: UsageIngestSource, events: readonly UsageIngestEventV1[]): Promise<{ event_id: string; outcome: UsageIngestOutcome; reason: string | null }[]> {
    const out: { event_id: string; outcome: UsageIngestOutcome; reason: string | null }[] = [];
    for (const e of events) {
      if (e.kind !== KIND_OF_SOURCE[source]) {
        out.push({ event_id: e.event_id, outcome: 'refused', reason: 'kind_not_allowed_for_caller' });
      } else if (e.kind === 'metering') {
        const n = await this.prisma.$executeRaw`
          INSERT INTO metering."UsageEvent" (id, tenant_id, event_type, quantity, occurred_at, source, source_event_id, recorded_at)
          VALUES (${uuidv7()}::uuid, ${e.tenant_id}::uuid, ${e.event_type}, ${e.quantity}, ${e.occurred_at}, ${source}, ${e.event_id}::uuid, NOW())
          ON CONFLICT (source, source_event_id) DO NOTHING`;
        out.push({ event_id: e.event_id, outcome: n === 1 ? 'recorded' : 'duplicate', reason: null });
      } else {
        const r = await this.ledger.record({
          tenant_id: e.tenant_id,
          unit: e.event_type,
          quantity: e.quantity,
          idempotency_key: e.idempotency_key ?? '',
          source_ref: e.source_ref ?? '',
          occurred_at: e.occurred_at,
        });
        out.push(r.ok ? { event_id: e.event_id, outcome: r.replayed ? 'duplicate' : 'recorded', reason: null } : { event_id: e.event_id, outcome: 'refused', reason: r.reason });
      }
    }
    return out;
  }

  /** F-2 — the tenant's metering."UsageEvent" rows recorded at or before as_of (the tenant-reset PRESERVE count). */
  async summary(tenant_id: string, as_of: Date): Promise<UsageSummaryV1> {
    const rows = await this.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM metering."UsageEvent" WHERE tenant_id = ${tenant_id}::uuid AND recorded_at <= ${as_of}`;
    return { tenant_id, as_of, retained_count: Number(rows[0]?.n ?? 0n) };
  }
}
