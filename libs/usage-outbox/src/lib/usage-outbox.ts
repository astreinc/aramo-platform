// COMMERCE-OWNER-1 (LOCKED bddec0fe) R-8 (S5) — the product usage outboxes.
//
// A product never writes commerce's metering."UsageEvent" or subscription."UsageLedgerEntry" (R-1). It writes ONE
// outbox row in its own schema instead, and its relay (usage-outbox-relay.ts) delivers the row to commerce.
//
//   recordAtsUsage(prisma, input) → ats_usage."UsageOutbox" (kind metering; the 13 ATS sites)
//   the Sign ledger outbox write (kind ledger; the Sign metered units, F-3) is Sign-owned code in sign-service
//   (apps/sign-service/src/app/billing/sign-usage-outbox.ts): this lib never names a Sign table.
//
// Same composition contract as the PR-A1c recordUsage helper it replaces: the function returns the caller's
// UNAWAITED $executeRaw (a PrismaPromise), so the caller places it in its existing $transaction([...]) array, or
// awaits it on its interactive-transaction client — the outbox row commits iff the domain write commits (Ruling 6,
// AC-6). The prisma argument is structurally typed, so this lib imports no domain lib.
//
// event_id is the outbox primary key and the commerce idempotency anchor of a metering event: pass the domain
// event's id where the site has one (one usage event per domain event), else a fresh uuid v7. occurred_at is the
// database NOW() of the writing transaction, carried unchanged to commerce (never the relay time).

import { v7 as uuidv7 } from 'uuid';

export const ATS_USAGE_OUTBOX_TABLE = 'ats_usage."UsageOutbox"';
/** A product usage outbox table: `<schema>."UsageOutbox"` (the relay interpolates it into SQL, so it is checked). */
export type UsageOutboxTable = string;
export const USAGE_OUTBOX_TABLE_RE = /^[a-z][a-z0-9_]{0,62}\."UsageOutbox"$/;

export interface PrismaRawCapable {
  $executeRaw: (template: TemplateStringsArray, ...values: unknown[]) => unknown;
}

export interface AtsUsageInput {
  tenant_id: string;
  event_type: string;
  quantity?: number;
  /** The domain event id (uuid) when the site has one; omitted → a fresh uuid v7. */
  event_id?: string;
}

export function recordAtsUsage<T extends PrismaRawCapable>(prisma: T, input: AtsUsageInput): ReturnType<T['$executeRaw']> {
  const event_id = input.event_id ?? uuidv7();
  const quantity = input.quantity ?? 1;
  return prisma.$executeRaw`
    INSERT INTO ats_usage."UsageOutbox" (event_id, kind, tenant_id, event_type, quantity, occurred_at)
    VALUES (${event_id}::uuid, 'metering', ${input.tenant_id}::uuid, ${input.event_type}, ${quantity}, NOW())
  ` as ReturnType<T['$executeRaw']>;
}
